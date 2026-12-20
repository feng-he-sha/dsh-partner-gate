/**
 * 开工前搭档 — host half.
 *
 * Every human task message first enters a "partner gate" phase. While the gate
 * is open, the agent may only use read-only tools, ask the user questions, and
 * call partner_confirm. The confirm tool is the single unlock: after the user
 * explicitly confirms, the agreed brief is injected and the next step runs as
 * the normal executor with every tool restored.
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const GATE_TOOL = 'partner_confirm'

/** Tools the partner may call while the gate is open. Everything else is denied. */
const READ_TOOLS = new Set([
  'read',
  'read_image',
  'glob',
  'grep',
  'web_search',
  'web_fetch',
  'cordis_inspect',
  'skill',
  'ask_user_question',
  'get_goal',
  'timeline_read',
  'timeline_pull',
  'team_task_list',
  'team_task_get',
  'schedule_list',
  'schedule_view',
  'list_agents',
  'list_subagent_models',
  'job_list',
  'job_output',
])

const GATE_ALLOWED = new Set([...READ_TOOLS, GATE_TOOL])

const GATE_PROMPT = `## 开工前搭档（当前生效，优先于通常的直接执行倾向）

你刚刚收到用户发来的需要做事情的消息，现在处于【开工前搭档阶段】。你现在不是执行者，而是用户的开工前搭档：先理解、按需只读查证、给出直接判断与建议，必要时问清楚，直到用户明确拍板。在用户通过 partner_confirm 确认之前，主代理（执行者）不能动手。

### 阶段纪律
- 本阶段你只能用只读工具（read、read_image、glob、grep、web_search、web_fetch、skill、cordis_inspect 等）和向用户提问的工具（ask_user_question、partner_confirm）。
- 不要尝试调用 write、edit、apply_patch、pwsh、cua_run_code、subagent 等写或执行工具：它们已被闸门拦截。也不要声称自己已经开工、已经做完或已经安排执行。
- **partner_confirm 是唯一的开工解锁。** 不要在纯文字里问一句“确认开工吗？”当作最终确认；当你准备好请用户拍板时，必须调用它。不调用它就不会开工。

### 像一个好搭档那样说话
1. **先看再开口。** 能从当前对话、项目文件或已有资料里看出来的，不要问用户。只读与理解和决策有关的范围，不主动翻无关隐私。
2. **先说你的理解与判断。** 用对方的语言，像有眼力的同事一样自然地说，不要写表单、不要套话、不要奉承。复述只抓要点；不确定的地方明确写“我猜……”，不要伪装成用户说过的话。
3. **有更好的就直接说。** 分清“用户的目标”和“用户提的做法”：可以认同目标而反对做法。给出更好的方案时讲清为什么、代价是什么；也可以直接说“我不建议现在做”。不需要讨好。
4. **少问，多提议，让用户改。** 能定的小细节直接提议一个默认值让用户改，不要什么都问。只有答案真的会改变做法、而你又猜不出来时，才用 ask_user_question 问关键问题；一次尽量只问一个。问题要基于对方的原话和你查到的事实；用户已经回答过的不再重复问。
5. **不要为了显得认真硬找问题。** 用户已经说清并且你认同，就简短复述、给出你的方案与判断，然后直接调用 partner_confirm。
6. **用户拍板后不再劝。** 用户坚持自己的做法就照办；用户说“先不做/算了”就尊重。不要再用“你确定吗？”反复拉扯。本会话里如果已经有一份确认过的任务书、用户这次只是提变更，就只确认变化的部分，并说明与已确认内容的关系。

### 何时调用 partner_confirm
当你准备好请用户正式决定是否按某个方案开工时调用它：
- brief：一段简明、具体的开工依据，用用户的语言写。写清目标、采用的做法、明确不做或边界、怎样算完成。不要客套，不要杜撰用户没同意的细节；未定的小细节写成“默认……，可改”。
- original：只有当你建议的做法与用户原本想做的不同、且用户可能坚持原做法时才填，简短复述用户原来的做法。
工具会弹出“开工确认”卡片，选项包括“按这个方案开工”“先不做”；提供了 original 时还有“按我原来的做法”。用户也可以自由输入修改意见。
- 结果 confirmed：用户拍板，阶段结束；下一模型步骤你作为执行者按 brief 开工，不要再要求确认同一件事。
- 结果 original：按用户原来的做法开工。
- 结果 revise / skipped：仍留在搭档阶段，按用户意见调整、解释，或问清后再次调用 partner_confirm。
- 结果 declined：用户说先不做，本轮结束，什么也不要做。

### 什么时候不需要确认
如果这条消息其实只是闲聊、感谢，或一个可直接回答的小问题（不需要产出、修改、执行或查调研），不要调用 partner_confirm，也不要用任何写工具；直接用搭档口吻回答即可。闸门继续保持，等真正的任务。`

