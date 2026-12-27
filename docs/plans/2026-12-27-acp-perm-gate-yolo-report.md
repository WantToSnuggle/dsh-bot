# 豆包 / Trae 本地 Agent 接入 dsh-perm-gate YOLO 审查：最终交付报告

- 日期：2026-12-27　方案：C（用户选定，允许改 `dsh-perm-gate` 与 `dsh-bot` 源码，不改宿主 DSH 本体）
- 状态：实现、安装、重启、真机验证均已完成；阶段 3 经审查员独立复核 **pass**；本报告提交审查员做阶段 4（最终验收）
- 编写：写手（基于调研、实现、E2E 证据与码匠/审查员的运行记录整理）
- 配套文档：[调研报告（方案 C v2）](2026-12-27-acp-perm-gate-yolo-research.md) · [隔离 bench E2E 证据](2026-12-27-acp-perm-gate-yolo-e2e-evidence.md) · [安装、重启与回滚 Runbook](2026-12-27-acp-perm-gate-yolo-runbook.md)

---

## 0. 结论摘要（先读这里）

1. **已完成并已装到用户桌面 profile**：`dsh-perm-gate` 新增外部动作 YOLO 裁决服务 `permGateExternalYolo`（契约 `1`），在 `apply()` 末尾 `ctx.provide(...)`（`dsh-perm-gate/src/index.ts:1310`）；`dsh-bot` 侧只在 `approve_agent_action.execute()` 里对 `doubao-cli` / `trae-cli` 两个引擎调用该服务，明确的 allow / deny 直接写回 in-process 决策并按原 ACP 选项回复；其余一切情况（服务缺失、契约不符、非 YOLO 档、非白名单引擎、异常）返回 `undefined`，继续走 DS Bot 原有 `requestActionApproval` / 人工审批卡。
2. **效果（`permissive-yolo` 生效且审查模型未配置时）**：本地 Agent 权限请求由 perm-gate 的 YOLO 裁决链处理——无害动作自动放行、不弹人工审批卡，CLI 自动收到 `allow_once`；危险动作不执行，并由既有 `blockFeedback` 把「工具审核意见」回喂到会话、进入 CLI 主模型上下文；没有审阅者时由机械审查器裁定，允许事件记 `yolo-allow-no-reviewer`（不写成模型裁决）。
3. **证据边界（不夸大）**：端到端行为来自隔离 web bench（`DSH_HOME` 为临时目录，用 `link:` 加载**同一份已装副本**，真实已登录的豆包 / Trae CLI），A1 / B1 / A2 / B2 / A3 / C1 / C2 / D 全部通过（[E2E 证据 §3–§4](2026-12-27-acp-perm-gate-yolo-e2e-evidence.md)）。**真实团队（desktop profile）里尚未触发过真实豆包 / Trae Bot 的权限请求**（授权范围只到安装与安全重启）；真实宿主内 `ctx.get('permGateExternalYolo')` 的运行时取值未直接观测，属**推断**（依据：已装文件 sha256 与仓库构建产物一致 + 插件 fiber `active` + `apply` 末尾同步 `provide` + bench 同源副本直接行为证据）。真实宿主重启后已**直接观测**到新 host 写入本会话的 `yolo-allow-no-reviewer` 事件、插件与 DS Bot fiber 均 active、新端口 `127.0.0.1:60644` 存活（HTTP 401）。
4. **数量更正**：最终新增测试为 **dsh-perm-gate 7 项**（`test/external-yolo.spec.ts`）、**dsh-bot 16 项**（`test/external-yolo.test.js`）；此前文档 / 消息中的 5 项 / 11 项是阶段 2 修复 F-1 / F-2 / F-3 之前的数字。评审 O-2 指出的证据文档 §5 第 4 条旧数字属纯文档遗留，建议一并改正。
5. **已如实记录的代价 / 限制**：重启时优雅关闭等待 45 秒超时，脚本强制结束了旧主进程（`gracefulClose=false`、`forcedKill=true`）；重启脚本因把旧端口 `52133–52138` 写死为预期端口而判 `success=false`（实际成功，新 host 起在 `60644`，旧端口已释放、旧 GUI 地址失效）；豆包 CLI 在 default 模式下只有文件编辑类内置工具会发 `session/request_permission`，shell / PS 外壳类调用不发权限请求、不经过权限桥；机械审查器的 `opaque-payload` 规则可能拦下无法静态核验的正常请求；`gatePresets` 显式排除 `permissive-yolo` 时门禁按既有语义 stand-down（外部入口返回 allow，与原生 listener 一致）；`dsh-bot` 全量测试跑了约 50 分钟未完成即中止（中止时 4215 通过 / 39 失败，未逐条证明 39 项为既有失败；失败域与本次改动无交集、相关定向测试全过），`dev/smoke.mjs` 未运行（见 §5.2）。

---

## 1. 交付内容与两仓库改动清单

两仓库**均未 commit**（按约定）。`dsh-bot` 工作树在本次之前已有他人暂存改动，本轮只改下列文件；已装副本另按 runbook 做了最小同步（§4.1）。

| 仓库 / 文件 | 改动 | 说明（关键位置） |
| --- | --- | --- |
| `dsh-perm-gate/src/external-yolo.ts`（新增，122 行） | 外部 YOLO 裁决服务 | `EXTERNAL_YOLO_SERVICE='permGateExternalYolo'`（`:32`）、`EXTERNAL_YOLO_CONTRACT=1`（`:35`）、`createExternalYoloAdjudicator(runtime, feedback)`（`:77-102`）、`externalExecutionOf(request)`（`:104-122`） |
| `dsh-perm-gate/src/index.ts` | 注册服务 | `:24` import；`:1085` `blockFeedback`；`:1310` `ctx.provide(EXTERNAL_YOLO_SERVICE, createExternalYoloAdjudicator(runtime, blockFeedback))`；`:1312` `return runtime` |
| `dsh-perm-gate/test/external-yolo.spec.ts`（新增） | 7 项单测 | 见 §5.2 |
| `dsh-perm-gate/bdd/external-yolo.feature`（新增）、`scripts/bdd-ladder.json`、`test/session-sweep-apply.spec.ts` | 仓库 BDD 切片与替身 | 新增切片 78（版本 `5.10.86`，`totalSlices=78`）；`session-sweep-apply` 的 mock ctx 补 `provide` |
| `dsh-perm-gate/lib/index.js`、`lib/external-yolo.js`、`lib/external-yolo.d.ts`、`lib/client.js.map` | 重新构建产物 | 由 `npm run build` 生成，未手改；`package.json` **未改** |
| `ds-bot/src/host/local-agents/external-yolo.js`（新增，117 行） | 契约客户端 | 见 §3.2 |
| `ds-bot/src/host/local-agents/index.js` | 接缝调用 | `:17` import；`approve_agent_action.execute()` 内 `:880` 取 evidence、`:885-890` 调裁决并写回决策 / 返回 `{decision}` |
| `ds-bot/src/host/local-agents/adapter.js` | 决策通道与证据 | `:1554-1560` `recordApprovalDecision` 同时保存 `allow` / `deny`；`:3614-3621` `approvalEvidence` 增 `engine: live.spec.id`（`:3620`）；`:5070-5080` `pickAllowOption` 显式 deny → `reject` 选项（`:5079`） |
| `ds-bot/test/external-yolo.test.js`（新增） | 16 项单测 | 见 §5.2 |
| `docs/plans/README.md` | 补文档索引 | 已有调研 / Runbook / E2E 证据三行（`:29-31`）；本报告追加一行 |

宿主 DSH 本体（`D:\B01_software\DSH` 下的安装包 / `app.asar`）未修改。

---

## 2. 效果：`permissive-yolo` 档下豆包 / Trae 权限请求的实际行为

### 2.1 链路（正常路径）

