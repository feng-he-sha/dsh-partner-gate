import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

/**
 * Minimal fake of the Cordis surface the host plugin uses. This pins the gate
 * state machine and the fail-closed guard independently of the DSH runtime.
 */
function makeHarness(stateFile) {
  process.env.PARTNER_GATE_STATE_FILE = stateFile
  const handlers = new Map()
  const sections = []
  let guard
  let registeredTool
  let lastRestriction
  let registerCount = 0
  let disposeToolCount = 0
  let disposeRestrictionCount = 0
  let lastAsk
  let onAsk
  let concludeTurnCount = 0
  const injected = []
  const answers = []
  const warnings = []

  const agent = {
    id: 'agent-test',
    session: { id: 'agent-test' },
    inject(message) { injected.push(message) },
    ctx: {
      tools: {
        register(definition) {
          registeredTool = definition
          registerCount++
          return () => { disposeToolCount++ }
        },
        restrict(filter) {
          lastRestriction = filter
          return () => { disposeRestrictionCount++ }
        },
      },
    },
  }

  const queue = (...items) => answers.push(...items)
  const ctx = {
    logger: { warn: (...args) => warnings.push(args) },
    systemPrompt: {
      section(section) { sections.push(section); return () => {} },
      getSectionOrder() { return 500 },
    },
    tools: {
      guard(fn) { guard = fn; return () => {} },
      getAll() {
        return [
          { name: 'read' }, { name: 'glob' }, { name: 'write' }, { name: 'pwsh' },
          { name: 'ask_user_question' },
        ]
      },
    },
    agents: {
      list: () => [],
      get: (id) => (id === agent.id ? agent : undefined),
    },
    on(name, fn) {
      const list = handlers.get(name) ?? []
      list.push(fn)
      handlers.set(name, list)
      return () => {}
    },
    effect(fn) { try { fn() } catch { /* disposers are irrelevant here */ } },
    inject() {},
    get(name) {
      if (name === 'userQuestions') {
        return {
          async ask(request) {
            lastAsk = request
            onAsk?.()
            const next = answers.shift()
            if (next instanceof Error) throw next
            return next ?? { answers: [] }
          },
        }
      }
      return undefined
    },
  }

  apply(ctx)

  const emitInbox = (text, source = { kind: 'user' }, role = 'user') => {
    for (const fn of handlers.get('agent/inbox/inserted') ?? []) {
      fn({ agent, message: { role, source, content: [{ type: 'text', text }] } })
    }
  }
  const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8')).sessions['agent-test']
  const gateText = () => sections.find(s => s.name === 'partner:gate').text({ agent })
  const execContext = () => ({
    agent,
    signal: new AbortController().signal,
    concludeTurn: () => { concludeTurnCount++ },
  })

  return {
    agent, queue, emitInbox, state, gateText, execContext,
    guard: (exec) => guard(exec),
    get tool() { return registeredTool },
    get lastAsk() { return lastAsk },
    setOnAsk(fn) { onAsk = fn },
    get registerCount() { return registerCount },
    get disposeToolCount() { return disposeToolCount },
    get disposeRestrictionCount() { return disposeRestrictionCount },
    get injected() { return injected },
    get warnings() { return warnings },
    get concludeTurnCount() { return concludeTurnCount },
    get lastRestriction() { return lastRestriction },
  }
}