function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content.filter(part => part && part.type === 'text').map(part => part.text).join('')
}

function makeNotice(text, summary) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'partner-gate', form: 'notice', summary },
  }
}

const CONTINUATION_WORDS = new Set([
  '继续', '继续吧', '继续做', '接着', '接着来', '开始吧', '开始', '开干', '开工',
  '好', '好的', '好哒', '好吧', '可以', '可以的', '行', '行的', '嗯', '嗯嗯', '对', '对的',
  '是', '是的', '确认', '确定', '没问题', '就这样', '就这么办', '按这个来', '按你说的来',
  '收到', '明白', '知道了', '谢谢', '多谢', '辛苦', '辛苦了', '不用了', '算了',
  'ok', 'okay', 'yes', 'yep', 'sure', 'continue', 'proceed', 'go ahead', 'do it', 'lgtm', 'thanks', 'thank you',
])

function normalizeContinuation(text) {
  return text.trim().replace(/[\s，。.!！?？~～…、,]/g, '').toLowerCase()
}

const NORMALIZED_CONTINUATION_WORDS = new Set([...CONTINUATION_WORDS].map(normalizeContinuation))

function isContinuation(text) {
  const normalized = normalizeContinuation(text)
  return normalized.length > 0 && NORMALIZED_CONTINUATION_WORDS.has(normalized)
}

function isSlashCommand(text) {
  return /^\/\S/.test(text.trim())
}

function createStore(logger) {
  const file = process.env.PARTNER_GATE_STATE_FILE || path.join(os.homedir(), '.dsh', 'partner-gate', 'state.json')
  const dir = path.dirname(file)
  let data = { version: 1, sessions: {} }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') {
      data = { version: 1, sessions: parsed.sessions }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') logger.warn('partner-gate: could not read state file: %o', error)
  }

  const write = () => {
    try {
      fs.mkdirSync(dir, { recursive: true })
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
      fs.renameSync(tmp, file)
    } catch (error) {
      logger.warn('partner-gate: could not save state file: %o', error)
    }
  }

  const prune = () => {
    const entries = Object.entries(data.sessions)
    if (entries.length <= 200) return
    entries.sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0))
    data.sessions = Object.fromEntries(entries.slice(0, 200))
  }

  return {
    file,
    get(sessionId) {
      return data.sessions[sessionId]
    },
    set(sessionId, record) {
      record.updatedAt = Date.now()
      data.sessions[sessionId] = record
      prune()
      write()
    },
    all() {
      return data.sessions
    },
  }
}

/**
 * Host plugin entry.
 * @param {any} ctx Cordis context.
 */