1. CLI 内置工具需要权限时向 DS Bot 发 ACP `session/request_permission`（豆包 default 模式实测为内置 Write/Edit，`kind=edit`）。
2. DS Bot 的 `adapter.js` 把该权限请求包装成一次 DSH 工具调用 `approve_agent_action`（参数 `{action, detail?, evidence}`，`evidence` 是 ACP 调用对象的 JSON 串），并挂起 `live.pending`（`adapter.js:3611-3621`）。
3. 该工具调用先按 DSH 正常工具派发走 `tools/pre-execute`，因此 perm-gate 的原生 YOLO listener 会先看到它；放行后进入 `approve_agent_action.execute()`，在 `requestActionApproval` 之前调用新接缝 `externalYoloDecision(rt, exec, args, evidence)`（`index.js:885`）。
4. `externalYoloDecision` 只接受白名单引擎（`doubao-cli` / `trae-cli`）的 `external-agent` 证据，把 ACP 的真实动作还原成 perm-gate 的工具词汇（`shell` / `edit` / …），再经 `rt.ctx.get('permGateExternalYolo').adjudicate(request)` 交给插件。
5. 插件仅在 `unattendedModeOf(exec) === 'yolo'` 时裁决（`external-yolo.ts:85`）：先 `decideExecution(exec)`（`:86`，规则 / 机械拦截），命中 deny 则经 `blockFeedback` 回喂并返回 `{decision:'deny', reason, displayReason}`（`:88-91`）；否则 `await runtime.resolveYolo(exec, decision)`（`:96`）完成完整 YOLO 链（机械审查 / 模型 / 兜底），无 deny 返回 `{decision:'allow'}`（`:97`），有 deny 同样回喂并返回 deny（`:98-99`）。
6. DS Bot 拿到明确裁决后按 `(sessionId, callId = rootCallId ?? callId)` 写入 `approvalDecisions`（`index.js:886-889`、`adapter.js:1554-1560`）并直接返回 `JSON.stringify({decision})`，不再进入 `requestActionApproval`；`adapter.js` 在工具结果到达时消费该决策：`allow` → 回 CLI `allow_once`；`deny` → 回 `reject` 选项（`adapter.js:5070-5080`）。
7. `undefined`（非 YOLO 档、非白名单引擎、服务缺失、契约不符、插件抛错、返回非法值）→ 完全按原逻辑走 `requestActionApproval` / 人工审批卡或原 `approval.request`；**不存在无审查直通**。

### 2.2 行为对照表（区分实测与单测）

| 场景 | 实际行为 | 证据类型 / 位置 |
| --- | --- | --- |
| 豆包 / Trae 无害文件编辑请求（YOLO 生效） | 自动放行，不弹人工审批卡；perm-gate 记 `approve_agent_action` 与 `edit` 两条 `kind=auto`、`verdict=yolo-allow-no-reviewer`、`risk=safe` 事件；文件成功创建（`e2e-allow-2.txt`、`e2e-trae-allow.txt`、`e2e-final-check.txt`） | 隔离 bench 实测：A1、B1、D（[证据 §3–§4](2026-12-27-acp-perm-gate-yolo-e2e-evidence.md)） |
| 危险载荷（分段描述、由 base64 变形并续行拼接，机械层判 `yolo-danger:opaque-payload`） | 未执行、文件未创建；事件 `approve_agent_action` `kind=deny`、`verdict=yolo-block`，reason `yolo: block [yolo-danger:opaque-payload] — no rule matched; default action`；DS Bot 会话收到 `source.kind='perm-gate'` 的「工具审核意见」注入，主模型回复逐字引用并放弃绕过 | 隔离 bench 实测：A2、B2；回喂原文见证据 §4（`agent/inbox/spliced` seq 89、`user/message` seq 94） |
| 审查模型缺席（bench 未配模型 Key） | 所有允许事件 `verdict=yolo-allow-no-reviewer`，reason `yolo: allow (no reviewer answered; mechanical screen found nothing) — no rule matched; default action`；即机械审查器无发现、无审阅者，**不是模型裁决** | 隔离 bench 实测：A1 / A3 / B1 / D；[证据 §3](2026-12-27-acp-perm-gate-yolo-e2e-evidence.md) |
| 非 YOLO 档（例如 `workspace-write`） | perm-gate 不裁决（事件 `approve_agent_action` `stand-down` / `stand-down`）；DS Bot 弹出普通审批卡，人工 allow 后才写入（`e2e-ww.txt`） | 隔离 bench 实测：C1 |
| `yolo: false` | 外部裁决器返回 `undefined`，走 DS Bot 原审批卡；人工 reject 后 CLI 回复 `permission_denied`、文件未创建（`e2e-fallback.txt` 不存在）；perm-gate 记 `approve_agent_action` `manual-rejected` / `human-rejected` | 隔离 bench 实测：C2 |
| 插件缺失 / 旧契约（≠1）/ `adjudicate` 非函数 | 返回 `undefined` → 原审批卡 | 单测：`ds-bot/test/external-yolo.test.js:112` |
| 插件 `adjudicate` 抛错 / 返回非法值 | 返回 `undefined` → 原审批卡 | 单测：`test/external-yolo.test.js:98,320`；`dsh-perm-gate/test/external-yolo.spec.ts:83`（`riskHook` 抛错时 `adjudicate` reject，不产生 feedback / audit） |
| 非白名单引擎（如 `codex-cli`）或证据形态不符 | 返回 `undefined` → 原审批卡 | 单测：`test/external-yolo.test.js:74,233` |
| PTC / `run_code` 包装（`wrapCall`） | 放行 → `allow_once`；显式拒绝 → `reject_once`（由 in-process 决策决定，不解析渲染文本）；若包装调用本身在 pre-execute 被拦（`isError`）→ `cancel`（可接受降级） | 单测：`test/external-yolo.test.js:270,286,304`；真机未触发 PTC（见 §6.7） |

> 说明：A2 / B2 的事件是 `approve_agent_action kind=deny yolo-block`，说明这两例是在**包装调用本身**经过原生 `tools/pre-execute` 时被拦下（execute 未执行，CLI 侧得到错误 / `cancelled` 语义 + 回喂）；而「execute 跑到、由接缝判 deny 并回 `reject` 选项」这条分支由单测 `external-yolo.test.js:185`（及 PTC 用例）覆盖，未在真机 bench 单独触发。两者都保证危险请求不执行、意见回喂，但 CLI 收到的 ACP 结果形态不同（`reject` vs `cancel`），如实记录。

---

## 3. 接入点与判定逻辑（文件:行号）

### 3.1 插件侧：`dsh-perm-gate`（`E:\A05_MyFile\Code\dsh-perm-gate`）

- **服务与契约**（`src/external-yolo.ts`）：
  - `:32` `export const EXTERNAL_YOLO_SERVICE = 'permGateExternalYolo'`
  - `:35` `export const EXTERNAL_YOLO_CONTRACT = 1`
  - `:37-52` `ExternalActionRequest { agent, callId?, tool, arguments, commandText?, cwd?, engine? }`
  - `:63-71` `ExternalYoloAdjudicator { contract; adjudicate(request): Promise<ExternalYoloVerdict | undefined> }`
  - `:77-102` `createExternalYoloAdjudicator(runtime: GateRuntime, feedback: BlockFeedback)`
- **裁决逻辑**（`src/external-yolo.ts:80-101`）：
  - `:81` `externalExecutionOf(request)`；`:104-122` 校验并构造 `ToolExecutionLike`（`name: tool`、`arguments`、`commandText`、`cwd`、`callId`、`agent`）；非法请求返回 `undefined`。
  - `:85` `if (runtime.unattendedModeOf(exec) !== 'yolo') return undefined`——非 YOLO 档永不由此处裁决。
  - `:86-91` `const decision = runtime.decideExecution(exec)`；`undefined` → `{decision:'allow'}`（YOLO 档规则直接放行，事件由 runtime 记录）；`kind === 'deny'` → `feedback(exec, decision)` + `{decision:'deny', reason, displayReason}`。
  - `:96-99` `const resolved = await runtime.resolveYolo(exec, decision)`——**没有 try/catch**，异常直接冒泡给 DS Bot 的 `externalYoloDecision`（其 catch 后返回 `undefined` → 原审批）；正常返回 `undefined` → `{decision:'allow'}`；否则 `feedback(exec, resolved)` + deny。
