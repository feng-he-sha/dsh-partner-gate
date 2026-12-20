# 验证记录 · 开工前搭档 v0.1

日期：2026-12-18。环境：本轮桌面 DSH（运行时报告 `0.3.0-rc.4`，`DSH_PROFILE=desktop`）。

## 1. 安装与接线

- `plugin_manager install_bundle` → `application: applied`；插件条目 `include:partner-gate`（`@local/dsh-partner-gate`）为 `enabled: true`、`fiberPhase: active`。
- Client 侧 `Slots.listSubTree('conversation.input.dock')` 中可见占用项：`id: partner-gate`、`order: 15`、`active: true`。
- Host 注册了 `GET /api/partner-gate/state?sessionId=…`（仅回环）与 `/partner on|off|status` 命令。
- 未认证的 shell 请求该 HTTP 路由返回 `401`（外层的 Web API 鉴权先拦下）；页面内带认证的同源 `fetch` 才是设计路径。此点未能用认证客户端独立核验。

## 2. 自动化单元测试

命令：`node --test test/host.test.mjs`（Node v25.2.1）。

结果：**2 passed / 0 failed**。覆盖：

- 人类任务消息进入 `gate`，只读白名单为 `read`、`glob`、`ask_user_question` 等，`write` / `pwsh` 被 guard 拒绝；非人类来源与斜杠命令不触发。
- 选「按我原来的做法」写入 original、关闭闸门、恢复工具并注入开工依据。
- 拍板后的「继续」「go ahead」「thank you」直接放行；新任务重新进闸门。
- `partner_confirm` 调用 `ask` 等待期间 `awaitingDecision=true`，返回后清除；纯问答/普通阶段不会把“等你拍板”设为真。
- 自由补充 / 「再聊聊」留在 gate 且不注入执行依据；「先不做」结束本轮、不注入；关闭确认卡 / 跳过问题均不解锁。
- 插件重载后从状态文件恢复 `gate` / `executing` / `suspended` 三种状态。

## 3. 真实 Host 会话端到端（测试用临时 harness，已卸载）

用临时的 `@local/dsh-partner-gate-harness` 通过 `ctx.sessionController` 新建标准预设会话、发送真实用户消息，并代替浏览器回答确认卡。测试会话的 cwd 是插件目录本身；测试文件在验证后全部删除。观察来自会话事件、插件状态文件与问题卡内容。

| 场景 | 观察结果 |
|---|---|
| 普通写文件任务 | 系统消息包含「开工前搭档」提示词；`request/header` 工具列表只有只读工具、`ask_user_question`、`partner_confirm`（`write`/`pwsh` 等不在列表；`cua_run_code` 仍可见）；确认前文件不存在。搭档调用 `glob` 查重后调用 `partner_confirm`。 |
| 选择「按这个方案开工」 | 问题卡 header「开工确认」，含 brief 与 3 个选项；确认后状态从 `gate` 变 `executing`，注入 `source.kind: partner-gate` 的开工依据；下一步工具列表恢复，`write` 执行，`e2e-note.txt` 内容为 `hello-from-partner-gate`；搭档阶段系统提示词被撤下；`partner_confirm` 从工具列表移除。 |
| 拍板后发「谢谢」 | 没有进入搭档阶段、没有新问题卡；主代理正常回复「不客气」，状态保持 `executing`。 |
| 新任务 + 自由修改意见 | 新任务重新进入 `gate`。第一次确认用自定义回复「文件名改成 e2e-renamed.txt，内容改成 renamed-line。」→ 状态保持 `gate`、不执行；搭档更新 brief 后再次 `partner_confirm`；第二次选「按这个方案开工」→ 只创建了 `e2e-renamed.txt`，内容 `renamed-line`。 |
| 选「先不做」 | 状态回 `idle`，目标文件不存在，回合结束。 |
| `/partner off` 后发消息 | 命令返回成功；状态 `suspended=true`；任务没有进入搭档，直接创建 `e2e-suspended.txt`。 |
| `/partner on` 后新任务 | 恢复拦截：先 `gate`，确认后执行并创建 `e2e-resumed.txt`。 |
| 带 original 的确认卡 | 选项为「按这个方案开工 / 按我原来的做法 / 再聊聊 / 先不做」；选「按我原来的做法」后 `lastChoice=original`，状态里的 brief 变为 original，主代理按 original 只回复、不改文件（文件内容保持不变）。 |
| 插件 Host 重载后新任务 | 状态文件保留；新任务仍先进入 `gate`，确认后执行并创建 `e2e-reload.txt`。 |

## 4. 未验证 / 已知限制

- **桌面视觉未目视确认。** 为查看真实 Web 渲染请求过 Computer Use 访问 DeepSeek Harness，但授权等待超时，未获批准；按规则没有重试。因此状态条、确认卡在浏览器里的实际外观、深浅主题与可读性尚未用截图确认。Client slot 已注册为 active 是能拿到的注册层证据，不等同于视觉验收。
- 测试 harness 自动回答了确认卡；浏览器端真实点击（含「再聊聊」、关闭卡片、跳过）未在页面里实际点过。关闭卡片 / 跳过 / 错误分支由单元测试覆盖。
- 少数 Agent 作用域直挂工具（如 `cua_run_code`）在搭档阶段仍会出现在工具列表，只靠 guard 在执行前拦截；`write`、`pwsh` 的 guard 拒绝已被单元测试覆盖，`cua_run_code` 未做真实调用测试。
- 尚未在非 `standard` 预设（如 PTC-only、minimal）或远程/移动端会话中验证。
- 纯问答交由搭档直接回答、不要求确认；如果模型判断偏差，它可能仍会发起确认卡（表现为多问一次，而不是绕过闸门）。
- 确认卡标题、选项与工具提示固定为中文；搭档正文跟随对话语言，状态条与元数据有中英双语。英文元数据已改为引用实际的中文按钮，并明确说明这一点。

## 4.1 UX 评审与修复

交付前由独立只读子代理做了 UX/代码评审；据其发现修复并通过单元测试：

- 纯问答/普通搭档阶段不再显示“在和你确认”：Host 增加 `awaitingDecision`，只在确认卡真正等待选择时为真；状态条区分「搭档阶段 · 尚未执行任务」与「搭档在等你拍板 · 尚未执行」。
- 英文确认词（`go ahead`、`thank you` 等）因空格归一化不匹配的问题已修，并加单测。
- 文档/元数据改为说明「按我原来的做法」仅在提供 original 时出现；英文元数据改为中文按钮实际文案。
- Client 的 locale 字典注册改由 `ctx.effect` 管理；状态轮询增加请求序号与 AbortController，避免旧会话响应覆盖新会话；窄屏不再整段隐藏 `/partner off` 提示。
- 隐私表述改为“插件自身不做遥测/额外上报；沿用 DSH 当前模型，联网工具查询内容交给对应提供方”。

## 5. 清理

- 临时 harness 已从 profile 卸载；`@local/dsh-partner-gate` 保留并处于启用状态。
- 测试中创建的 `e2e-*.txt` 全部删除；测试会话的状态条目已从插件状态文件清除。
- 两个端到端测试会话已调用 `archiveSession` 归档（返回成功），未作为正式会话保留；测试 harness 仅作本地开发参考，未提交到本仓库，也不属于安装 bundle，也不在 `files` 列表。