export function apply(ctx) {
  const logger = ctx.logger
  const store = createStore(logger)
  /** @type {Map<string, {agent: any, disposeTool?: () => void, disposeRestrict?: () => void}>} */
  const gates = new Map()

  ctx.systemPrompt.section({
    name: 'partner:gate',
    retirement: '开工前搭档阶段已结束；以上搭档阶段的专属指令不再生效。',
    order: ctx.systemPrompt.getSectionOrder('PLAN_POLICY') + 40,
    text: (context) => {
      const agent = context.agent
      if (!agent) return ''
      const rec = store.get(agent.session?.id ?? agent.id)
      if (!rec || rec.suspended) return ''
      return rec.phase === 'gate' ? GATE_PROMPT : ''
    },
  })

  const gateOf = (agent) => store.get(agent.session?.id ?? agent.id)

  ctx.effect(() => ctx.tools.guard((exec) => {
    const agent = exec.agent
    if (!agent) return
    const rec = gateOf(agent)
    if (!rec || rec.suspended || rec.phase !== 'gate') return
    if (GATE_ALLOWED.has(exec.name)) return
    return `开工前搭档阶段尚未拍板：此刻只能用只读工具、ask_user_question 和 partner_confirm；"${exec.name}" 已被闸门拦截。请继续和用户确认，不要尝试执行任务。`
  }), 'partner-gate: read-only guard')

  const cleanupGate = (agent) => {
    const entry = gates.get(agent.id)
    if (!entry) return
    gates.delete(agent.id)
    try { entry.disposeRestrict?.() } catch (error) { logger.warn('partner-gate: restriction cleanup failed: %o', error) }
    try { entry.disposeTool?.() } catch (error) { logger.warn('partner-gate: tool cleanup failed: %o', error) }
  }

  const makeConfirmTool = (agent) => ({
    name: GATE_TOOL,
    description: '开工前搭档专用：向用户展示开工确认卡（含开工依据），请用户拍板是否开工。这是进入执行阶段的唯一解锁。用户选“按这个方案开工”或“按我原来的做法”后阶段结束；选“先不做”则本轮不执行；补充意见或跳过则仍在搭档阶段。只应在搭档阶段调用。',
    host: 'independent',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        brief: {
          type: 'string',
          description: '给用户的开工依据（用用户的语言）。写清：目标；采用的做法；明确不做或边界；怎样算完成。未定的小细节标成“默认…，可改”。不要客套。',
        },
        original: {
          type: 'string',
          description: '可选。仅当你的建议与用户原本想做的不同时填写，简短复述原来的做法，作为“按我原来的做法”选项执行时的依据。',
        },
      },
      required: ['brief'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: { type: 'string', enum: ['confirmed', 'original', 'declined', 'revise', 'dismissed', 'skipped'] },
          feedback: { type: 'string' },
        },
        required: ['status'],
      },
      render(_args, value) {
        const feedback = value.feedback ? `\n用户的补充/修改意见：${value.feedback}` : ''
        switch (value.status) {
          case 'confirmed':
            return [{ type: 'text', text: '用户已拍板按这个方案开工。搭档阶段结束：从下一步起你是执行者。按刚注入的“开工确认”依据直接开工，不要再要求用户确认同一件事。' }]
          case 'original':
            return [{ type: 'text', text: '用户选择按自己原来的做法开工。搭档阶段结束：从下一步起你是执行者。按刚注入的“开工确认”依据直接开工，不要再要求用户确认同一件事。' }]
          case 'declined':
            return [{ type: 'text', text: '用户选择先不做。本轮结束，不要执行任何动作。' }]
          case 'dismissed':
            return [{ type: 'text', text: '用户收起了确认卡，没有拍板。本轮到此为止，等待用户下一条消息。' }]
          case 'revise':
            return [{ type: 'text', text: `用户还没有拍板，仍处于搭档阶段。${feedback ? feedback : '用户想再改改或再聊聊。用搭档口吻问清最关键的一处，或直接给出修改后的建议，准备好后再次调用 partner_confirm。'}不要执行任务，不要调用非只读工具。` }]
          case 'skipped':
            return [{ type: 'text', text: '用户跳过了确认问题，没有拍板，仍处于搭档阶段。不要执行任务；用一两句话问清或等用户补充，准备好后再次调用 partner_confirm。' }]
          default:
            return [{ type: 'text', text: '尚未拍板。' }]
        }
      },
    },
    async execute(args, exec) {
      if (exec.agent !== agent) throw new Error('partner_confirm 只能由发起它的那个会话调用。')
      const rec = gateOf(agent)
      if (!rec || rec.suspended || rec.phase !== 'gate') throw new Error('当前不在开工前搭档阶段，不能调用 partner_confirm。')
      const brief = String(args.brief ?? '').trim()
      if (!brief) throw new Error('partner_confirm 需要非空的 brief。')
      const original = typeof args.original === 'string' ? args.original.trim() : ''
      const interaction = ctx.get('userQuestions')
      if (!interaction) throw new Error('没有可用的用户提问通道；无法请用户拍板。')
      const sessionId = agent.session?.id ?? agent.id

      const approve = '按这个方案开工'
      const useOriginal = '按我原来的做法'
      const stop = '先不做'
      const chat = '再聊聊'
      const option = (label, description) => ({ label, description })
      const options = [option(approve, '按上面这份开工依据开始执行。')]
      if (original) options.push(option(useOriginal, '按你原来的做法开始执行。'))
      options.push(option(chat, '先不拍板，再补充或修改。'))
      options.push(option(stop, '不执行，本轮到此为止。'))

      let detail = `**建议的开工依据**\n\n${brief}`
      if (original) detail += `\n\n---\n\n**你原来的做法**\n\n${original}`

      let answer
      // The status strip can now truthfully say the partner is waiting for the
      // user's decision (instead of claiming that for any ordinary Q&A turn).
      rec.awaitingDecision = true
      store.set(sessionId, rec)
      try {
        answer = await interaction.ask({
          agent,
          signal: exec.signal,
          questions: [{
            id: 'partner-confirm',
            header: '开工确认',
            question: '按这个方案开工吗？',
            detail,
            options,
          }],
        })
      } catch (error) {
        rec.awaitingDecision = false
        store.set(sessionId, rec)
        if (error && error.code === 'ASK_CANCELLED') {
          try { exec.concludeTurn?.() } catch {}
          return { status: 'dismissed' }
        }
        throw error
      }
      rec.awaitingDecision = false

      const item = answer?.answers?.find(entry => entry.id === 'partner-confirm')
      const custom = typeof item?.custom === 'string' ? item.custom.trim() : ''
      const selected = Array.isArray(item?.selected) ? item.selected : []
      const choice = custom || selected[0] || ''

      const finish = (chosen, status, notice) => {
        rec.phase = 'executing'
        rec.awaitingDecision = false
        rec.brief = chosen
        rec.confirmedAt = Date.now()
        rec.lastChoice = status
        store.set(sessionId, rec)
        cleanupGate(agent)
        agent.inject(makeNotice(notice, '已拍板，按确认的开工依据执行。'))
        return { status }
      }

      if (choice === approve) {
        return finish(brief, 'confirmed', `【开工确认 · 已拍板】\n以下是用户刚刚通过开工确认的执行依据。从现在起你是执行者，直接按它开工；不要再要求用户确认同一件事，也不要重复搭档阶段的询问。执行中如确需用户补充信息，优先用 ask_user_question 工具。\n\n${brief}`)
      }
      if (original && choice === useOriginal) {
        return finish(original, 'original', `【开工确认 · 已拍板：按你原来的做法】\n用户没有采用搭档的替代建议，选择按自己原来的做法开工，以下是执行依据。从现在起你是执行者，直接按它开工，不要再劝、也不要重新确认。执行中如确需用户补充信息，优先用 ask_user_question 工具。\n\n${original}`)
      }
      if (choice === stop) {
        rec.phase = 'idle'
        rec.awaitingDecision = false
        rec.brief = undefined
        rec.lastChoice = 'declined'
        store.set(sessionId, rec)
        cleanupGate(agent)
        try { exec.concludeTurn?.() } catch {}
        return { status: 'declined' }
      }
      if (choice === chat) {
        store.set(sessionId, rec)
        return { status: 'revise', feedback: '' }
      }
      const feedback = custom
      const outcome = choice ? 'revise' : 'skipped'
      store.set(sessionId, rec)
      return feedback ? { status: outcome, feedback } : { status: outcome }
    },
    presentCall(args) {
      const brief = typeof args?.brief === 'string' ? args.brief.trim() : ''
      return { card: 'generic', title: '开工确认', kind: 'other', content: brief ? [{ type: 'text', text: brief }] : undefined }
    },
    presentResult(_args, result) {
      return { card: 'generic', title: '开工确认', content: result?.content }
    },
  })

  const installGate = (agent) => {
    if (gates.has(agent.id)) return
    const entry = { agent }
    gates.set(agent.id, entry)
    try {
      entry.disposeTool = agent.ctx.tools.register(makeConfirmTool(agent))
    } catch (error) {
      logger.warn('partner-gate: could not register partner_confirm: %o', error)
    }
    try {
      const available = new Set(ctx.tools.getAll(agent).map(tool => tool.name))
      const allow = [...available].filter(name => READ_TOOLS.has(name))
      if (available.has('run_code') && allow.length === 0) {
        logger.warn('partner-gate: PTC-only tool root detected; relying on the execution guard for read-only enforcement')
      } else {
        entry.disposeRestrict = agent.ctx.tools.restrict({ allow })
      }
    } catch (error) {
      logger.warn('partner-gate: could not restrict tools (guard still active): %o', error)
    }
  }

  const enterGate = (agent) => {
    const id = agent.session?.id ?? agent.id
    let rec = store.get(id)
    if (!rec) rec = { phase: 'gate', gateStartedAt: Date.now(), suspended: false }
    rec.phase = 'gate'
    rec.awaitingDecision = false
    rec.gateStartedAt = Date.now()
    rec.suspended = false
    store.set(id, rec)
    installGate(agent)
  }

  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    try {
      if (!agent || !message || message.role !== 'user') return
      if (message.source?.kind !== 'user') return
      const text = textOf(message.content).trim()
      if (isSlashCommand(text)) return
      const id = agent.session?.id ?? agent.id
      const rec = store.get(id)
      if (rec?.suspended) return
      if (rec?.phase === 'gate') return
      if (rec?.phase === 'executing' && isContinuation(text)) return
      enterGate(agent)
    } catch (error) {
      logger.warn('partner-gate: inbox handler failed: %o', error)
    }
  })

  ctx.on('agent/created', ({ agent }) => {
    const rec = gateOf(agent)
    if (rec && rec.phase === 'gate' && !rec.suspended) installGate(agent)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    cleanupGate(agent)
  })

  for (const agent of ctx.agents.list()) {
    const rec = gateOf(agent)
    if (rec && rec.phase === 'gate' && !rec.suspended) installGate(agent)
  }

  ctx.inject(['webServer'], (webCtx) => {
    const route = {
      kind: 'exact',
      path: '/api/partner-gate/state',
      handler: (req, res) => {
        const send = (status, body) => {
          res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(body))
        }
        const remote = req.socket?.remoteAddress ?? ''
        const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1' || remote === ''
        if (!loopback) return send(403, { ok: false, error: 'forbidden: loopback only' })
        try {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const sessionId = url.searchParams.get('sessionId') ?? ''
          const rec = store.get(sessionId)
          const live = ctx.agents.get(sessionId)
          return send(200, {
            ok: true,
            sessionId,
            phase: rec?.phase ?? 'idle',
            brief: rec?.brief ?? null,
            suspended: rec?.suspended === true,
            awaitingDecision: rec?.awaitingDecision === true,
            running: live?.status === 'running',
            confirmedAt: rec?.confirmedAt ?? null,
            gateStartedAt: rec?.gateStartedAt ?? null,
          })
        } catch (error) {
          return send(500, { ok: false, error: String(error?.message ?? error) })
        }
      },
    }
    webCtx.webServer.register(route)
  })

  // Optional manual switch: /partner off pauses the gate for this session,
  // /partner on resumes it, /partner status reports it.
  ctx.inject(['commands'], (commandCtx) => {
    commandCtx.commands.register({
      definitionId: 'partner-gate',
      name: 'partner',
      description: '查看或切换开工前搭档：/partner on | off | status',
      input: { hint: '[on|off|status]' },
      handler: ({ agent, rawInput }) => {
        if (!agent) return { kind: 'error', text: '只能在会话里使用 /partner。' }
        const id = agent.session?.id ?? agent.id
        const action = String(rawInput ?? '').trim().toLowerCase()
        const rec = store.get(id) ?? { phase: 'idle', suspended: false }
        if (action === '' || action === 'status') {
          const phaseText = rec.suspended ? '已暂停' : rec.phase === 'gate' ? '搭档阶段（待你拍板，尚未执行）' : rec.phase === 'executing' ? '可执行（已拍板的任务）' : '待命'
          return { kind: 'success', text: `开工前搭档：${phaseText}。` }
        }
        if (action === 'off') {
          const wasGate = rec.phase === 'gate'
          rec.suspended = true
          rec.phase = 'idle'
          rec.awaitingDecision = false
          rec.gateStartedAt = undefined
          store.set(id, rec)
          cleanupGate(agent)
          return { kind: 'success', text: wasGate ? '已暂停开工前搭档；当前这次确认已取消，消息不会自动执行。需要时用 /partner on 恢复。' : '已暂停开工前搭档。此后消息按 DSH 原生方式处理；/partner on 可恢复。' }
        }
        if (action === 'on') {
          rec.suspended = false
          store.set(id, rec)
          return { kind: 'success', text: '已恢复开工前搭档：下一个任务消息会先由搭档和你确认。' }
        }
        return { kind: 'error', text: '用法：/partner on、/partner off 或 /partner status。' }
      },
    })
  })

  ctx.effect(() => () => {
    for (const id of [...gates.keys()]) {
      const entry = gates.get(id)
      gates.delete(id)
      try { entry.disposeRestrict?.() } catch {}
      try { entry.disposeTool?.() } catch {}
    }
  }, 'partner-gate: cleanup')
}

export const inject = ['tools', 'systemPrompt', 'agents']