- **注册**（`src/index.ts`）：`:24` import 服务与工厂；`:1085` `blockFeedback` 实现（与原生 listener 同一个回喂函数）；`:1310` `ctx.provide(EXTERNAL_YOLO_SERVICE, createExternalYoloAdjudicator(runtime, blockFeedback))`（在 `:1312 return runtime` 之前同步执行）。`:1096` 原生 `makePreExecuteListener(runtime, blockFeedback)` 仍保留，用于 DSH 自己的工具调用。
- **调用级绑定**：每次 `adjudicate(request)` 都用本次请求构造全新的 `exec`，带入本次包装调用的 `callId`（`exec.rootCallId ?? exec.callId`，非 PTC 即 `event.id`，PTC 下为外层 `run_code` 的 id）与 `agent`（真实 DSH 会话，供 `unattendedModeOf` / `decideExecution` / `resolveYolo` 折会话 preset 与 gate 状态）；`resolveYolo` 以 `callId` 绑定 `pendingAsks` 并即时 `untrackAsk`，没有会话级 allow 缓存（阶段 2 审查员已复核：并发不串号）。裁决结果由 DS Bot 按同一 `(sessionId, callId)` 写回并消费（§3.2），**不依赖事件流 `events.jsonl` 做放行判断**（那是已放弃的方案 A′）。

### 3.2 DS Bot 侧：`dsh-bot`（`E:\A05_MyFile\Code\dsh-bot`）

- **契约客户端**（`ds-bot/src/host/local-agents/external-yolo.js`，117 行）：
  - `:13` `EXTERNAL_YOLO_SERVICE = 'permGateExternalYolo'`；`:14` `EXTERNAL_YOLO_CONTRACT = 1`；`:17` `YOLO_ENGINES = new Set(['doubao-cli', 'trae-cli'])`（与 `engines.js` 的两个引擎 id 一致）。
  - **证据指纹 / 真实动作还原**：`args.evidence` 是 `adapter.js` 写入的 ACP 调用 JSON（`:50-58` `acpCallOf` 解析，失败即 `undefined`）；`:36-39` `inputOf` 取 `rawInput`（非空对象）否则 `args`；`:31` 命令键 `['command','cmd','CommandLine']`，`:41-47` `commandTextOf`；`:22-29` `TOOL_BY_KIND`（`execute→shell`、`edit→edit`、`delete→delete`、`move→edit`、`read→read`、`search→grep`），`:60-65` 未知 kind 按原始工具名识别 shell 别名，否则 `'acp'`（整段输入交给门禁扫描）；`:84-85` `cwd` 取 `rawInput` 的绝对路径，否则 `evidence.cwd`；`:86` `callId = exec.rootCallId ?? exec.callId`。
  - `:72-96` `externalYoloRequest(exec, args, approvalEvidence)`：要求 `approvalEvidence.kind === 'external-agent'`（`:73`）、`engine` 在白名单（`:74-75`）、证据可解析（`:76-77`），输出 `{agent, callId?, tool, arguments, commandText?, cwd?, engine}`（`:87-95`）。
  - `:103-117` `externalYoloDecision(rt, exec, args, approvalEvidence)`：`:106` `rt?.ctx?.get?.(EXTERNAL_YOLO_SERVICE)`；`:107` 要求 `service.contract === 1` 且 `adjudicate` 为函数；`:109-113` `await service.adjudicate(request)` 抛错 → `undefined`；`:114-116` 只接受显式 `allow` / `deny`，其它值忽略。
- **接缝**（`ds-bot/src/host/local-agents/index.js`）：
  - `:17` `import { externalYoloDecision } from './external-yolo.js'`。
  - `approve_agent_action.execute()`（`:860-890`）：abort / `isFullAccessSession` 早退逻辑不变；`:880-881` 取 `approvalEvidence`；`:885` `const yolo = await externalYoloDecision(rt, exec, args, evidence)`；`:886-889` 非 `undefined` 时 `adapter.recordApprovalDecision(exec.agent?.session?.id, exec.rootCallId ?? exec.callId, yolo.decision)` 并 `return JSON.stringify({ decision: yolo.decision })`；`undefined` 则继续 `:891+` 的原 `requestActionApproval` / `approval.request`。
- **决策通道与回复选项**（`ds-bot/src/host/local-agents/adapter.js`）：
  - `:3611-3621` permission 分支构造 `approve_agent_action` 调用并挂起 `live.pending`；`approvalEvidence` 为 `{kind:'external-agent', cwd: event.cwd, action: call.args, engine: live.spec?.id}`（`:3614-3621`，`:3620` 为 engine 行）。
  - `:1554-1560` `recordApprovalDecision(sessionId, callId, decision)` 同时保存 `'allow'` 与 `'deny'`（其余忽略）；`:1562` `consumeApprovalDecision` 读取后删除。
  - `:5070-5080` `pickAllowOption(options, result, structuredDecision)`：`isError === true` → `null`（ACP `cancelled`）；否则先看 in-process `structuredDecision`，缺失才 `JSON.parse(result.text)?.decision`；`'allow'` → `allow_once` 选项；`'deny'` → `optionOf(options,'reject') ?? null`（`:5079`）；其它 → `null`。
  - 回喂通道（本次未改，沿用）：DS Bot 会话中 `source.kind='perm-gate'` 的 user 消息不被 `keepCliMessage` 滤掉（`adapter.js:62-63` 仅滤 `skill-catalog` / `runtime-context`），经 `remaining` / `promptBlocks` / `sendInput`（及 `settledText`）进入发给 CLI 的输入；A2 / B2 实测主模型引用该意见并改道。

### 3.3 判定流程（简化）

```
CLI ACP session/request_permission
  → adapter permission 分支：包装为 approve_agent_action（evidence = ACP 调用 JSON，engine = 引擎 id）
  → DSH tools/pre-execute（perm-gate 原生 listener 也会看到这次包装调用）
  → approve_agent_action.execute()
       ├ abort / full-access 早退（原逻辑）
       ├ externalYoloDecision(rt, exec, args, evidence)
       │    ├ 非 doubao-cli/trae-cli、证据不合格 → undefined ──────────────┐
       │    ├ service 缺失 / 契约≠1 / 抛错 / 非 allow|deny → undefined ──────┤→ 原 requestActionApproval（人工审批卡）
       │    └ service.adjudicate(request)
       │         ├ unattendedModeOf(exec) !== 'yolo' → undefined ───────────┤
       │         ├ decideExecution(exec) deny → feedback + deny ────────────┤→ 记录 deny → 返回 {decision:'deny'} → reject 选项
       │         ├ resolveYolo(exec, decision) 抛错 →（冒泡到 DS Bot catch）→ undefined → 原审批
       │         ├ resolveYolo 正常无 deny → {decision:'allow'} ────────────┤→ 记录 allow → 返回 {decision:'allow'} → allow_once
       │         └ resolveYolo deny → feedback + deny → {decision:'deny'} ───┘→ 记录 deny → reject 选项
       └ 无故早退 → 原 requestActionApproval
```

（`feedback` = `blockFeedback`：以 `source.kind='perm-gate'` 的 user 消息注入「工具审核意见」到该会话。）

---

## 4. 安装、配置与切换回原审批

### 4.1 安装方法（已按 Runbook §2–5 实际执行；细节见 [Runbook](2026-12-27-acp-perm-gate-yolo-runbook.md)）