test('partner gate: enters gate, restricts tools, confirms, re-gates, revises, declines', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'partner-gate-test-'))
  const stateFile = path.join(dir, 'state.json')
  try {
    const h = makeHarness(stateFile)

    // No state yet: no gate prompt and no guard.
    assert.equal(h.gateText(), '')
    assert.equal(h.guard({ agent: h.agent, name: 'write' }), undefined)

    // A human task message opens the gate and restricts tools.
    h.emitInbox('帮我写一个文件')
    assert.equal(h.state().phase, 'gate')
    assert.equal(h.state().awaitingDecision, false)
    assert.match(h.gateText(), /开工前搭档/)
    assert.match(h.guard({ agent: h.agent, name: 'write' }), /尚未拍板/)
    assert.match(h.guard({ agent: h.agent, name: 'pwsh' }), /尚未拍板/)
    assert.equal(h.guard({ agent: h.agent, name: 'read' }), undefined)
    assert.equal(h.guard({ agent: h.agent, name: 'ask_user_question' }), undefined)
    assert.equal(h.tool.name, 'partner_confirm')
    assert.deepEqual([...h.lastRestriction.allow].sort(), ['ask_user_question', 'glob', 'read'])
    assert.equal(h.injected.length, 0)

    // Non-human messages and slash commands must not open a new gate.
    h.emitInbox('injected notice', { kind: 'other' })
    h.emitInbox('/plan off')
    assert.equal(h.registerCount, 1)

    // Choosing "use my original approach" hands the original brief to the
    // executor, closes the gate and restores the tools.
    h.queue({ answers: [{ id: 'partner-confirm', selected: ['按我原来的做法'] }] })
    let result = await h.tool.execute({ brief: '新方案：写新文件', original: '原方案：改旧文件' }, h.execContext())
    assert.equal(result.status, 'original')
    assert.equal(h.state().phase, 'executing')
    assert.equal(h.state().brief, '原方案：改旧文件')
    assert.equal(h.gateText(), '')
    assert.equal(h.guard({ agent: h.agent, name: 'write' }), undefined)
    assert.equal(h.disposeRestrictionCount, 1)
    assert.equal(h.disposeToolCount, 1)
    assert.equal(h.injected.length, 1)
    assert.match(h.injected[0].content[0].text, /原方案：改旧文件/)
    assert.equal(h.injected[0].source.kind, 'partner-gate')
    assert.equal(h.injected[0].source.form, 'notice')
    assert.equal(h.lastAsk.questions[0].header, '开工确认')
    assert.deepEqual(h.lastAsk.questions[0].options.map(o => o.label), ['按这个方案开工', '按我原来的做法', '再聊聊', '先不做'])

    // Simple acknowledgements after confirmation pass straight through.
    h.emitInbox('继续')
    assert.equal(h.state().phase, 'executing')
    assert.equal(h.registerCount, 1)
    h.emitInbox('go ahead')
    h.emitInbox('thank you')
    assert.equal(h.state().phase, 'executing')
    assert.equal(h.registerCount, 1)

    // A new task message re-opens the gate.
    h.emitInbox('再帮我改另一个文件')
    assert.equal(h.state().phase, 'gate')
    assert.equal(h.registerCount, 2)
    assert.match(h.gateText(), /开工前搭档/)

    // Free-form feedback stays in the gate; nothing is injected or unlocked.
    let awaitingDuringAsk
    h.setOnAsk(() => { awaitingDuringAsk = h.state().awaitingDecision })
    h.queue({ answers: [{ id: 'partner-confirm', selected: [], custom: '改成红色' }] })
    result = await h.tool.execute({ brief: '新方案：改成蓝色' }, h.execContext())
    assert.equal(awaitingDuringAsk, true)
    assert.deepEqual(result, { status: 'revise', feedback: '改成红色' })
    assert.equal(h.state().phase, 'gate')
    assert.equal(h.state().awaitingDecision, false)
    h.setOnAsk(undefined)
    assert.equal(h.injected.length, 1)
    assert.match(h.gateText(), /开工前搭档/)
    assert.match(h.guard({ agent: h.agent, name: 'write' }), /尚未拍板/)
    assert.equal(h.concludeTurnCount, 0)

    // The plain "talk more" option returns to the partner with no approval.
    h.queue({ answers: [{ id: 'partner-confirm', selected: ['再聊聊'] }] })
    result = await h.tool.execute({ brief: '新方案：改成蓝色' }, h.execContext())
    assert.deepEqual(result, { status: 'revise', feedback: '' })
    assert.equal(h.state().phase, 'gate')

    // "Do not start" closes the gate, ends the turn without injecting work.
    h.queue({ answers: [{ id: 'partner-confirm', selected: ['先不做'] }] })
    result = await h.tool.execute({ brief: '新方案：改成绿色' }, h.execContext())
    assert.equal(result.status, 'declined')
    assert.equal(h.state().phase, 'idle')
    assert.equal(h.injected.length, 1)
    assert.equal(h.concludeTurnCount, 1)
    assert.equal(h.gateText(), '')
    assert.equal(h.guard({ agent: h.agent, name: 'write' }), undefined)

    // A fresh task is gated again; a dismissed card ends the turn but leaves
    // the gate locked for the user's next message.
    h.emitInbox('再来一个任务')
    assert.equal(h.state().phase, 'gate')
    const regs = h.registerCount
    h.queue(Object.assign(new Error('cancelled'), { code: 'ASK_CANCELLED' }))
    result = await h.tool.execute({ brief: '新方案：写报告' }, h.execContext())
    assert.equal(result.status, 'dismissed')
    assert.equal(h.state().phase, 'gate')
    assert.equal(h.injected.length, 1)
    assert.equal(h.concludeTurnCount, 2)
    assert.equal(h.registerCount, regs)
    assert.match(h.guard({ agent: h.agent, name: 'write' }), /尚未拍板/)
    assert.match(h.gateText(), /开工前搭档/)

    // A skipped question is not approval.
    h.queue({ answers: [{ id: 'partner-confirm', selected: [] }] })
    result = await h.tool.execute({ brief: '新方案：写报告' }, h.execContext())
    assert.equal(result.status, 'skipped')
    assert.equal(h.state().phase, 'gate')
    assert.equal(h.injected.length, 1)

    // Approval closes the gate and injects the approved brief.
    h.queue({ answers: [{ id: 'partner-confirm', selected: ['按这个方案开工'] }] })
    result = await h.tool.execute({ brief: '新方案：写报告' }, h.execContext())
    assert.equal(result.status, 'confirmed')
    assert.equal(h.state().phase, 'executing')
    assert.equal(h.state().brief, '新方案：写报告')
    assert.equal(h.gateText(), '')
    assert.equal(h.injected.length, 2)
    assert.match(h.injected[1].content[0].text, /新方案：写报告/)
    assert.equal(h.guard({ agent: h.agent, name: 'write' }), undefined)

    // An unexpected question error propagates without unlocking anything.
    h.emitInbox('再做一个任务')
    h.queue(new Error('provider exploded'))
    await assert.rejects(() => h.tool.execute({ brief: 'x' }, h.execContext()), /provider exploded/)
    assert.equal(h.state().phase, 'gate')
    assert.match(h.guard({ agent: h.agent, name: 'write' }), /尚未拍板/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('partner gate: a persisted gate and executing state reload correctly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'partner-gate-test-'))
  const stateFile = path.join(dir, 'state.json')
  try {
    fs.writeFileSync(stateFile, JSON.stringify({
      version: 1,
      sessions: { 'agent-test': { phase: 'gate', suspended: false, updatedAt: Date.now() } },
    }))
    let h = makeHarness(stateFile)
    assert.match(h.gateText(), /开工前搭档/)
    assert.match(h.guard({ agent: h.agent, name: 'write' }), /尚未拍板/)

    fs.writeFileSync(stateFile, JSON.stringify({
      version: 1,
      sessions: { 'agent-test': { phase: 'executing', suspended: false, updatedAt: Date.now() } },
    }))
    h = makeHarness(stateFile)
    assert.equal(h.gateText(), '')
    assert.equal(h.guard({ agent: h.agent, name: 'write' }), undefined)

    fs.writeFileSync(stateFile, JSON.stringify({
      version: 1,
      sessions: { 'agent-test': { phase: 'gate', suspended: true, updatedAt: Date.now() } },
    }))
    h = makeHarness(stateFile)
    assert.equal(h.gateText(), '')
    assert.equal(h.guard({ agent: h.agent, name: 'write' }), undefined)
    h.emitInbox('暂停时直接执行')
    assert.equal(h.state().phase, 'gate')
    assert.equal(h.registerCount, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