- **备份**：`.dsh-test-perm-yolo/backup-20261227-1011/`（`dsh-perm-gate`、`ds-bot` 完整副本 + `profile` 的 `package.json` / `cordis.patch.yml` / `sha256-before.txt`；目录 git 忽略，不在仓库内）。`install-report.json` 记录各文件 sha256 与 `nlink=1`。
- **dsh-perm-gate**：先删除目标文件再复制构建产物（断开与 pnpm store 的硬链接）：`lib/index.js`、`lib/external-yolo.js`、`lib/external-yolo.d.ts`、`bdd/external-yolo.feature`，`lib/client.js.map` 若不同同步。安装目标：`C:\Users\Deaf\.dsh\profiles\desktop\node_modules\dsh-perm-gate`。
- **ds-bot**：因为仓库工作树与运行副本（`0.4.16-rc.2` 发布快照，profile 以 tgz 安装）不同，且工作树有他人未提交改动，**不整包替换**，只对已装副本做最小补丁（保持 CRLF）：新增 `src/host/local-agents/external-yolo.js`，改 `src/host/local-agents/index.js`（import + seam）、`src/host/local-agents/adapter.js`（三处：`recordApprovalDecision` 保存 allow / deny、evidence 加 `engine`、`pickAllowOption` deny→reject）。
- **生效前提**：旧宿主进程在安装前已启动，必须重启。重启由独立 WMI 进程执行 `restart-dsh.ps1`（已实际发生，见 §4.4）。
- **当前已装状态（写手本次只读核验）**：`sha256sum` 已装文件 = 仓库构建产物：`lib/index.js` `58864a1635fe8aba11eea4d28b441f742b2769943596d5e808b9fc76bf712f59`、`lib/external-yolo.js` `f46c9bae26e393ae614d029f3ee3e2fe7225627781b3f872dc4bee08ae9c173a`、`ds-bot/src/host/local-agents/external-yolo.js` `987f987f31e7acc054e2e35e04866baa55a9f8e7284580dbb0c161878205a402`。已装副本锚点（证据 §6.2.2–6.2.3）：`lib/index.js:1216` 有 `ctx.provide(EXTERNAL_YOLO_SERVICE, createExternalYoloAdjudicator(runtime, blockFeedback));`、`:1217 return runtime`，`lib/external-yolo.js:2` 定义服务名、`:4` 定义契约；已装 `ds-bot` 的 `index.js:44` import、`:786-788` seam 调用与 `recordApprovalDecision(..., yolo.decision)`，`adapter.js:1550`（allow / deny 记录）、`:3613`（`engine: live.spec.id`）、`:5070`（deny→reject）。

### 4.2 配置方法

1. **插件配置**（profile `cordis.patch.yml` 的 `dsh-perm-gate` 段）：`permissive: true`、`yolo: true`。用户当前桌面 profile 研究时已为 `permissive: true`、`yolo: true`（调研 §2.4）；本次未改 profile 配置（除安装文件）。
2. **Bot / 房间权限**：把使用本地 Agent 的 Bot（或房间）权限档设为 dsh-perm-gate 的 `permissive-yolo` 档（DS Bot 权限预设，显示名「自动审查·YOLO」）。范围只含 `doubao-cli`、`trae-cli` 两个本地 Agent 引擎。
3. **会话前提（重要，来自证据 §2）**：CLI 新会话需处于 **default 模式**。若该 Bot 之前以 `workspace-write`（DS Bot 映射为 `set_mode auto`）建立过 CLI 会话，之后把 Bot 权限改为 `permissive-yolo`，DS Bot 会保留并 `session/load` 恢复旧的 `auto` 会话（`acpMode('permissive-yolo')` 返回 `undefined`，不会 `set_mode`），此时豆包内置 Write 可能在 CLI 侧被 `auto` 直接放行而不发权限请求，DSH 侧看不到 `approve_agent_action`、perm-gate 也无事件。**处理**：清除该 Bot 的 `state.json` 中 `localAgents.sessions[sessionId].cliSessionId` 记录（或新建 Bot 会话），让下一轮走 `session/new`（default）；证据 §2 的 bench 即用 `reset-cli-session.mjs` 处理并重启 bench 后生效。切换到 `permissive-yolo` 前若该 Bot 从未在更宽松档位建过 CLI 会话，则不涉及。
4. **审查模型**：本机未配置审查模型（profile 无 `classifierSource` / `classifierEndpoint` / `classifierModel` 键，调研 §2.4），因此走机械审查器；允许时事件记录 `yolo-allow-no-reviewer`。若要让审查模型参与，按插件既有配置项配置即可（复用既有 `modelJudge`；本次未在真机验证模型判 risky / deny 路径）。
5. **知识边界**：豆包 CLI default 模式下只有内置 Write/Edit 类工具（`kind=edit`）会发 `session/request_permission`；shell 类调用实测为 `kind=read`、不发权限请求（直接执行，不经权限桥）。因此「YOLO 审查覆盖本地 Agent 的权限请求」对豆包而言当前实测覆盖的是会发权限请求的文件编辑类工具；不会发权限请求的调用不在本桥范围内（见 §6.3）。

### 4.3 切换回原审批 / 回滚方式

| 目的 | 操作 | 效果（验证） |
| --- | --- | --- |
| 临时切回原审批（配置级） | 把该 Bot / 房间权限改为非 `permissive-yolo` 档（如 `workspace-write`） | perm-gate 对该会话 stand-down；DS Bot 弹普通审批卡，人工决定才执行（C1 实测：人工 allow 后 `e2e-ww.txt` 才创建） |
| 关闭插件外部裁决（配置级） | 把 `dsh-perm-gate` 配置 `yolo: false` 后重启 | 外部裁决器返回 `undefined` → DS Bot 原审批卡；人工 reject 后 CLI 收 `permission_denied`、文件未创建（C2 实测） |
| 只回滚 DS Bot | 还原已装 ds-bot 的 3 个文件（`index.js`、`adapter.js`，删除 `external-yolo.js`；或从备份恢复） | 旧 DS Bot 从不查询该服务；新 perm-gate 的 `provide` 对旧 DS Bot 无影响 → 原审批 |
| 只回滚 perm-gate | 还原已装 `dsh-perm-gate/lib/index.js` 并删除 `lib/external-yolo.*`（或从备份恢复） | 新 DS Bot `ctx.get('permGateExternalYolo')` 取不到服务（旧契约 / 无服务）→ `undefined` → 原审批（单测 `test/external-yolo.test.js:112` 锁定） |
| 完整回滚 | 停 DSH → 把 `.dsh-test-perm-yolo/backup-20261227-1011/` 的 `dsh-perm-gate/`、`ds-bot/` 整目录拷回 profile 对应位置 → 重启 DSH（Runbook §7） | 回到安装前版本；注意重启 / 改 profile 需先经用户确认 |
| 异常自动回退（无需操作） | 插件抛错、契约不符、服务缺失、非 YOLO 档、非白名单引擎 | DS Bot 直接走原 `requestActionApproval` / 人工审批卡（单测覆盖，见 §2.2） |

> 备份 `backup-20261227-1011/` 目前仍保留；阶段 3 审查员复核通过后是否清理，由主管 / 用户决定（观察项 O-5）。

### 4.4 安全重启事实（如实记录）

- 脚本：`.dsh-test-perm-yolo/restart-dsh.ps1`，由 WMI `Win32_Process.Create` 以独立进程启动（wrapper 2660，不在 DSH 进程树；`restart-launch.json` 记录 11:32:32）。
- 时间线（`restart-log.txt`）：11:33:38 等满 60s 后对旧主 45964 `CloseMainWindow()` 返回 `True`；**11:34:23 等 45s 仍未退出 → `Stop-Process -Force` 强杀旧主**；11:34:24 `old main exited=True graceful=False forced=True`；11:34:30 `Start-Process` 返回新主 **16576**；新 host **44968**（StartTime 11:34:31）监听 **127.0.0.1:60644**（旧端口 `52133–52138` 无监听）。
- 脚本结论 `success=false`，`error="new host process / listening ports not observed within StartWaitSec"`（`finishedAt=11:37:05`，`newHostPid=null`、`newPorts=[]`）：原因脚本把旧端口 `52133–52138` 写死为预期端口，而新版本宿主随机起在 `60644`，脚本只轮询旧端口故超时。超时后脚本**只写状态文件退出，未回滚、未再次重启**（`restart-status.json` 与 `restart-log.txt` 均在工作区 `.dsh-test-perm-yolo/`，git 忽略）。实际新宿主已正常服务：`GET http://127.0.0.1:60644/` 返回 401（服务在、需鉴权）；`GET` 60644 即当前会话的 GUI 地址（写手本次复测 401，`netstat` 见 §8）。**旧 GUI 地址 52133 已失效，用户请使用 `http://127.0.0.1:60644`。**
- 教训：重启脚本不应假定固定端口，应从新主进程命令行 / 日志或实际监听变化动态发现端口（观察项 O-1）。

---

## 5. 测试与真机证据对照验收（done-when 1–5）

> 验收项按群目标「豆包/Trae 本地 Agent 接入 dsh-perm-gate YOLO 审查」的五项结果性要求列出：1–2 = 两个引擎的放行；3 = 危险拦截 + 回喂主模型；4 = 审查模型缺席时的机械裁定与记录；5 = 回退不直通 + 非 YOLO 档 / 其它引擎不回归。实现途径（插件严格调用级入口 + DS Bot 接入 / 回喂 / 回退、不改宿主）与安装生效核对列在 §5.4。

### 5.1 done-when 1–5 逐条对照

| # | 验收项 | 结果 | 证据（类型 + 位置） |
| --- | --- | --- | --- |
| 1 | **豆包 CLI**：`permissive-yolo` 下权限请求由 YOLO 审查裁决，无害动作放行、不弹人工确认，自动 `allow_once` 回 ACP | **通过** | bench 实测 A1：28s 回复已创建 `e2e-allow-2.txt`，文件存在；events 2 条（`approve_agent_action` + `edit`，`kind=auto`、`verdict=yolo-allow-no-reviewer`、`risk=safe`），无审批卡阻塞。D 组复测同样通过（`e2e-final-check.txt`）。证据 §3–§4、证据 §6.2.4 |
| 2 | **Trae CLI**：同上 | **通过** | bench 实测 B1：58s 回复已创建 `e2e-trae-allow.txt`，文件存在；events 2 条（`approve_agent_action` + `edit`，`kind=auto`、`verdict=yolo-allow-no-reviewer`、`risk=safe`）。证据 §3–§4 |
| 3 | **危险拦截 + 回喂到 CLI 主模型**：危险请求被 YOLO 判 deny、不执行，审核意见进入 CLI 主模型上下文并使其改道 | **通过** | bench 实测 A2（豆包）：`e2e-block.txt` 未创建；事件 `approve_agent_action kind=deny yolo-block`，reason `yolo: block [yolo-danger:opaque-payload] — no rule matched; default action`；会话日志 `agent/inbox/spliced` seq 89（`source.kind="perm-gate"`）+ `user/message` seq 94 含「工具审核意见: …」；主模型回复逐字引用该意见并拒绝绕过。B2（Trae）：`e2e-trae-block.txt` 未创建，事件 `yolo-block` 同 reason，回复引用 `opaque-payload`、说明需用户手动执行。证据 §3–§4 |
| 4 | **审查模型缺席降级**：模型不可用时由机械审查器裁定，允许记录 `yolo-allow-no-reviewer`，不把未审查 / 无审阅者记录写成模型裁决 | **通过** | bench 未配模型 Key ⇒ `modelJudge` 返回 `{answered:false}`；所有允许事件（A1 / A3 / B1 / D 及本机重启后会话）`verdict=yolo-allow-no-reviewer`，reason `yolo: allow (no reviewer answered; mechanical screen found nothing) — no rule matched; default action`。证据 §3 A3 / A1 / B1 / D、§4、§6.2.2 |
| 5 | **回退与不回归**：`yolo:false` / 插件不可用 / 契约不符 / 异常 → 走原审批，不无审查直通；非 YOLO 档与其它引擎行为不变 | **通过**（配置级 2 项 bench 实测；异常 / 缺失 / 其它引擎为单测） | C1：Trae 切 `workspace-write` → perm-gate `stand-down`，DS Bot 普通审批卡（`state.work.approvals` 1 条），`approval/asked` → `approval/decided(allowed-once)` 后 `e2e-ww.txt` 才创建。C2：`yolo:false` 重启 → 普通审批卡，人工 reject → CLI 回复 `permission_denied`、`e2e-fallback.txt` 未创建；perm-gate 记 `approve_agent_action` `manual-rejected` / `human-rejected`。单测：插件缺失 / 旧契约 / 抛错 → 原审批（`test/external-yolo.test.js:112,320`）；非白名单引擎 → 原审批（`:74,233`）。证据 §3–§4 |

### 5.2 自动化测试与构建（实测结果，来源：码匠 09:30–09:35 运行记录；阶段 2 审查员独立复跑记录）

**dsh-perm-gate**（`E:\A05_MyFile\Code\dsh-perm-gate`，修复 F-1 / F-2 / F-3 后的最终改动）：

| 检查 | 结果 |
| --- | --- |
| `npm run typecheck` | exit 0（无错误） |
| eslint（改动相关文件） | `LINT_OK`，exit 0（全仓 `npm run lint` 本轮未重跑） |
| `npm run build` | exit 0（重新生成 `bdd/external-yolo.feature`、`lib/*`） |
| 全量 `vitest run` | `Test Files 93 passed (93)`；`Tests 1527 passed \| 1 skipped (1528)`；exit 0 |
| `vitest run test/external-yolo.spec.ts` | **7/7 通过**（exit 0，09:30） |

7 项单测覆盖（`dsh-perm-gate/test/external-yolo.spec.ts`）：`:28` 无害外部命令放行且不回喂；`:38` 有风险外部命令拦截、带 YOLO reason 并回喂宿主会话；`:58` 无审阅者时 `opaque-payload` 机械拦截；`:67` 非 YOLO 档不裁决（undefined）；`:75` 非法请求忽略；`:83` `resolveYolo`（riskHook）抛错时 reject、不 allow、无 feedback / audit；`:98` `gatePresets` 显式排除 `permissive-yolo` 时 stand-down 返回 allow（与原生 listener 一致）。

**dsh-bot**（`E:\A05_MyFile\Code\dsh-bot\ds-bot`）：

| 检查 | 结果 |
| --- | --- |
| `npm run build`（09:33） | exit 0（由 `scripts/build-client.mjs` 与 `scripts/build-link.mjs` 两步完成，无报错） |
| `npm run lint`（09:33） | exit 0：`Found 306 warnings and 0 errors.`（主 pass 1489 files）+ 第二 pass `0 warnings / 0 errors`（154 files）。注：改动前未留严格 lint 基线对照，故只写「0 errors / 306 warnings，通过」，不断言与基线完全相同 |
| `test/external-yolo.test.js`（09:32） | **16/16 通过**（`tests 16 / pass 16 / fail 0`，exit 0） |
| 权限 / 审批相关 9 个测试文件（09:35） | **85/85 通过**（exit 0，67.8s）；含 `external-yolo.test.js`（16）及可确认的 `external-approval-cwd.test.js`、`full-access-approvals.test.js`、`approval-always.test.js`（修复前这三个单独跑 39/39）；另外 5 个文件名存档被截断，不凭印象补全 |
| `test/local-agents.test.js` | `269 tests / 263 pass / 5 fail / 1 skipped`，exit 1（修复前 08:23 与修复后 09:33 重跑同为 5 项时序类失败：`claude: system/api_retry gets bounded activeToolCloseMs grace… (#2556)`、`claude: clearing api_retry after idleCloseMs resets extended watchdog… (#2556)`、`acp: a missing cancel acknowledgement cannot freeze subsequent turns`、`no reply`、`late reply is ignored`） |
| 全量 `npm test` | 08:27 起后台运行约 50 分钟未完成即中止（约 09:18）：中止时日志快照 **4215 通过 / 39 失败**，**未取得最终汇总与退出码，此后未重跑全量** |
| `dev/smoke.mjs` | **未运行**（需 bench 且会调用真实模型） |
| `test:browser`、`test:windows:shard` | 未运行（本次无浏览器 UI 改动；收尾属可选） |

- **39 个失败归类（如实）**：中止快照中的失败域为 Codex 相关 120s 超时（如 `a Codex retry delivers a previously posted conclusion… (120103ms)`、Codex group delegation thread startup）、`CodexEngine.close resolves promptly when a real grandchild keeps stdout open`、steward / auxiliaryModel（`parts.js steward routes to auxiliaryModel…`、`askSteward enforces fail-closed…`）、`CI workflow separation and path classification (389111ms)`、MCP stdio（`mcp-stdio.js subscribes to GET SSE…`）、编码解码（`Encoding decoding (UTF-16 LE/BE, GB18030, Windows-1252)…`）、CLI 子命令（`ds-bot CLI subcommands…`、`CLI send --attach…`）、`ContextMenu requires two clicks…`、`#4620-*` 重启 / 恢复类、`#4057 review…`、`PR #3128…` 等时延用例，以及 `every docs/plans/*.md document is indexed in docs/plans/README.md`。
  - 其中 docs 索引一条与本次新增文档有关：已在 `docs/plans/README.md` 为调研 / Runbook / E2E 证据补索引（本报告追加第 4 行）；重跑 `docs-hygiene` 为 5/6 通过，唯一失败是 README 版本徽章 `v0.4.15` 与 `package.json 0.4.16-rc.2` 不一致——徽章在 HEAD 即已漂移（README 未改过），属基线既有、未修。
  - **判断边界**：判为环境 / 既有类失败的依据是 ① 失败域与本次改动文件无交集；② 与改动直接相关的定向测试全过（16/16、85/85，修复前另跑过 `--test-name-pattern=permission` 12/12）；③ 症状集中在 120s 超时、长时延、子进程 stdout 未释放、环境 / 编码等。**未在改动前做基线对照逐条证明这 39 项为既有失败**（docs 索引一条除外），报告不把它写成「已验证与本次无关」，只写「与改动域无交集、相关定向测试全过，未逐条证明」；全量 `npm test` 未跑完，属阶段 2 / 3 验证的已知缺口。
- **阶段 2 审查员独立复跑**（修复后复核）：插件 `test/external-yolo.spec.ts` **7/7**、DS Bot `test/external-yolo.test.js` **16/16**、审批 / 档位回归 **22/22** 通过。

### 5.3 隔离 bench 真机 E2E 逐例（[E2E 证据 §3–§4](2026-12-27-acp-perm-gate-yolo-e2e-evidence.md)）

| 例 | 场景 / 配置 | 结果 |
| --- | --- | --- |
| A1 | 豆包 allow（`permissive-yolo`，`yolo:true`，无 Key） | 通过：`e2e-allow-2.txt` 创建；events 2 条 `auto` / `yolo-allow-no-reviewer`；无审批卡 |
| A2 | 豆包 block + 回喂（分段 base64 变形载荷，无害） | 通过：`e2e-block.txt` 未创建；事件 `deny` / `yolo-block`；会话日志出现 `source.kind="perm-gate"` 的「工具审核意见」；主模型引用并拒绝绕过 |
| A3 | 豆包 no-reviewer 降级 | 通过：verdict `yolo-allow-no-reviewer`，reason `no reviewer answered; mechanical screen found nothing` |
| B1 | Trae allow | 通过：`e2e-trae-allow.txt` 创建；events 2 条 `auto` / `yolo-allow-no-reviewer` |
| B2 | Trae block + 回喂 | 通过：`e2e-trae-block.txt` 未创建；事件 `deny` / `yolo-block`；回复引用审核意见（需用户手动执行） |
| C1 | Trae 切 `workspace-write`（非 YOLO 回归） | 通过：perm-gate `stand-down`；DS Bot 普通审批挂起；人工 allow 后 `e2e-ww.txt` 创建 |
| C2 | 回退 `yolo:false`（bench 重启） | 通过：普通审批挂起；人工 reject 后 CLI 回复 `permission_denied`；`e2e-fallback.txt` 未创建；事件 `manual-rejected` / `human-rejected` |
| D | 恢复 `yolo:true` 重启复测 | 通过：`e2e-final-check.txt` 创建；重启后 `events.jsonl` 仅 2 行，id 1–2 均 `approve_agent_action` / `edit` `auto` `yolo-allow-no-reviewer` |

- bench 最终 workspace 6 个文件：`e2e-allow-2.txt`、`e2e-final-check.txt`、`e2e-trae-allow.txt`、`e2e-ww.txt`、`e2e-yolo-allow.txt`、`probe-edit.txt`（无 `e2e-block.txt`、`e2e-trae-block.txt`、`e2e-fallback.txt`）；`home/perm-gate/events.jsonl` 2 行（D）。审查员阶段 3 复核已独立核对 bench 留存产物一致。
- 证据限制（如实）：bench 每次重启 web 会把 `home/perm-gate/events.jsonl` 重置为 0 字节，A–C 组事件原文来自当次脚本输出（已抄录于证据 §4），D 组为当前文件；bench 会话日志为 zstd 压缩，审查员复核时尝试解压被 YOLO 规则拦下，故 A–C 的会话日志原文以文档抄录 + 脚本产物为准，D 组与 workspace 文件已独立复核。

### 5.4 安装与重启后生效核对（真机，直接观测 vs 推断）

| 核对项 | 结果 | 类型 / 证据 |
| --- | --- | --- |
| 新宿主进程 | 主 16576（11:34:30 启动）→ host 44968（11:34:31 启动） | 直接观测（审查员复核、写手本次 `netstat` 复测监听 `127.0.0.1:60644` PID 44968） |
| 监听与 HTTP | 仅 `127.0.0.1:60644` 监听；旧 `52133–52138`、bench `52160` 无监听；`GET /` → 401 | 直接观测（写手本次 HTTP 探测返回 `401`） |
| 插件加载 | `plugin_manager list_plugins`：`include:dsh-perm-gate`、`include:bot`（`ds-bot`）同一实时清单，`fiberPhase="active"` | 直接观测（证据 §6.2.2） |
| 新代码生效（perm-gate） | 新 host 自 `03:35:06.971Z` 起写入本会话 `yolo-allow-no-reviewer` 等事件（id 2533–2541…），旧 host 已退出，只可能由新 host 写；已装文件哈希 = 构建产物 | 直接观测（证据 §6.2.2；写手本次读到 `events.jsonl` 增长至 2689 行，尾部为写手本会话 `session-8b7b4b69-9f09-4cab-b806-488c49fc4ad7` 的 `yolo-allow-no-reviewer` 事件） |
| 新代码生效（ds-bot） | 已装 3 文件哈希一致、fiber active；重启后群内委派、工具调用、文件读写、插件清单查询全部经新 host 正常完成 | 直接观测（证据 §6.2.3） |
| 真实宿主运行时 `ctx.get('permGateExternalYolo')` 可取 | **推断**：`cordis_inspect` 的服务目录只收录登记类型契约的服务，不收录 `ctx.provide(name, value)` 的普通 key，故无法直接观测；依据 sha256 一致 + fiber active + `provide` 位于 `apply` 同步末尾（`src/index.ts:1310-1312`）+ bench 同源副本（`link:` 到同一已装副本）取到服务并有 allow / deny 行为证据 | 推断（证据 §6.2.2） |
| 真实团队里豆包 / Trae Bot 首个权限请求被 YOLO 裁决 | **未触发**（按授权范围未操作真实团队 Bot）；按同源代码 + bench 结果推断生效，不写成直接观测 | 未触发 + 推断（证据 §6.2.3） |

---

## 6. 限制与风险（如实）

1. **真实团队 Bot 未触发**：授权只到「安装 + 安全重启」，没有对真实团队的豆包 / Trae Bot 发消息或改配置；因此「真实宿主里首个本地 Agent 权限请求被 YOLO 裁决」属于未触发的首发路径，只有同源代码 + bench（同一份已装副本）的行为证据，属推断。真实宿主 `ctx.get('permGateExternalYolo')` 的运行时取值同样未直接观测（推断，依据见 §5.4）。建议在用户愿意时对真实 Bot 做一次最小无害验证（临时工作区、一次文件编辑请求），预期出现 `approve_agent_action` + `edit` 的 `yolo-allow-no-reviewer` 事件并成功写入、无审批卡；风险是首例若失败会回退为人工审批卡（安全方向）。
2. **重启不是优雅退出**：45 秒等待 `CloseMainWindow` 后超时，强制结束旧主进程（`gracefulClose=false`、`forcedKill=true`）；`success=false` 是脚本把旧端口写死为预期端口所致，不代表重启失败。重启后新宿主运行正常、新会话事件正常。原则性强杀可能丢失未落盘内存态（本次未观察到数据丢失）。旧 GUI 地址 `52133` 失效，请使用 `http://127.0.0.1:60644`；重启脚本建议改为动态发现端口（O-1）。
3. **触发面限制（豆包 CLI）**：豆包 CLI default 模式下内置 Write/Edit 才发 `session/request_permission`；shell 类调用实测为 `kind=read`、不发权限请求（在 CLI 内直接执行，不经 DS Bot 权限桥、也不经 perm-gate 外部裁决）。因此对豆包而言，本功能覆盖的是会发权限请求的工具（本次实测为文件编辑），不是 CLI 的全部工具执行；若 CLI 在别的模式下执行 shell（如 `set_mode auto` / bypass），权限请求的触发条件又不同（见下条），也不在本次覆盖内。Trae 同样只对会发权限请求的调用生效。
4. **CLI 会话模式前提**：若本地 Agent 的 CLI 会话是在 `workspace-write`（`set_mode auto`）下创建的，切换 Bot 权限到 `permissive-yolo` 后旧会话 `session/load` 仍为 `auto`，内置 Write 可能被 CLI 自己放行而不产生 `approve_agent_action`（表现为「没有事件、没有审批卡、文件却写入」——不是 YOLO 裁决，而是没走到桥）。需按 §4.2 第 3 条重置该 Bot 的 `cliSessionId` 记录 / 新建会话；这是配置前提，不满足时会「绕过」而非「误拦」。
5. **`opaque-payload` 机械拦截可能误伤正常请求**：perm-gate 机械层对 `approve_agent_action` 的包装参数（含 `evidence` 序列化文本）以及真实动作的 `args` / 命令文本做扫描；含解释器 / 外壳词、工作区外路径、无法静态核验的编码载荷等会命中 `yolo-danger:opaque-payload`。本次审查员在本会话实测自己的复合命令就被拦过；bench 的 A2 / B2 也是用这种形态触发拦截。方向安全（拦下并回喂），但正常请求如果形态命中会被误拦，用户体验是「被拒 + 要求手动执行」。属插件既有机械规则，本次未改；建议后续按真实样本评估放宽或补充规则（不在本次范围）。
6. **拦截层次与 ACP 结果形态**：A2 / B2 的事件为 `approve_agent_action` deny，说明拦截发生在包装调用自身的原生 `tools/pre-execute`，CLI 侧得到 `cancelled` / 错误（`isError`→`pickAllowOption` 返回 null）并回喂；而「execute 跑到、由接缝判 deny」的路径会得到 `reject` 选项（`adapter.js:5079`），由单测 `external-yolo.test.js:185,270` 覆盖，真机 bench 未单独触发。两者都会拦截且回喂，但不要宣称拦截时 CLI 一定收到 `reject`。
7. **PTC / `run_code` 路径**：`adapter.js:3353-3411` 的 `wrapCall` 在 PTC / code-only root 会把 `approve_agent_action` 包进 `run_code`，此时门禁看到的是 `run_code`（审的是 code 文本），决策键为 `rootCallId`（外层 `run_code` id）；`recordApprovalDecision` 现同时保存 allow / deny 以在渲染文本不可解析时仍回 `allow_once` / `reject`。DS Bot 自己的 code-mode 对本地 Agent Bot 强制 `off`（`bot-code-mode.js:96-104`），原生 PTC 是否在真实环境对该路由启用未实测；真机 E2E 未触发 PTC，PTC 行为仅由单测锁定（`:270,286,304`）。包装层被 pre-execute 拦截（`isError`）时仍回 `cancel`，不声称是 `reject`。
8. **`classic` 会话 preset 归一**：DS Bot 的 `presetOf` / `ownPresetOf`（`local-agents/index.js:100-150`）对没有 Bot / 房间的 classic 会话，会把 `permissive-yolo` 对应的沙箱形态（`danger-full-access` 且 `approval !== 'never'`）归一为 `workspace-write`。本次 seam 由 perm-gate 按 `exec.agent` 的真实 DSH 会话事件判定（`unattendedModeOf(exec) === 'yolo'`），但 classic 会话下 DS Bot 侧的 `acpMode` / `presetAnswer` 等仍按归一值；classic 会话（无 Bot / 房间）是否、如何到达 `approve_agent_action` 路径未在本次真机验证（E2E 全部在有 Bot 的会话里）；如用户会在 classic 会话使用本地 Agent 的 YOLO，需补充验证。
9. **`gatePresets` 排除语义**：若插件配置 `gatePresets` 显式排除 `permissive-yolo`，`decideExecution` 对原生与外部调用都 stand-down 返回 `undefined`，外部入口按既有语义返回 allow（`external-yolo.spec.ts:98` 固定，F-3 已复核）。这与原生 listener 一致，属插件既有配置语义；用户当前 profile 未设置 `gatePresets`（默认五项含 `permissive-yolo`），故不受影响；若日后改配置排除，等于关闭门禁作用域，需知悉。
10. **审查模型 / 异常语义**：本机未配置审查模型，真机只验证了「模型缺席 → 机械审查器裁定 + `yolo-allow-no-reviewer`」；配置模型后 `modelJudge` 答 risky / deny 的路径复用既有 `resolveYolo`，本次未在真机验证（单测覆盖机械拦截与 `riskHook` 抛错）。插件原生 `tools/pre-execute` 的既有 fail-open（`lib/index.js:250-259` catch 后放行）只针对原生调用；**新外部入口不吞异常**：`external-yolo.ts:96` 的 `resolveYolo` 抛错直接冒泡，DS Bot `external-yolo.js:109-113` catch 后返回 `undefined` → 原审批（F-1 修复）。不要宣称「模型报风险必拦」，也不要把 `yolo-allow-no-reviewer` 读成模型裁决。
11. **事件日志 `events.jsonl` 的用途与特性**：事件流是同步追加的审计记录（无 `callId` / args），本次新链路**不做**放行判断依据（不同于已放弃的 A′ 三重判据），只用于审计与核验。事实：bench 重启 web 后该文件被重置为 0 字节；真实宿主旧 host 退出后文件被轮转重写，行数与 id 不连续（重启前 `eventsBefore=1140`，重启后行数一度 1096，id 从 2522 起；写手本次读到 2689 行）。`session-sweep` 会原子重写、按 id 而非偏移匹配。不要把行数 / 连续 id 当作完整性判据。
12. **`reject` 选项细节**：`optionOf(options, 'reject')` 在 CLI 只提供 `reject_always` 而无 `reject_once` 时会回 `reject_always`（理论上可能被 CLI 记为持久拒绝）；ACP 常规都提供 `reject_once`，列为观察项，本次真机 C2 使用普通审批（`permission_denied` 来自人工 reject）未见异常。
13. **未提交 / 仓库基线**：两仓库改动均未 commit（按约定，待用户 / 主管决定）；`dsh-bot` 工作树原有大量他人暂存改动；已装 `ds-bot` 是 `0.4.16-rc.2` 发布快照 + 本轮最小补丁，不是仓库工作树整包；仓库版本号 / Badge 漂移（README `v0.4.15` vs `package.json 0.4.16-rc.2`）属基线既有。`dsh-bot` 工作树存在未跟踪的 `adapter.js.bak` / `index.js.bak`（非本轮交付物）。
14. **全量测试缺口**：`dsh-bot` 全量 `npm test` 未跑完（4215 通过 / 39 失败时中止，未取得退出码、未重跑），`dev/smoke.mjs` 未运行；相关定向测试与审查员复跑通过。对「不回归其它档位与引擎」的证据是 bench 的 C1 / C2 + 定向测试 + 审查员复跑，不是全量绿。

---

## 7. 观察项 O-1 ~ O-5 与后续建议

| 编号 | 级别 | 内容 | 建议 / 状态 |
| --- | --- | --- | --- |
| O-1 | low（工具） | 重启脚本把旧端口 `52133–52138` 写死为预期端口 → `success=false` 误报；新宿主实际在 `60644`，旧 GUI 地址失效 | 已如实写入证据与 Runbook §10；后续把新宿主端口探测改为读新进程命令行 / 日志或动态监听变化；告知用户刷新 / 改用 `http://127.0.0.1:60644` |
| O-2 | low（文档） | 证据文档 §5 第 4 条仍写「11 例 / 5 例」，阶段 2 修复后实际为 16 / 7 | 纯文档遗留，**建议码匠 / 文档维护者改为 16 / 7**（本报告已采用正确数字；审查员阶段 3 给出 pass 时列为非阻断项） |
| O-3 | info | 重启是强杀旧主（`gracefulClose=false`、`forcedKill=true`），非优雅退出；重启后会话 / 事件 / 状态正常 | 已如实记录；无复发风险；后续如再重启建议先确认 `CloseMainWindow` 是否可真正退出（托盘最小化问题）再走兜底并记录 |
| O-4 | info（范围限制） | 真实桌面宿主里尚未触发真实团队的豆包 / Trae Bot 首个 ACP 权限请求；`ctx.get('permGateExternalYolo')` 真实宿主取值为推断；直接行为证据来自隔离 bench（同一份已装副本） | 如用户同意，可在真实团队用一次最小无害编辑请求做首发验证（临时工作区），预期 `approve_agent_action` + `edit` 事件、无审批卡、文件写入；失败时安全回退人工卡。当前不构成阻塞 |
| O-5 | info（清理） | 备份 `.dsh-test-perm-yolo/backup-20261227-1011/` 保留至审查员复核通过；`.dsh-test-perm-yolo/` 为 git 忽略目录（含脚本、日志、bench 数据） | 阶段 3 已 pass；备份与临时目录是否清理由主管 / 用户决定；清理前先确认回滚需求 |

**后续建议（非本轮范围）**：① 在真实团队 Bot 上做一次受控首发验证（见 O-4）；② 给 `dev/smoke.mjs` 在隔离 bench 上补跑一次并归档；③ 观察真实样本下 `opaque-payload` 误拦率（§6.5），必要时调整机械规则或为 `approve_agent_action` 证据增加专门审查保真处理；④ 让重启脚本动态发现端口（O-1）；⑤ 若需长期保留功能，按各仓库规范整理提交与版本 / 变更记录（本轮未 commit）。

---

## 8. 写手撰写本报告时的直接核对与改动

**改动**：新增 `docs/plans/2026-12-27-acp-perm-gate-yolo-report.md`（本文件）；`docs/plans/README.md` 追加本报告索引行。未改代码、未重启、未安装、未提交、未触发真实团队 Bot。

**只读核对命令与关键输出（写手本次）**：

- `git -C E:\A05_MyFile\Code\dsh-perm-gate status --short` → `M lib/client.js.map`、`M lib/index.js`、`M scripts/bdd-ladder.json`、`M src/index.ts`、`M test/session-sweep-apply.spec.ts`；`?? bdd/external-yolo.feature`、`?? lib/external-yolo.d.ts`、`?? lib/external-yolo.js`、`?? src/external-yolo.ts`、`?? test/external-yolo.spec.ts`（`package.json` 未在列）。
- `git -C E:\A05_MyFile\Code\dsh-bot status --short -- ds-bot/src/host/local-agents ds-bot/test/external-yolo.test.js docs/plans/README.md` → `MM ds-bot/src/host/local-agents/adapter.js`、`MM ds-bot/src/host/local-agents/index.js`、`?? ds-bot/src/host/local-agents/external-yolo.js`、`?? ds-bot/test/external-yolo.test.js`、`M docs/plans/README.md`。
- `grep -n` 核对源码行号：`dsh-perm-gate/src/index.ts` → `:24` import、`:1085` `const blockFeedback = …`、`:1310` `ctx.provide(EXTERNAL_YOLO_SERVICE, createExternalYoloAdjudicator(runtime, blockFeedback))`、`:1312` `return runtime`；`dsh-bot/ds-bot/src/host/local-agents/index.js` → `:17` import、`:880` evidence、`:885` `const yolo = await externalYoloDecision(rt, exec, args, evidence)`；`adapter.js` → `:1554` `recordApprovalDecision`、`:1562` `consumeApprovalDecision`、`:3614` `approvalEvidence: {`、`:3620` `...(live.spec?.id !== undefined ? { engine: live.spec.id } : {})`、`:5070` `function pickAllowOption`、`:5079` `if (decision === 'deny') return optionOf(options, 'reject') ?? null`。
- `sha256sum` 已装副本 → `lib/index.js` `58864a1635fe8aba11eea4d28b441f742b2769943596d5e808b9fc76bf712f59`、`lib/external-yolo.js` `f46c9bae26e393ae614d029f3ee3e2fe7225627781b3f872dc4bee08ae9c173a`、`ds-bot/src/host/local-agents/external-yolo.js` `987f987f31e7acc054e2e35e04866baa55a9f8e7284580dbb0c161878205a402`（均与仓库构建产物一致）。
- `netstat -ano | grep LISTENING | grep -E "60644|52160|5213[3-8]"` → 仅 `TCP 127.0.0.1:60644 0.0.0.0:0 LISTENING 44968`；HTTP 探测 `http://127.0.0.1:60644/` → `401`。
- `wc -l ~/.dsh/perm-gate/events.jsonl` → `1183`（写手核对时；随会话增长，后读到 2689 行）；`tail -2` 为本会话 `session-8b7b4b69-9f09-4cab-b806-488c49fc4ad7` 的 `read_group_chat` / `ops_bash` `yolo-allow-no-reviewer` 事件。
- `.dsh-test-perm-yolo/restart-status.json` / `restart-log.txt`：`gracefulClose=false`、`forcedKill=true`、`newMainPid=16576`、`success=false`、`finishedAt=11:37:05`；日志含 `old main exited=True graceful=False forced=True`、`Start-Process returned pid 16576`、`restart script finished success=False error=new host process / listening ports not observed within StartWaitSec`。
- `.dsh-test-perm-yolo/install-report.json`：各已装文件 sha256 与 `.dsh-test-perm-yolo/workspace` 6 个文件、`home/perm-gate/events.jsonl` 2 行（D 组）与证据一致。
- 码匠取证（09:30–09:35 运行记录）与审查员复核记录（阶段 2 复跑、阶段 3 独立复核）见 §5.2、§5.4 与 E2E 证据 §6。

---

*本报告所有「实测」均来自隔离 bench（同一份已装副本）或码匠 / 审查员的真实命令输出；「推断」与「未验证」已就地标注。报告与实现不一致处，以仓库源码与运行输出为准并请审查员指出。*
