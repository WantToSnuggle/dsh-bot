# dsh-perm-gate `permissive-yolo` 接入 DS Bot 本地 Agent（豆包 CLI / Trae CLI）权限桥调研（v2）

- 类型：阶段 1 调研（Timeline `research-seam`），**只调研、不改实现代码**
- 作者：研究员；日期：2026-12-27（v2 修订同日，回应审查员终评 needs-revision 的 R-01–R-05）
- 被调研物：`dsh-perm-gate@5.10.85`（已安装于 `~/.dsh/profiles/desktop/node_modules/dsh-perm-gate`）与 `E:\A05_MyFile\Code\dsh-bot` 工作副本（DS Bot `0.4.16-rc.2`，`ds-bot/` 子目录）
- 约束（来自群目标）：只改 dsh-bot 仓库的 DS Bot 侧；不修改宿主 DSH、已安装的 dsh-perm-gate 包或 profile 配置；若必须改，停下上报。范围仅 `permissive-yolo` 一档 × 豆包 CLI（`doubao`）/ Trae CLI（`traecli`、`trae-cli`）两个 ACP 引擎，不回归其他档位与引擎。

---

## 修订记录（v2）

| Finding | 本版改了什么 |
| --- | --- |
| **R-01 [blocker]** 方案 A 仅凭静态配置不能证明本次调用刚被 YOLO 预执行裁决放行 | ① 删除原「fail-closed 风险：低」「真正 fail-open 只在 perm-gate 语义内」等表述；② 方案 A 改写为 **A′**：新增三层判据（同源会话 preset + settings 生效值 + **perm-gate 事件流中本会话、本次调用之后新增的 `yolo-allow*` 事件**），任一不满足即回退现有手动审批（§5.1），并明确它只是**强佐证、不是调用级绑定**，残余风险列明；③ 新增 §2.6（事件流字段/路径/写入时机/sweep/HTTP 路由）与 §2.7（是否有别的正面信号——没有）；④ 新增 §6「给用户的决策选项」：仅 DS Bot 侧（A′，接受残余风险）vs 放宽改插件（C）vs 停止，并把「严格调用级证明只能走 C / 或接受残余风险」列为必须用户拍板的点；⑤ 摘要同步。 |
| **R-02 [high]** 未覆盖 PTC 包装路径与决策键对齐 | 新增 §5.2：`adapter.js:3353-3411` 的 `wrapCall`/`run_code` 包装条件与 code 形态；PTC 下门禁裁决对象是 `run_code`（事件 `tool='run_code'`），非 PTC 是 `approve_agent_action`；A′ 需按「实际发出的包装工具名」匹配事件；`recordApprovalDecision` 用 `exec.agent?.session?.id, exec.rootCallId ?? exec.callId`（`local-agents/index.js:865-866, 888-889`）与 `consumeApprovalDecision(live.sessionId, event.id)`（`adapter.js:3617-3618`）在 PTC 下靠 `rootCallId=外成 run_code 的 callId=event.id` 对齐（`adapter.js:98-105` 注释），列为阶段 2 单测/真机锁定项；并补充：DS Bot 自己的 code-mode 对本地 Agent Bot 强制 off（`bot-code-mode.js:96-104`），但 DSH 原生 PTC/code-only 根是否启用未实测（§7）。 |
| **R-03 [medium]** 摘要把推断写成事实；回喂论证偏弱 | ① §0 第 1 条与 §1 流程图首次出现「经 `tools/pre-execute`」处均标注「按 DSH 工具执行契约推断，未直接抓包」；② §3 补 DS Bot 侧回喂证据：`adapter.js:62-63`（只滤 `skill-catalog`/`runtime-context`，`perm-gate` 消息保留）、`adapter.js:2392-2418`（`remaining` 组成；`acpHumanSteer` 仅 `source.kind==='user'`，`:2402-2405`）、`:2493-2503`（`renderReplay`/`renderDelta` 使用 `keepCliMessage` 过滤后的消息）、`:2576-2583`（`hasUserSteer` 仅认 user；`sendInput(live, promptBlocks, …)`）、`:2543-2547`（`settledText` 通道）；③ §7 给出可判定的真机判据与失败时的补通道候选（§7.3）。 |
| **R-04 [medium]** 遗漏插件侧 fail-open 与模型未答语义 | §2.3 新增：`makePreExecuteListener` 的 `catch { resolved = undefined } // fail-open: could not grade → allow`（`lib/index.js:250-259`，`:235-236` 注释）；`modelJudge` 的 `unresolved→answered:false`、`neutral` 不算 risky、`classifyRisk` 抛错会冒泡到上层 catch 放行（`lib/runtime.js:1732-1769`）；列入 §7 残余风险与 §8 阶段 2 用例（模型超时/抛错）；删去「fail-closed」「模型报风险必拦」的绝对化说法。 |
| **R-05 [low]** 行号/事实误差 | 已按复核修正：`export const name` 在 `lib/index.js:36`；`mechanicalJudge` 在 `lib/runtime.js:1837-1848`（原 1850-1864 实为 `resolveSafetyNet` 的注释/定义起于 :1862）；`blockFeedback` 起于 `lib/index.js:1011`；`modelJudge` 到 `:1769`；`decideExecution` 起于 `:1237`。附录行号索引已同步复核。其他抽查项（`ctxFor :451-470`、`approvals.js:498-506`、`:658`、`:764-765`、`permissions.js:437-470`、`pickAllowOption :5061`、`presetAnswer :5078`、`reviewFor` 四处引用）经复核属实。 |

---

## 0. 结论摘要（v2）

1. **为什么现在仍弹人工审批**：ACP 的权限询问被 DS Bot adapter 包装成一次普通的 DSH 工具调用 `approve_agent_action`（`ds-bot/src/host/local-agents/adapter.js:3569-3628`；PTC 下被再包成 `run_code`，见 §5.2）。**按 DSH 工具执行契约推断（未直接抓包，见 §7 未确认项 2）**，它先经过 dsh-perm-gate 的 `tools/pre-execute` YOLO 裁决（`lib/index.js:1029-1039`、`lib/runtime.js:1658-1731`、`lib/runtime.js:1837-1848`）：**放行**后工具体才执行（`ds-bot/src/host/local-agents/index.js:850-891`）；而工具体内部的 `requestActionApproval` 因为 `permissive-yolo` 不是 `danger-full-access` 而不是全权限会话（`ds-bot/src/host/permissions.js:437-470`、`ds-bot/src/host/approvals.js:498-506`）→ 调 DSH `approval.request` → DS Bot 自己的 `approval/request` handler 接管（`ds-bot/src/host/approvals.js:681-691`），其 `reviewMode` 仅在权限 == `review` 时为真（`ds-bot/src/host/approvals.js:658`、`:761-766`）→ **必然人工卡**。这张人工卡是 **DS Bot 自己审批层**产生的，不是 dsh-perm-gate 的 YOLO 流程。
2. **可复用性**：dsh-perm-gate **没有**从其他插件可直接调用的"YOLO 裁决入口"：`apply()` 的返回 runtime 只交回 Cordis loader，未 `provide`/注册服务（`lib/index.js:514`、`:1210`；`lib/index.d.ts` 无服务导出）；对外导出只有纯函数级 `./engine`（P0–P2+P4，需自备 `ToolCallContext` 与 `ruleset`，P3 由调用方处理）、`./classifier`、`./shell` 等；`inspect` / `buildAskContext` / `mechanicalJudge` / `resolveYolo` 均未导出；`POST /api/dsh-perm-gate/dry-run` 只是 policy 视图，**不含 session 层与 YOLO 裁决**（`lib/events.js:889-935`、`lib/dry-run.d.ts`）。运行时状态有两个可读面：DSH `settings` 的 `dsh-perm-gate` 命名空间（`lib/index.js:315`、`:338`、`:574-583`；DS Bot 已有 `ctx.get('settings').describe({redactSecrets:true})` 先例，`context-runtime.js:236-247`），以及**插件自己同步追加的事件流** `~/.dsh/perm-gate/events.jsonl`（`lib/events.js:247-290`；YOLO 放行先 `recordEvent('auto',…)` 再返回 undefined，`lib/runtime.js:1697-1700`；另有 `GET /api/dsh-perm-gate/events?sessionId=&since=`，`lib/events.js:442-474`）。该事件有 `id/ts/sessionId/tool/kind/verdict`，**没有 callId/args**。
3. **接缝与 v2 推荐**：接缝仍是现有 `tools/pre-execute` 钩子 + `approve_agent_action` 包装调用，不需要新接缝。但「只改 DS Bot 侧」**无法正面证明「这次调用刚被 YOLO 预执行裁决放行」**（§2.7 逐项核查：exec 无标记、后续 listener 不可分辨、tools/result 太晚、answerEscalation 无关）。唯一可得的正面信号是 perm-gate **事件流**里同一会话、同一包装工具名、`kind='auto'`、`verdict∈yolo-allow*`、且 id 晚于本次发出前基线的**新事件**；它只能算强佐证（无 callId 绑定、存在并发/残留窗口）。因此 v2 推荐 **A′「单门收敛 + 三重判据（同源会话 preset + settings 生效值 + 事件流新记录）」**，仅当用户**明确接受该残余风险**时推进；若用户不接受，则严格实现需**方案 C（改插件，越界，须用户批准）**或**停止**（§6 给用户的决策选项）。无论哪条路，A′ 的默认退化都是现有手动审批卡，不会因静态配置自动放行。
4. **其他必须如实上报的缺口**：
   - **审查保真度**：perm-gate 的 `inspect` 对 `approve_agent_action` 的 `cmd` 来自 `JSON.stringify(args)`（`lib/ask-context.js:197-272`），args 目前为 `{action, detail?, evidence?}`，`evidence` 是 ACP 工具调用对象的 JSON（`ds-bot/src/host/local-agents/acp.js:1129-1131`）。按工具名/命令形态写的规则未必命中；机械层对整段 args JSON 判不可逆/不可沉淀/opaque（含 runner 词或工作区外路径时容易直接 `opaque-payload`，这正是本会话被拦的形态）。加入 `command` 参数可把真实命令喂给 `ctxFor` 的 `commandText`（`lib/runtime.js:451-470`），但 `toolName` 仍是包装工具名，规则层是否按命令内容命中需阶段 2 实测；PTC 下被审对象是 `run_code` 的 code 串，风险形态不同（§5.2）。
   - **插件自身 fail-open**：`lib/index.js:250-259` 的 `catch` 把 `resolveYolo` 抛错吞成 `undefined` → `allowAndRun()`（注释 `fail-open: could not grade → allow`）；`modelJudge`（`lib/runtime.js:1732-1769`）对 `unresolved` 返回 `answered:false`，`neutral` 不算 risky，`classifyRisk` 抛错会冒泡进上层 catch 放行。⇒ 即使走 A′ 放行，也只是「插件裁定放行或异常放行」，DS Bot 无法区分；不得宣称「模型报风险必拦」。
   - **审核意见回喂主模型**：DS Bot 侧有合理通路（§3 回喂链路：`source.kind='perm-gate'` 的消息不被过滤、不进 `acpHumanSteer`，会被渲染进 `promptBlocks` 经 `sendInput` 送 CLI；失败时可走 `settledText` 通道），但「CLI 在权限请求被拒/挂起期间是否接受该 steer 并进入主模型上下文」仍须真机判据（§7.3）。
   - **PTC**：若 DS Bot 运行在 DSH 原生 PTC/code-only 根（`options.tools` 只暴露 `run_code`），门禁看到的是 `run_code` 而不是 `approve_agent_action`；DS Bot 自己的 code-mode 已对本地 Agent Bot 强制 off（`bot-code-mode.js:96-104`），但 DSH 原生 PTC 是否在目标环境启用未实测（§5.2、§7）。

---

## 1. 现状链路（v2 标注）

```
CLI (豆包 / Trae, ACP 模式)
   │ session/request_permission
   ▼
acp.js onRequest           → event {type:'permission', reply(cb), action, detail, evidence, options, changes}
   ▼
adapter.js case 'permission'
   │ preset = presetFor(sessionId)   （permissive-yolo 原样透传）
   │ presetAnswer('permissive-yolo') → undefined（只有 danger-full-access / read-only 有自动答复）
   │ 无 allow_once → reject/cancel；否则：
   │ 【v2】记录本次调用的「事件流基线」（sessionId + 调用标识 + 最后事件 id；读不到→标记不可用）
   │ pending.set(id, …)；yield 一个 tool call：approve_agent_action { action, detail?, evidence? }
   │   （PTC/code-only 根下被 wrapCall 包进 run_code，tool 名变 'run_code'，id 仍为该 id）
   ▼
DSH agent loop 执行该工具调用
   ▼
DSH tools/pre-execute（waterfall）  ← 按 DSH 工具执行契约推断，未直接抓包
   ├─ dsh-perm-gate listener（preset ∈ gatePresets；permissive-yolo 默认在列）
   │    机械审查（inspect → mechanicalJudge）→ 有硬风险：deny（yolo-block）
   │    否则 modelJudge：classifierUsable()? 调模型 : {answered:false}
   │    无 danger → 返回 undefined（放行）并 recordEvent('auto', verdict∈yolo-allow*) 写 events.jsonl
   │    异常 → index.js:255-259 catch → 放行（fail-open，无/有事件取决于异常时点）
   │    deny → 工具不执行，DSH 返回拒绝/失败结果 + blockFeedback 注入 "工具审核意见"
   ▼（放行）
approve_agent_action.execute()
   ├─ rt.isFullAccessSession? → false（permission = permissive-yolo ≠ danger-full-access）
   ├─【v2·A′】若三重判据全过（同源 preset + settings + 事件流新 yolo-allow* 事件）
   │     → recordApprovalDecision(session, rootCallId ?? callId, 'allow') → return {"decision":"allow"}
   │     （不走下一步 approval.request；仍记录消费的 event id 防复用）
   ├─ 否则（现状）approval = ctx.get('approval')；rt.requestActionApproval(...) → approval.request
   │       → DS Bot approvals.js handler（prepend:true）→ handleRequest
   │            reviewMode = enabled(owner) = permission==='review' → false
   │            automatic = false → 人工 pending 卡片
   ▼
工具结果（{"decision":"allow"|"deny"} 或 isError）
   ▼
adapter: DSH tool 消息 → live.pending.resolve → pickAllowOption(options, result, decision)
   ├─ allow → options 里 kind==='allow_once' 的 optionId
   └─ 否则 null → ACP { outcome: { outcome: 'cancelled' } }
   ▼
CLI 继续（或收到 cancelled）；同时 adapter 的 remaining/settled 通道把 perm-gate 的注入消息/settled 文本送 CLI（§3）
```

---

## 2. 证据：dsh-perm-gate 5.10.85

（路径均相对 `~/.dsh/profiles/desktop/node_modules/dsh-perm-gate/`）

### 2.1 挂载与运行时封闭
| 事实 | 证据 |
| --- | --- |
| 插件名 `dsh-perm-gate`（`export const name` 在 `:36`），配置命名空间同为 `dsh-perm-gate`，经 settings `installSection` 注册 | `lib/index.js:36`、`:315`（`ENTRY_ID`）、`:338-346`（`ctx.inject(['settings'])` 后用 settings 值作为 live source） |
| `apply(ctx, config)` 构造 `PermGateRuntime` 并最终 `return runtime`，无 `ctx.provide` / `ctx.set` / 服务注册 | `lib/index.js:298`（apply）、`:514`（new PermGateRuntime）、`:1210`（return runtime）；全包 grep `provide(` 无命中 |
| 挂载的 DSH 接缝：`tools/pre-execute`（主裁决）、`tools/result`（结算）、`approval/request`（仅回答自己放行的 sandbox escalation） | `lib/index.js:1022-1039`（listener 创建与 `host.on('tools/pre-execute'…`、`tools/result`）、`:1056`（`approval/request` 用 `makeApprovalAnswerer(runtime)` 且 `{prepend:true}`） |
| `makeApprovalAnswerer` 只处理 `runtime.answerEscalation(req)`；其余请求 `next()` | `lib/index.js:174-198` |
| 配置项 live 读取：`readYolo: () => current().yolo ?? false`、`readPermissive`、`readYoloWorkspaceExempt`、`readClassifyConfig` | `lib/index.js:567-583`、`:607-628` |
| 无对外的"一轮裁决"导出；`lib/index.d.ts` 只导出 `apply`、`Config`、`makePreExecuteListener`、`makeApprovalAnswerer`、`buildBlockNoteSender`、`buildSessionSender`、常量与注入名 | `lib/index.d.ts` |

### 2.2 预设与档位
- `cordis.patch.yml` 声明 `permissive-yolo`：`sandbox: danger-full-access`、`approval: ask`、名称「自动审查·YOLO」。
- 默认 gate 作用域 `DEFAULT_GATE_PRESETS` 包含 `permissive`、`permissive-full`、`permissive-mech`、`permissive-snet`、`permissive-yolo`；`'*'` 为全局。`lib/preset.js:10-47`、`:60`；`resolveGatePresets` 对未设/空数组回退默认五项（`:63-66`）。
- 档位模式映射：`MODE_PRESETS = {'safety-net-ask':'permissive-snet','safety-net-passthrough':'permissive-mech', yolo:'permissive-yolo'}`；`resolveTierMode(preset, switches)` 仅开关为 true 才返回 mode；`isHumanFree(mode)` 对 `safety-net-passthrough` 和 `yolo` 为 true（`lib/unattended.js`）。
- `gateActive(preset)` 只看 `presetInScope(preset, this.gatePresets)`（`lib/runtime.js:862-864`），**不看 `yolo` 开关**；`yolo` 开关只影响 `unattendedModeOf` 是否进入 YOLO（`lib/runtime.js:1779-1785`、`isYolo()` `:727-729`）。因此"preset 是 permissive-yolo"≠"YOLO 正在生效"：必须同时确认开关与作用域。
- 会话当前 preset 由 session 事件日志最后一条 `permission/preset` 折出（`lib/preset.js:11-24`；`lib/runtime.js:837-851` 的 `presetOf(exec)` 用 `sessionEventsOf(exec)`（`:82-103`，依次探 `session.events`、`session.snapshotEvents()`、`session.ownEvents()`，取各探针的 `exec.agent?.session`））。

### 2.3 YOLO 裁决细节
| 步骤 | 证据 |
| --- | --- |
| 预执行入口 `decideExecution(exec)`（定义 `:1237`）：先 `gateActive(preset)`；不在作用域 → stand-down 返回 undefined，并记一次 stand-down 事件 | `lib/runtime.js:1237-1248`、`:862-875` |
| `resolveYolo(exec, decision)`（`:1658`）：`askCtx=unattendedContextFor(...)`；`exempt=yoloExemptsLocation(askCtx)`；`judged = exempt?null:mechanicalJudge(askCtx)`；`judged===null` 时 `modelJudge(askCtx, decision.reason)`；`danger = judged!==null || riskCategory!==undefined` | `lib/runtime.js:1658-1731` |
| 无 danger 时（允许）：`verdict = exempt ? (reviewerAnswered?'yolo-allow-opaque-location-exempt':'yolo-allow-opaque-location-exempt-no-reviewer') : (reviewerAnswered?'yolo-allow':'yolo-allow-no-reviewer')` | `lib/runtime.js:1694-1696` |
| 允许写入顺序：`:1697` `audit.append(makeEntry({callId,tool:exec.name,outcome:'allow',source:'classifier',reason,at:Date.now()}))` → `:1698` `recordEvent(exec,'auto',reason,{verdict,risk:'safe'})` → `:1699` `untrackAsk(exec)` → `:1700` `return undefined` | `lib/runtime.js:1697-1700`；`recordEvent` 定义 `:1023-1044`（`this.events?.append({sessionId: sessionIdOf(exec), tool: exec.name, kind, risk: extra.risk, reason, verdict: extra.verdict, …})`）；`sessionIdOf` `:107-111`（`exec.sessionId` 优先，退回 `exec.agent?.sessionId ?? exec.agent?.session?.id`） |
| 有 danger 时：`:1713` audit deny → `:1714` `recordEvent(exec,'deny',reason,{verdict:'yolo-block',…})` → `:1716` 返回 `{kind:'deny', reason, …}`；工具不执行，listener 用 `blockFeedback` 注入 `工具审核意见: "…"` | `lib/runtime.js:1702-1716`；`lib/index.js:1011-1021`、`:1022-1035` |
| `modelJudge`（`:1732-1769`）：`!classifierUsable()` → `{answered:false,risky:false}`；末行 `return {answered: risk.kind !== 'unresolved', risky:false}`（`neutral` 算 answered:true 但不算 risky；`risky` 仅在 `kind==='risky' && category!=='neutral'` 时返回）；`classifyRisk` 若抛错不在本函数内捕获 | `lib/runtime.js:1732-1769` |
| `classifierUsable()`：riskHook 有 || (source==='host' && hostLlm) || (custom 源且 readClassifyConfig 的 endpoint/model 非空) | `lib/runtime.js:821-830` |
| `mechanicalJudge`（`:1837-1848`）：`!targetResolvable`→opaque-payload；`unlearnable`→data-destruction；`reversibility==='I'`→irreversible-op；否则 null | `lib/runtime.js:1837-1848` |
| **插件侧 fail-open**：`makePreExecuteListener` 中 human-free 分支 `try { resolved = mode==='safety-net-passthrough' ? resolveSafetyNet : await resolveYolo } catch { resolved = undefined // fail-open: could not grade → allow } if (resolved === undefined) return allowAndRun()`；注释 `:235-236` 明说 "a grader throw fails open to allow" | `lib/index.js:242-261`（catch `:255-259`） |
| `inspect(source)`：`text=(source.commandText??'').trim(); cmd = \`${text} ${JSON.stringify(source.args??{})}\``；`runner` 正则匹配若干解释器/壳名；`execExternal = runner && !covered && (outsideWorkspace(...) || unseenScript(...))`；`opaque = OPAQUE || execExternal || unreadableBody`；不可解→`resolvable:false` | `lib/ask-context.js:197-272`（`cmd` 组成 `:203-204`，`runner` `:236` 附近） |
| `ctxFor(exec)`：`commandText = exec.commandText ?? (typeof exec.arguments.command === 'string' ? exec.arguments.command : undefined)` | `lib/runtime.js:451-470` |
| `yoloExemptsLocation`：仅 `opaqueKind==='location'` 且非 delete/remote-write、`!irreversible`、`!unlearnable`、`workspaceBound` 且 `pathsRealInsideWorkspace` | `lib/runtime.js:745-770` |
| 非 human-free 档的 ask 走 `refineAsk` 后仍返回 ask 给人；YOLO 永不返回 ask 给人 | `lib/index.js:263-296`、`:242-262` |

### 2.4 profile 实际配置 → 当前生效形态
- `~/.dsh/profiles/desktop/cordis.patch.yml` 的 dsh-perm-gate 条目（约 32-40 行）为：`permissive: true`、`yolo: true`、`yoloWorkspaceExempt: true`、`presetRulesVersion: 6`、`presetRulesSeeded: true`、`rules.defaultAction: ask` + `rules`。该文件中 **grep 不到** `classifierSource` / `classifierEndpoint` / `classifierModel` / `classifierEnabled`，也 grep 不到 `eventsFile`。
- 推论（源码推导）：`classifierSource` 默认 `'custom'`（`lib/config.js:183,193`），`classifierEndpoint` 未设 → `classifierUsable()===false` → `modelJudge` 返回 `{answered:false}` → YOLO 实际为**只有机械审查器在岗**；允许时记录 `yolo-allow-no-reviewer`，被拦时 yolo-block + 回喂。**符合** "审查模型不可用时机械裁定并记录 yolo-allow-no-reviewer" 的既有语义。注意：这是"模型未配置"分支，不代表模型超时/抛错路径；后者见 §2.3 的 fail-open。

### 2.5 可复用的公开面
- `package.json` 的 `exports` 子路径：`.`、`./engine`、`./shell`、`./grant`、`./classifier`、`./allowlist`、`./client`、`./locale/*.json`、`./package.json`；`engines` 要求宿主运行时版本 ≥24、dsh `>=0.1.0-rc.2 <0.4.0-0`。
- `lib/engine.d.ts` 导出：`EngineStage`、`AUTO_ALLOW_TOOLS`、`CONTENT_ARG_KEYS`、`hardDenyReason(ctx: ToolCallContext): string | undefined`、`GrantResolver`、`FinalDecision`、`decide(ctx, ruleset:{decide(c):Decision}, grants, autoAllowExtra?)`；注释："pure P0–P2 + P4 decision; P3 handled by the caller before falling back to ask"；`ToolCallContext` / `Decision` 来自未导出的 `./evaluate.js`。
- `lib/classifier.d.ts` 导出：`ClassifyVerdict`、`ClassifierConfig`、`ClassifyRequest`、`DEFAULT_TIMEOUT_MS=30000`、`chatCompletionsUrl`、`chatCompletion`、`withLlmRetry`、`classifyWithLLM`。`lib/shell.d.ts` 导出 `tokenizeShell`、`decomposeShellCommand`、`isRecursiveDeletion`、`isForceDeletion` 等。
- `POST /api/dsh-perm-gate/dry-run`（body `{tool, args?, permissive?}`，`lib/events.js:889-935`）→ `provider.run(input)`；类型注释明确它 independent of the session（排除 session 层、无 YOLO/分类器）；host view 仅 CLI 显式要求。⇒ **不能**当作 YOLO 裁决 API 调用。
- 结论：**"直接调用 perm-gate 的 YOLO 裁决" 不可行**；能复用的唯一"活"接缝是它在 DSH 工具派发链上已挂好的 `tools/pre-execute`。

### 2.6 事件流（唯一可得的正面凭证）与环境/路径事实
| 事实 | 证据 |
| --- | --- |
| 事件文件路径：`resolveDshHome(configured)`：入参非空串则用之；否则 `process.env.DSH_HOME` 非空则用之；否则 `join(homedir(), '.dsh')`；`resolveDataDir = join(resolveDshHome(configured), 'perm-gate')` | `lib/config.js:18-28` |
| `eventsFile` 可配置：`config.eventsFile` 非空则用之，否则 `join(dataDir, 'events.jsonl')`；`dataDir` 由 `resolveDataDir(config.dshHome)` 得 | `lib/config.js:207`（schema 字段）；`lib/index.js:459`（dataDir）、`:736-738`（eventsFile）；`lib/runtime.js:297-299`（`new EventLog(eventsFile, now, snapshotsDir)`）；用户 profile 无 `eventsFile` 键 ⇒ 默认 `~/.dsh/perm-gate/events.jsonl` |
| 写入是**同步**追加：`EventLog.append(input)` 里 `mkdirSync` + `appendFileSync(filePath, JSON.stringify(ev) + '\n', 'utf8')`，随后通知 listeners；失败被 catch 吞掉并返回 undefined（best-effort，写失败静默）；记录字段：`id`（`nextId()`，数字递增：`seq` 初始 -1 时扫 `query()` 取最大 `ev.id` 作基线后自增，`lib/events.js:349-360`）、`ts`（ISO）、`sessionId`、`tool`、`kind`、`risk?`、`reason`、`verdict?`、`justification?` 等；**无 callId、无 args** | `lib/events.js:247-290`、`:349-360`；实测样本见下 |
| 实测样本（本机 `~/.dsh/perm-gate/events.jsonl` 存在，362091 字节；tail）：`{"id":1319,"ts":"2026-12-26T18:00:52.552Z","sessionId":"session-df7e426c-651e-4551-a3cb-afe568556fd6","tool":"ops_bash","kind":"auto","risk":"safe","reason":"yolo: allow (no reviewer answered; mechanical screen found nothing) — no rule matched; default action","verdict":"yolo-allow-no-reviewer","justification":"…"}`；另一条 `{"id":1320,"tool":"read_image","kind":"auto","reason":"read-only internal tool","verdict":"grant","files":[...]}` ⇒ 字段与源码一致，`verdict` 除 `yolo-allow*` 还有 `grant` 等其它值 | 本机实测（只读 tail） |
| 会话清扫会重写文件：`lib/index.js:750-765` 定期/启动跑 sweep，`lib/session-sweep.js:70-112` 读全量 `events.jsonl`、按 `isStaleSession(ev.sessionId)` 删除陈旧会话行、若有删除则写 `<file>.sweep-tmp` 再 `rename` 原子替换（只删 stale，保留活跃会话行）⇒ 字节偏移/行号会变，匹配必须**按 id**、不可用偏移游标 | `lib/index.js:750-765`、`lib/session-sweep.js:70-112` |
| 另有 HTTP 读面：`GET /api/dsh-perm-gate/events?sessionId=&since=` → `{events: log.query({sessionId, since})}`（`EVENTS_ROUTE`；`registerEventsRoute`）；需要 DSH webServer 与鉴权/端口上下文 | `lib/events.js:442-474`、`lib/index.js:868` |
| `this.audit = new MemoryAuditMirror()` 只是内存镜像（`append` 推数组），**不落盘**；落盘的只有 `events.jsonl`；审计 entry 里的 `callId` 是 `randomId()`（非 DSH callId），不能用于调用级匹配 | `lib/runtime.js:226`、`:1697`；`lib/audit.js`（`MemoryAuditMirror`） |
| `recordEvent` 封装：`this.events?.append({sessionId: sessionIdOf(exec), tool: exec.name, kind, risk: extra.risk, reason, verdict: extra.verdict, justification: extra.justification ?? reason, …})` | `lib/runtime.js:1023-1044` |

### 2.7 除事件流外，DS Bot 侧还有没有别的"正面信号"？——逐项核查
| 候选信号 | 结论 | 依据 |
| --- | --- | --- |
| `exec` 上被门禁写标记 | **没有**：门禁只改 `exec.arguments`（sandbox rewrite 时 `command`），没有往 `exec` 写裁决标记；DS Bot 拿到的 `exec` 与门禁处理的是同一次派发的对象，但无任何字段表示"某 listener 已裁决" | `lib/index.js:217-231`、全文 grep 无对 `exec.<field>=` 的裁决标记 |
| 注册自己的 `tools/pre-execute` listener 观察 | **不可分辨**：门禁放行时返回 `undefined`/`next()` 委托给后续 listener；下游 listener 被调用无法区分"门禁已允许"与"门禁 stand-down/未加载"；`next()` 的返回值也不携带门禁信息（waterfall 无此契约）；且 listener 注册顺序无保证 | `lib/index.js:212-231`、`:242-262`；DSH tools 事件契约 |
| `tools/result` 监听 | **太晚、且无裁决信息**：只有最终 tool 结果，放行时结果就是工具体返回值，无法区分放行来源 | `lib/index.js:1039-1041` |
| `approval/request` 层 | **拿不到**：YOLO 放行根本不发 approval 请求；被拒则工具不执行；`makeApprovalAnswerer` 只答 `answerEscalation` | `lib/index.js:174-198`、`:1056` |
| `answerEscalation` | 仅 perm-gate 自己放行过的 sandbox escalation（`cleared` 表），与本次调用无关 | `lib/runtime.js:1196-1215` |
| `/dry-run` | 无 session 层、无 YOLO，纯 policy 视图 | `lib/events.js:889-935`、`lib/dry-run.d.ts` |
| 读取 DSH/插件配置 | 静态配置，不是"本次调用被裁决"的证据（R-01 正因此退回） | `lib/index.js:567-628` |
| **事件流 `events.jsonl`** | **唯一可得**：有本会话、工具名、`kind='auto'`、`verdict`、自增 `id`；但无 callId/args，只能做"自基线以来的新 `yolo-allow*` 事件"的强佐证 | §2.6；`lib/runtime.js:1697-1700` |

**结论（R-01）**：DS Bot 侧**没有**能正面绑定"这一次调用"的公开信号；事件流是唯一接近的，但只能算强佐证。严格 callId 级证明需要改插件（方案 C）或接受残余风险（A′）。

---

## 3. 证据：DS Bot 侧

| 事实 | 证据（ds-bot/src/host/…） |
| --- | --- |
| adapter 处理 ACP `permission` 事件：先 `presetAnswer`；无 `allow_once` 则 reject/null；否则挂起并把权限请求作为 `approve_agent_action` 工具调用发出 | `local-agents/adapter.js:3569-3628`（preset/answer `:3572-3573`，无 allow_once `:3601-3604`，call 构造 `:3609`，pending `:3610-3620`，`emitCalls` `:3621`，finish `:3627`） |
| `approve_agent_action` 的入参 schema 只有 `action`、`detail`；adapter 额外塞了 `evidence`（未声明） | `local-agents/index.js:850-859`；`adapter.js:3609` |
| 工具体：abort→deny；`isFullAccessSession`→allow；否则构造 request 调 `rt.requestActionApproval(request, evidence, {allowFullAccess:true})`（缺失时降级 `approval.request`）；`outcome==='allowed-once' ? 'allow' : 'deny'` | `local-agents/index.js:863-890`（outcome `:881-882`，decision `:887-890`） |
| **（v2）PTC 包装**：`wrapCall(call)`：`declaredTools = new Set((options.tools ?? []).map(t=>t?.name).filter(Boolean))`；`if (!declaredTools.has('run_code') || declaredTools.has(call.name)) return { name: call.name, argsJson: JSON.stringify(call.args ?? {}) }`；否则生成 `run_code` 调用（`argsJson=JSON.stringify({description:\`Run bridged tool ${call.name}\`, code})`），code 按 `ptcRuntime?.language ?? 'typescript'` 与 `programFormat` 生成（ts function-body：`const __dsbResult = await tools["…"](encodedArgs); if (typeof inspect === 'function') inspect(__dsbResult); return __dsbResult;`；另有 IIFE/脚本语言版）。emit 时 tool-call id 仍为该调用 id（`call.dshCallId`），name 变 `run_code` | `local-agents/adapter.js:3353-3411`（注释 `:3354-3357` 说这是 PTC 根下 `options.tools` 只暴露 run_code 的情形，#2553/#2624）；`emitCalls` 在该段内 |
| **（v2）DS Bot 自己的 code-mode 对本地 Agent Bot 强制 off** | `bot-code-mode.js:96-104` `effectiveModeFor`：非 Bot→off；`rt.isLocalAgentRef?.(bot.model ?? bot.appliedModel) === true` → 'off' |
| **（v2）PTC 下调用键**：`adapter.js:98-105` 注释：run_code 内桥接调用是 PTC 子调用，callId=`<outer run_code id>:ptc:<n>`，挂起 loopback 调用以 outer run_code id 为键；executor 把 outer call id 作为子调用 `rootCallId` 传入 → `exec.rootCallId ?? exec.callId` = outer id = event.id | `adapter.js:98-105` |
| `requestActionApproval`：abort→cancelled；`isFullAccessSession` 时 `canAutoAllowFullAccess` → `'allowed-once'`，否则本地直卡；非全权限走 `actionScope.run(evidence, () => ctx.get('approval').request(request))` | `approvals.js:498-506`、`:366-370` |
| `isFullAccessSession` 要求配置的权限（room/bot 的 `permission`）**等于** `danger-full-access`（非 delegated 时），否则 false；delegated 走 parent 链且 fail-closed；受 scheduled check 抑制 | `permissions.js:437-470`（`Object.assign(rt,…)` `:486`） |
| DS Bot 的 `approval/request` handler：`enabled(owner)` 仅在 `(room.permission ?? bot.permission)==='review'` 时为 true；`reviewMode=!directLocal&&enabled(owner)`；`automatic=reviewMode&&!localHumanOnly`；非 automatic → 人工卡（`:764-765` 一带） | `approvals.js:658`、`:681-691`、`:738-766` |
| 该 handler 对自有 session 直接 `handleRequest`，**不调 next()**；perm-gate 的 approval answerer 只答它自己放行的 sandbox escalation | `approvals.js:681-691`；perm-gate `lib/index.js:174-198`、`:1056` |
| ACP 权限事件内容：`action=describeCall(call)`、`detail=detailText(call,action)`、`evidence=JSON.stringify(call)`、`options`、`changes`；`call=callOf(session, params.toolCall)`（含 `rawInput`）；`reply(null)→cancelled` | `local-agents/acp.js:1124-1144`（action/evidence `:1129-1130`）、`:3628`、`:3705`、`:3721` |
| `pickAllowOption`：`result.isError===true → null`；结构化 decision 或 `JSON.parse(result.text).decision`；非 `allow` → null；`allow` → options 中 `kind==='allow_once'` 的 optionId | `local-agents/adapter.js:5058-5073` |
| **（v2）决策存取**：`this.approvalDecisions = new Map()`（`sessionId -> Map(callId -> decision)`）；`approvalEvidence(sessionId, callId)`；`recordApprovalDecision` 仅 `decision==='allow'` 才 `byCall.set(String(callId), decision)`（非 allow 直接 return）；`consumeApprovalDecision` 取并删除。execute 调用键 `exec.agent?.session?.id, exec.rootCallId ?? exec.callId`；adapter 消费键 `event.id` | `adapter.js:290`、`:1543-1547`、`:1552-1558`、`:1560-1566`、`:3617-3618`；`local-agents/index.js:865-866`、`:888-889` |
| tool 消息只会解答 `live.pending` 的 `approve_agent_action`（用户消息永不解答） | `adapter.js:2325-2455`（注释 `:2337`） |
| `presetOf`：`permission = room?.permission ?? bot?.permission ?? (ownPresetOf(...) ?? 'read-only') ?? catalog.defaultPreset ?? 'workspace-write'`；`review → workspace-write`，其他原样（`permissive-yolo` 透传） | `local-agents/index.js:107-118`、`:135-145` |
| 引擎定义：`doubao-cli`（command `doubao`，args `['acp','serve']`，modes：`read-only→['plan']`、`workspace-write→['auto']`、`danger-full-access→['bypass_permissions']`）；`trae-cli`（command `traecli`，commands 含 `trae-cli`，args `['acp','serve']`，无自定义 modes） | `local-agents/engines.js:218-236` |
| `acpMode(preset, advertised, modes)`：`wanted = modes?.[preset] ?? MODES[preset]?.acp ?? []`，空则 undefined（保持引擎自身模式）；在 `permissive-yolo` 下两引擎都返回 undefined ⇒ 不改写引擎模式，CLI 仍会发 `session/request_permission` | `engines.js:970-983`；`acp.js:1494`、`:1673` |
| DS Bot host 代码对 `permissive` / `permissive-yolo` 档位**零感知**（grep `permissive` 只命中一个无关注释） | `grep -rn "permissive" ds-bot/src/host`（仅 `im/platforms/retry.js:12` 注释） |
| **（v2）DS Bot 已在读 DSH 会话事件**：`agent.session?.snapshotEvents?.()` / `session.snapshotEvents()` 多处使用 ⇒ `(b)` 同源 preset 判定在 DS Bot 侧有现成入口；可复用与 perm-gate `sessionEventsOf`（`lib/runtime.js:82-103`，探 `.events`/`snapshotEvents()`/`ownEvents()`）相同的折法（最后一条 `permission/preset`） | `bot-tasks.js:617`、`:635`、`:695`、`:852`、`:1002`、`:1237` 等；`channel.js:2469-2470`；`dsh-adapter.js:1072` 注释 |
| DS Bot host 能读 DSH `settings` 服务：`ctx.get('settings')?.describe({redactSecrets:true})` 返回 section 数组，每个有 `ns` | `context-runtime.js:236-247`、`telemetry.js:1027` |
| `defineTool` 来自 `@deepseek-ai/dsh-tools`（DSH 工具注册/执行的同一条链路） | `tools.js:6` |

### 3.1 回喂链路（v2，对应 R-03）
| 事实 | 证据 |
| --- | --- |
| 只过滤 `skill-catalog` / `runtime-context` 两类 DSH-only 上下文；`source.kind='perm-gate'` 的消息**保留**（`keepCliMessage`） | `adapter.js:62-63`（`isDshOnlyContext = kind => kind==='skill-catalog' \|\| kind==='runtime-context'`；`keepCliMessage = message => !isDshOnlyContext(message.source?.kind)`） |
| history 渲染/重放都用过滤后的消息：`renderReplay(messages.filter(keepCliMessage), …)`；`renderDelta(contextText, remaining, …)` | `adapter.js:2493-2503` |
| `remaining` 的组成：unmatched user 消息在非 card-answer、非 `acpHumanSteer` 时进入 `remaining`；`acpHumanSteer` 仅 `live.spec.kind==='acp' && live.state!=='idle' && message.source?.kind==='user' && …` ⇒ `source.kind='perm-gate'` 的注入消息**不触发** ACP 中断，走 remaining | `adapter.js:2392-2418`、`:2402-2405` |
| `hasUserSteer = remaining.some(m=>m.role==='user' && m.source?.kind==='user') && !settled.some(e=>e.name===APPROVE_TOOL)` → 决定 `interruptAcp`；perm-gate 消息不算 user ⇒ `interruptAcp=false` | `adapter.js:2576-2583` |
| `promptBlocks.length>0` 时 `await this.sendInput(live, promptBlocks, …, settledText, flushedContext, {interruptAcp, …})` | `adapter.js:2578-2583` |
| 第二条可能通道：被解答的 pending（含 `approve_agent_action`）进 `settled`；`settledText` 文案以 `The calls that were waiting on the user are settled:` 开头（含空行）；非 `canSteer` 时与 promptBlocks 合并后经 `startTurn` 发送，否则随 `sendInput` 传入 | `adapter.js:2343-2352`、`:2543-2547`、`:2552-2565` |
| 结论（所以能说的事实）：DS Bot 的消息过滤与 steer 判定**不会把 perm-gate 的注入意见丢掉或当成 user 中断**，它有明确的通路被渲染进发给 CLI 的 `promptBlocks`；**但** CLI 在权限请求被拒/挂起期间是否接受该输入、是否进入其主模型上下文，仍需真机验证（§7.3 判据） | 上述行号 + §7.3 |

### 3.2 运行时观测与环境
- 本会话（研究员的群会话）正运行在 profile 的 `permissive-yolo` 下。实测本会话内的 DSH 工具调用被 dsh-perm-gate 的 YOLO 机械层拦截并回喂：工具返回 `Error: yolo: block [yolo-danger:opaque-payload] — no rule matched; default action`，并出现用户消息 `工具审核意见: "已拦截。依据：yolo-danger:opaque-payload。原因：yolo: block — no rule matched; default action。处置(manual_only)：此命令无法静态核验，请交由用户手动执行。"`（多次）。⇒ 证明 YOLO 预执行门禁对本会话的 DSH 工具调用生效、deny 时反馈通过注入通道进入会话；**不能**直接证明 `approve_agent_action` 被裁决（见 §7 未确认项 2）。
- 已安装运行的是 tgz 装到 profile 的 DS Bot：`~/.dsh/profiles/desktop/package.json` 中 `ds-bot: "file:…/ds-bot-0.4.16-rc.2.tgz"`，`profile/node_modules/ds-bot` 存在；仓库工作副本与运行副本不是同一份 ⇒ 阶段 2 若改仓库代码，需要按仓库既定构建/安装流程使其生效（**不影响本阶段结论**，但验证闭环需先确认）。
- `ds-bot/package.json`：`type: module`；`scripts.build` 走 `scripts/build-client.mjs` 与 `scripts/build-link.mjs`；`npm test` 用 `test/harness-resolve.mjs` + `test/*.test.js`；`npm run lint` 走 `scripts/lint.mjs`；`dependencies` 中**没有** dsh-perm-gate（peerDependencies 仅 `@deepseek-ai/*` 等）。
  - 影响：若 DS Bot 运行期要 `import('dsh-perm-gate/…')`（方案 B 才需要），依赖解析会从 `profile/node_modules/ds-bot/…` 向上找到 `profile/node_modules/dsh-perm-gate`（该目录存在，可解析）；但测试/仓库环境 `ds-bot/node_modules` 无此包。方案 A′ **不需要**导入 perm-gate（读事件文件/settings，用 `fs` 同步读）。
- `git status`：工作区已有大量他人已暂存的改动（`app/` 等）。本报告为新增未跟踪文件；未触碰其他文件。

---

## 4. 直接回答

**(a) 不改插件/宿主、只改 dsh-bot，能否复用 perm-gate 的 YOLO 裁决入口？**
- **不能直接调用**（没有服务/API；`apply` 的 runtime 封闭在插件内）。也没有公开方式让另一个插件请求它裁决任意 payload（dry-run 不含 session/YOLO）。
- **可以让它继续裁决**：它的 `tools/pre-execute` 监听器已经会审查 `approve_agent_action` 这个工具调用（这是当前链路里"第一层门"；按 DSH 契约推断）。所以"复用"的正确含义不是"调用其函数"，而是"保留其钩子作为唯一裁决者，DS Bot 不再二次问人"。
- 可读的可验证信号：其 `settings` 配置（ns `dsh-perm-gate`）与**事件流 `events.jsonl`**（`id/ts/sessionId/tool/kind/verdict`）；后者是唯一的"刚发生过裁决"正面证据（仍非调用级绑定）。

**(b) 能否在 DS Bot 侧派生等效 YOLO 行为？**
- 部分可以，但**代价大且语义不原生**：可用公开模块 `./classifier`（`classifyWithLLM` 等）+ `./shell`（token 化/危险检测辅助）+ `./engine` 的 `hardDenyReason`/`decide`；但 `inspect`、`mechanicalJudge`、`yoloExemptsLocation`、规则集装配/学习/审计/事件流均未导出。自行复刻会与插件语义漂移，且无法写入 perm-gate 的 `events.jsonl`，也就无法产生它原生的 `yolo-allow-no-reviewer` 记录（只能另起一套审计）。

**(c) 是否必须改插件/宿主？**
- 若要求"**由 perm-gate 原样裁决 + 原生记录 + 原生回喂 + 调用级绑定**"：**是**——严格实现必须改插件（方案 C）。因为只改 DS Bot 侧拿不到"本调用刚被裁决"的 callId 级证据。
- 若接受"**强佐证（事件流新记录）+ 同源校验 + 异常回退人工**"的语义：可不改插件（A′），但必须向用户明确这是残余风险，不能宣称等价于插件级保证。
- 若两者都不接受：保持现状（YOLO 拦得住的仍拦，但通过后仍弹人工卡），即"停止"。

---

## 5. 候选方案

### 5.1 方案 A′（仅 DS Bot 侧；条件式，需用户接受残余风险）

**改动面（全部在 dsh-bot 仓库 DS Bot 侧）**
1. `ds-bot/src/host/local-agents/index.js` 的 `approve_agent_action.execute()`：在现有 `isFullAccessSession` 分支之后、构造 `request` 之前，插入：
   - `if (rt.yoloGateAllow?.(exec))` → `adapter.recordApprovalDecision(exec.agent?.session?.id, exec.rootCallId ?? exec.callId, 'allow')`；`return JSON.stringify({ decision: 'allow' })`。
   - 其余一律走现有 `requestActionApproval` 逻辑（现状人工卡）。
2. `ds-bot/src/host/local-agents/adapter.js`：在发出包装调用前记录本次调用的**基线**并保存可供 execute 查询的信息（实现细节，阶段 2 定）：
   - `eventId = event.id`（dshCallId，同时也是非 PTC 的 `exec.callId` 和 PTC 的 `exec.rootCallId`）；记录 `emittedTool`（`'approve_agent_action'` 或 `'run_code'`，由 `wrapCall` 结果决定）；记录 `baselineEventId = <当前 events.jsonl 最大 id，读不到则 unavailable>`；保存到按 `(sessionId, eventId)` 可查的结构（execute 时用 `exec.agent?.session?.id` 与 `exec.rootCallId ?? exec.callId` 取）。
   - 同时在 `live.pending`/`approvalEvidence` 上可挂这些信息（PTC 下子调用的 args 经 code 编码传递，用 adapter 侧 Map 比放进 args 更稳）。
3. 新增判定模块（建议 `ds-bot/src/host/local-agents/yolo-gate.js` 或 `approvals.js` 内，经 `Object.assign(rt,…)` 暴露，`approvals.js:1283` 有先例）：实现三重判据（下）。
4. 可选但强烈建议（R1 保真度）：`adapter.js:3609` 构造 `call.args` 时，把 ACP 调用的真实命令（`inputOf(call)` 的 `command`/`cmd`/`CommandLine`，`acp.js:3632`、`:3705-3710`）加入 args 的 `command` 字段，使 perm-gate `ctxFor` 的 `commandText` 取到真实命令（`lib/runtime.js:451-470`）；两引擎 `rawInput` 形状不同，无命令字段时不编造。**注意**：这会让 args JSON 更大、更易命中 opaque 判定（本会话经历），必须两引擎实测（§8）。

**A′ 的三重判据（全部满足才自动 allow；任一不满足/读不到 → 返回 false，回退现有手动审批）**

*判据 1 —— preset 同源（消除 DS Bot 配置与门禁会话事件不一致）*
- 从 `exec.agent?.session` 的会话事件（`snapshotEvents()` / `ownEvents()` / `events`，与 perm-gate `sessionEventsOf` 的探测顺序一致，`lib/runtime.js:82-103`）折出最后一条 `type==='permission/preset'` 的 `data.preset`（同 `lib/preset.js:11-24`）。
- 必须等于 `'permissive-yolo'`；同时与 DS Bot 的 `presetOf`（room/bot 配置，`local-agents/index.js:107-118`）**一致**；不一致 → 回退。
- 依据：DS Bot 已有 `session.snapshotEvents()` 用法（`bot-tasks.js:617` 等），可行；DSH 0.1.2 以后事件访问器是 `snapshotEvents()` / `ownEvents()`（`lib/runtime.js:70-80` 注释）。

*判据 2 —— perm-gate 生效配置（settings，live）*
- `ctx.get('settings')?.describe({ redactSecrets: true })` → 找到 `ns === 'dsh-perm-gate'` 的 section → 读生效值：
  - `permissive === true`、`yolo === true`；
  - `gatePresets`：解析为「未设/空 ⇒ 默认五项」（`lib/preset.js:63-66`）需以**实测的 describe 字段形状**为准；**不得假定默认值**——若 describe 不暴露该字段或形状无法确认 → 回退（不自动 allow）。
  - 该 section 必须存在（插件注册了 settings 才会出现；`lib/index.js:338-346`）。不存在 → 回退。
- 字段形状**未实测**（§7 第 1 项）；阶段 2 第一步先打印脱敏结构确认。若 shape 不可用 ⇒ A′ 永远无法自动放行 ⇒ 只能走 C（§6）。

*判据 3 —— perm-gate 事件流中的"新 yolo-allow* 事件"（正面凭证）*
- 读 `events.jsonl`（路径解析：`settings` 的 `dsh-perm-gate` 里若给了 `eventsFile` / `dshHome` 则用；否则 `DSH_HOME` 环境变量；否则 `~/.dsh/perm-gate/events.jsonl`——与 `lib/config.js:18-28`、`lib/index.js:736-738` 的解析一致）。
- 事件须全部满足：`id > baselineEventId`（基线在发出包装调用前取）；`sessionId === <本次 DSH 会话 id>`（须实测与 `sessionIdOf(exec)` 同形：`exec.sessionId`/`exec.agent.sessionId`/`exec.agent.session.id`）；`tool === emittedTool`（非 PTC：`'approve_agent_action'`；PTC：`'run_code'`）；`kind === 'auto'`；`verdict ∈ {yolo-allow, yolo-allow-no-reviewer, yolo-allow-opaque-location-exempt, yolo-allow-opaque-location-exempt-no-reviewer}`；`ts` 在合理时间窗内（如 ≤ 数秒前）；并且该事件 `id` 未被消费过。
- 取满足条件的事件中 `id` 最大者；若存在同会话、同工具、`id > baselineEventId` 的**更晚**记录且其 verdict 不属于 yolo-allow*（例如 deny/ask/learning 等），则回退（不自动 allow）。
- 消费：成功后记录已消费 `id`（内存 Map，进程内防复用），删除该调用的基线；失败/回退不消费（留给人工卡）。
- 读文件失败（不存在/权限/解析失败）、无匹配事件 → 回退。
- **为什么它挡得住 R-01 列举的误放行情形**：
  - 插件被禁用/未加载/加载失败 → 没有 `tools/pre-execute` 裁决 → 不会新增 `auto` 事件 → 判据 3 失败 → 回退人工卡（不再自动 allow）。
  - preset 来源不一致 → 判据 1 用会话事件为准并要求与配置一致 → 不一致回退（门禁 stand-down 时也不会新增 yolo-allow 事件）。
  - `gatePresets` 不含 → 门禁 stand-down → 无事件 → 回退；判据 2 也校验 gatePresets。
  - `yolo` 开关关闭 → `unattendedModeOf` null（`lib/runtime.js:1779-1785`）→ 不会走 `resolveYolo` 写 `auto` 事件 → 回退。
  - `permissive` 关闭 → 预设/门禁不工作（`lib/index.js:567-571` 的 `readPermissive`）→ 对于已加载并在 scope 内的情形，无事件 → 回退。
- **残余风险（必须写进验收/给用户）**：
  1. 事件无 `callId`/`args`，**不能证明该事件对应的就是这一次调用**；同会话并发或紧邻的另一次包装调用若在我们基线之后产生 `yolo-allow*` 事件而被本调用"抢先消费"，可能张冠李戴。缓解：消费一次 + 会话/工具/verdict 过滤 + 时间窗 + 基线取"发出前"；并发竞态下多出的调用会退回人工卡（安全方向）或串号（小概率）。
  2. 事件写入是 best-effort（`appendFileSync` 失败被 catch 吞掉，`lib/events.js:283-290` 一带）——写失败 → 无事件 → 回退人工（安全方向，但可能让 YOLO 档偶尔弹卡）。
  3. **TOCTOU/异常放行**：`resolveYolo` 抛错被 `makePreExecuteListener` catch 后 `allowAndRun()`（`lib/index.js:255-259`）——此情形放行时可能没有事件（异常发生在 recordEvent 之前），A′ 会回退到人工卡（不会误放行，但 YOLO 档被插件自身放过的调用会弹卡）。反之若异常发生在 recordEvent 之后则事件存在，会被当作允许。
  4. 预设被用户在会话内切换、配置被 live 修改：每次调用都重新读 settings 与会话事件，不做缓存（或短 TTL）——需按此实现。
  5. 事件文件清扫（sweep，`session-sweep.js`）只删 stale 会话，活跃会话行保留；文件被原子替换时读可能短暂竞态 → 读失败回退（安全方向）。**按 id 而非偏移**处理。
- **复用/自制比例**：裁决/规则/机械审查/分类器/审计/事件记录 100% 复用 perm-gate；DS Bot 侧新增"三重判据 + 基线/消费 + 一处 allow 短路 + 可选 command 字段"（约 80–200 行实现 + 测试）。
- **对现有档位/引擎影响**：仅影响 `preset==='permissive-yolo'` 且三重判据全过的 `approve_agent_action` 调用；`danger-full-access`/`read-only`/`workspace-write`/`review` 走原分支；其他引擎不经此分支但同档同工具共用。

### 5.2 PTC 包装路径（v2，对应 R-02）

**事实**（详见 §3 表）：
- `adapter.js:3353-3411`：当 `options.tools` 含 `run_code` 且不含 `approve_agent_action`（PTC/code-only 根）时，`wrapCall` 把每个桥接调用包进一个最小 `run_code` 程序（`tools[name](args)`），发到 DSH 的 tool-call `name='run_code'`，id 仍为 `call.dshCallId`；`emitCalls` 负责该包装。
- 因此门禁看到的对象是 **`run_code`**（`exec.name='run_code'`，参数/`commandText` 为 code 串），事件流里的 `tool` 也是 `'run_code'`、`verdict` 仍是 `yolo-allow*`（但判断基于 code 文本/args）。被拒方向安全：run_code 返回 error → `pickAllowOption` 得 null → ACP cancelled。
- 被允许后，`run_code` 执行 → 内部子调用 `approve_agent_action.execute()`（`exec.name='approve_agent_action'`，`exec.callId='<outer id>:ptc:<n>'`，`exec.rootCallId=outer id`，注释 `adapter.js:98-105`）。
- **A′ 的条件需按包装工具名调整**：判据 3 的 `tool` 应等于 `emittedTool`（`approve_agent_action` 或 `run_code`），不能写死 `approve_agent_action`。`emittedTool` 由 adapter 在发射时（`wrapCall` 的结果）记录，execute 按 `exec.rootCallId ?? exec.callId` 取回。
- **决策键对齐**：`recordApprovalDecision(exec.agent?.session?.id, exec.rootCallId ?? exec.callId, 'allow')`（`local-agents/index.js:865-866/888-889`）在 PTC 下 = outer id = `event.id`；adapter 消费 `consumeApprovalDecision(live.sessionId, event.id)`（`adapter.js:3617-3618`）→ 对齐；非 PTC 下 `exec.callId=event.id` 也一致。若失配，`pickAllowOption` 会退回解析 `result.text`（`JSON.parse(result.text).decision`，`adapter.js:5058-5073`）；注释 `local-agents/index.js:884-886` 明确：PTC 下 DSH 交回的文本是 run_code 的渲染输出而不是该值，解析显示文本会把允许误判为拒绝 ⇒ 键对齐是硬要求，阶段 2 用单测锁定（非 PTC：exec.callId==dshCallId；PTC：rootCallId==外层 run_code 的 callId；`recordApprovalDecision` 只在 'allow' 时写入）。
- **豆包/Trae 是否可能走 PTC**：DS Bot 自己的 code-mode 对本地 Agent Bot 强制 `off`（`bot-code-mode.js:96-104` `effectiveModeFor`：`isLocalAgentRef(bot.model ?? bot.appliedModel)===true` → 'off'）⇒ 不会由 DS Bot 的 codeMode 注入 run_code。但 `wrapCall` 的触发是 DSH 执行层给的 `options.tools`；若 DSH 原生 `PtcExecutor`/code-only 根对该本地路由启用（`adapter.js:3354-3357` 注释提到该场景；`mcp-lazy.js:502-524/1007` 也检测 DSH PtcExecutor 活跃度），仍会走包装。**当前桌面 profile 对该两个 Bot 是否启用，未实测** → 阶段 2 在 adapter 打印 `options.tools` 名字列表/是否走 `wrapCall` 确认（§7）。
- 若 PTC 被启用，还会影响审查保真：门禁审的是整个 `run_code` 的 code 串，不是单个真实命令；`args.command` 的保真改进只对非 PTC 包装生效。

### 5.3 方案 B（备选，不推荐作首选）：DS Bot 侧派生"等效 YOLO"
- 在 adapter 的 `permission` 分支里判定 `permissive-yolo` 生效后，不依赖 perm-gate 预执行：从 ACP 事件取真实调用的名称/输入/位置（`callOf`、`describeCall`、`detailText`、`rawInput`）；动态 `import('dsh-perm-gate/engine')`、`…/classifier`、`…/shell` 用 `hardDenyReason` + `classifyWithLLM` 等拼近似裁决（`inspect`/`mechanicalJudge` 未导出，需自写）；读 `settings` 分类器配置；allow → reply `allow_once`；risky/deny → reject 并把意见注入 CLI 会话；只能写 DS Bot 自己的审计（无法产生 perm-gate 原生 `yolo-allow-no-reviewer`）。
- 复用/自制比例：复用分类器客户端与少量 shell 工具；判定语义大头自制；fail-closed 风险中（自写机械屏漏/误判；测试环境模块缺失需兜底）；无法满足"既有语义/原生记录"。仅作退路。

### 5.4 方案 C（越界；只在必须时上报）：让插件提供外部裁决入口
- 在 dsh-perm-gate 中把 runtime（或其裁决方法）经 `ctx.provide('permGate', …)`/服务暴露，或增加公开导出/HTTP 路由，接受"外部工具调用请求（tool/args/command/context）"并返回 YOLO 结论与理由；或让 `makeApprovalAnswerer` 在 YOLO 档对 `evidence.kind==='external-agent'` 的 approval 请求直接按 YOLO 裁决回答（不再弹人工）。
- 优点：对真实 CLI 工具调用裁决（不是包装调用），可带 callId 级绑定、原生审计/回喂/`yolo-allow-no-reviewer` 全保真；A′ 的残余风险全部消失。
- 缺点：违反"只改 DS Bot 侧"边界；需版本发布/重装；宿主 API 稳定性风险。**按约束，本阶段只上报不实施。**

### 5.5 对比
| 维度 | A′ 单门收敛 + 三重判据（仅 DS Bot） | B DS Bot 派生 YOLO | C 改插件/宿主（越界） |
| --- | --- | --- | --- |
| 是否只改 DS Bot | 是 | 是 | 否 |
| 裁决者 | perm-gate `tools/pre-execute`（原生） | DS Bot 自写（复用部分模块） | perm-gate 新接口（原生） |
| 正面凭证 | 事件流新 `yolo-allow*` 记录（强佐证，无 callId） | 自证 | 原生裁决返回值（可绑定调用） |
| 插件被禁用/未加载 | **回退人工卡**（无新事件） | 自定义 | 服务不存在→回退/报错 |
| 原生 `yolo-allow-no-reviewer` 记录 | 有（对包装调用） | 无 | 有（对真实调用） |
| 审查对象 | `approve_agent_action`（+可加 `command`）；PTC 下为 `run_code` code 串 | 真实 ACP 调用 | 真实 ACP 调用 |
| 审核意见回喂 CLI 主模型 | 待验证（有 DS Bot 侧通路，§3.1） | 自己写通道 | 原生通道 |
| 改动量 / 风险 | 中 / 中（残余竞态与保真度） | 大 / 中-高 | 中 / 需用户批准 |
| 失败退化 | 回退现状人工卡（安全） | 自定义 | — |

---

## 6. 给用户的决策选项与建议（v2，需用户拍板）

| 选项 | 内容 | 代价 / 残余风险 | 改动面 |
| --- | --- | --- | --- |
| **1. 仅 DS Bot 侧（A′，事件流佐证）** | 按 §5.1 实现；YOLO 放行后不再弹人工卡（前提：三重判据全过）；不满足一律回退现状人工卡 | 不能证明"这次调用刚被裁决"（事件无 callId）；同会话并发/残留窗口的串号小概率；插件 fail-open 照旧；审查对象是包装调用（保真度待实测）；回喂到 CLI 主模型待真机验证 | 仅 dsh-bot：`local-agents/index.js`、`local-agents/adapter.js` + 新判定模块 + 测试 |
| **2. 放宽允许改插件/宿主（C）** | 给 dsh-perm-gate 增加外部裁决入口（或让 approval answerer 代答 external-agent 请求） | 不违反用户隐含的"不动插件"偏好？违反现行约束，须用户改口；需改 dsh-perm-gate（版本/安装）；宿主 API 风险 | dsh-perm-gate 插件侧（+可能的宿主） |
| **3. 停止/维持现状** | 不取消人工卡；调研结论存档 | 用户的"无人值守 YOLO 应用到豆包/Trae"目标不达成（deny 层仍有效，allow 后仍人工） | 无 |

**建议（按现行约束）：把选项 1 与 2 摆给用户拍板**——若用户接受"事件流强佐证 + 回退人工"的语义，推进 A′；若用户不接受残余风险，则必须放宽到 C（因为「只改 DS Bot 侧 + 调用级证明」在现有公开面上不可兼得）；若用户都不接受，停止。**不建议**在未获用户确认前把 A′ 说成"等价于插件的 YOLO 保证"。
**依据**：§2.7（无其它正面信号）、§5.1（三重判据与残余风险）、§5.2（PTC 的额外条件与未实测项）。

---

## 7. 未确认问题 / 阶段 2 验证（v2）

1. `settings.describe()` 返回条目的字段形状，以及 `dsh-perm-gate` section 是否含生效值（`permissive`/`yolo`/`gatePresets`/`eventsFile`/`dshHome`）；若 `gatePresets` 不暴露 → A′ 判据 2 失败 → 只能走 C。
2. **直接抓包证明**：`approve_agent_action` 在真实 DS Bot 本地 Agent 会话里确实经过 perm-gate 的 `tools/pre-execute`（本报告按 DSH 工具执行契约推断，未直接抓包；本会话只实测了 DSH 自己的工具调用被拦）。阶段 2 可加临时打点/查看 perm-gate 事件或 audit。
3. `events.jsonl` 的 `sessionId` 与 DS Bot `exec.sessionId`/`exec.agent.sessionId`/`exec.agent.session.id` 是否同形（实测样本为 `session-<uuid>`）；`emittedTool` 与事件 `tool` 的对应（含 PTC 的 `run_code`）。
4. 事件流判据的工程细节：基线 id 的获取与存续、消费游标、sweep 原子替换时的读竞态、并发 permission 请求（多 pending）下的匹配唯一性；`appendFileSync` 写失败（静默）的观测。
5. **PTC 是否在目标环境启用**：`options.tools` 名字列表（含/不含 `approve_agent_action`）、是否走 `wrapCall`；豆包/Trae 各自的实际情况。
6. 把真实命令放入 `arguments.command` 后，perm-gate 的 P0/关键字/规则/机械层对它的真实命中（两引擎 rawInput 形状不同；Trae 未必给 `command` 字段）；同时评估是否更易触发 opaque 误拦。
7. `工具审核意见`（`source.kind='perm-gate'`）在 DS Bot 本地 Agent 会话里能否到达 CLI 主模型（§3.1 只证明通路在 DS Bot 侧存在，未证 CLI 接受与主模型可见）；判据见 §7.3。
8. ACP `cancelled` 是否让 CLI 主模型获得足够信息；是否需要在 DS Bot 侧另行注入说明。
9. 运行副本（profile 里 tgz 安装）如何与仓库改动同步（阶段 2 验证闭环，**影响验收步骤**）。
10. 模型未答/异常路径：`modelJudge` 的 `unresolved`/`neutral`、`classifyRisk` 超时/抛错 → 上层 `fail-open`（`lib/index.js:250-259`）的实测表现与事件记录；用户当前 profile 无分类器配置（`classifierUsable()===false`），这些路径只有在配置分类器后才走到。
11. `reviewFor` 依赖无提供方（`adapter.js:1885/3573/4566/4685` 仅引用）——与本次无关但记录。

### 7.3 「回喂到 CLI 主模型」的可判定真机判据
在临时工作区、已登录的豆包/Trae 上构造一次无害 deny（如经 `args.command` 或真实调用触发 `yolo-block`），然后要求：
- (P1) CLI 的后续输出（主模型文本/下一轮工具调用）**引用**审核意见中的具体措辞（例如 `opaque-payload` / "已拦截" / 给出的理由文本），或
- (P2) 该 CLI 会话的会话记录（CLI 自身 transcript / DSH 发给它的 prompt）里可见这条 `工具审核意见: …` 作为 user/系统输入进入主模型上下文，或
- (P3) `settledText` 通道（`adapter.js:2543-2547`）里含工具结果文本并被 CLI 消费。
三项任一可复现即认为"回喂到 CLI 主模型"成立；否则不成立。
**失败时 DS Bot 侧补通道候选**：(i) 用 adapter 已有 `settled`/`settledText` 机制把拒因（`工具审核意见` 文本或 tool 结果的 reason）放进下一轮 `sendInput` 的 `promptBlocks`（`adapter.js:2543-2565`、`:2578-2583`）；(ii) 在 adapter 收到 deny 结果后主动发起一次 CLI 会话 `session/prompt`（若 CLI 在 cancelled 后仍接受新的 prompt）；(iii) 若 CLI 在挂起期间拒收任何输入，只能等它本轮回转后，把意见作为下一轮用户侧附言注入。三条都需真机确认（可能因 doubao/trae 实现差异不同）。

---

## 8. 阶段 2 用例矩阵（含 R-01/R-02/R-04 新增）
1. **判据真值表**：预设不是 yolo / 会话事件 preset 与 room 配置不一致 / yolo 开关关 / permissive 关 / gatePresets 不含 / settings 不可读 / section 不存在 / events.jsonl 不存在或不可读 / 无新事件 / 新事件 verdict 非 yolo-allow* / 事件是新 yolo-allow* 但已被消费 → 全部**回退人工**，不得自动 allow。
2. **插件禁用/未加载**（模拟：不注册 listener 或读不到 events 文件）→ 无新事件 → 回退人工。
3. **DDL 决定键**: 单测锁定非 PTC（exec.callId==dshCallId）与 PTC（rootCallId==外层 run_code callId）两种情况下 `recordApprovalDecision` 的键 == `consumeApprovalDecision(live.sessionId, event.id)` 的键；缓存/竞态。
4. **PTC 路径**：若目标环境会触发 `wrapCall`：门禁审 `run_code`；事件 tool='run_code'；A′ 仍能匹配（emittedTool）；决定键对齐；若 `run_code` 程序一次包多个桥接调用（当前 `emitCalls([call])` 逐个）需核对映射唯一性。
5. **模型未答/异常**：配置分类器后模拟超时/抛错 → 观察是否 fail-open 放行、是否留事件（`lib/index.js:255-259`）；`unresolved`/`neutral` 的 verdict 表现。
6. **回喂**：按 §7.3 判据，两个引擎分别验证；失败则实现补通道候选中之一再验。
7. **审查保真度**：真实 permission 事件（含 `command` 字段前后两版）在 perm-gate 机械层/规则层的结果；opaque 误拦样例（含工作区外绝对路径/解释器名/`npm` 脚本/`cwd` 工作区外）是否被 `opaque-payload` 拦；若大量正常请求被拦，记录为"只改 DS Bot 侧可达成的目标要下调"。
8. 回归：`npm run build && npm test && npm run lint`（host 改动加 `dev/smoke.mjs`，按 AGENTS.md）；其他档位（read-only/workspace-write/danger-full-access/review）与其他本地引擎行为不变。
9. 真机：豆包、Trae 各跑无害读/写/命令（应不弹卡且放行）、无害危险载荷（应被拦且意见回喂）、检查 `events.jsonl` 有对应 `yolo-allow*` 与 `yolo-block`、其他档位不回归。

---

## 9. 附录 A：本次运行的命令与关键输出

> 所有命令都在仓库/安装目录内只读运行，未改任何源码或配置。

1. `sed -n '180,300p' …/dsh-perm-gate/lib/ask-context.js` — `inspect()` 全文；`cmd = text + JSON.stringify(args)`、`runner`/`execExternal`/`opaque` 判定与 `resolvable:false` 分支。
2. `grep -rn "permissionPresets|registerPreset" lib/*.js`、`sed -n '1,90p' lib/preset.js` — 预设来自 `cordis.patch.yml`；`DEFAULT_GATE_PRESETS` 含 `permissive-yolo`；preset 从 session 事件日志折出；`resolveGatePresets` 默认五项 `:63-66`。
3. `sed -n '560,625p' lib/index.js`、`grep -n "gateActive|readPermissive|isYolo" lib/runtime.js`、`sed -n '680,735p'`、`sed -n '855,875p'`、`sed -n '1235,1260p'` — `readYolo` live、`gateActive` 只看 preset 作用域、`isYolo` 开关；`decideExecution` 起于 `:1237`。
4. `grep -n "export const name|export function apply|blockFeedback|mechanicalJudge|modelJudge|resolveYolo|decideExecution|resolveSafetyNet" lib/*.js` → `name :36`、`apply :298`、`blockFeedback :1011`、`resolveYolo :1658`、`modelJudge :1732`、`mechanicalJudge :1837`、`resolveSafetyNet :1862`、`decideExecution :1237`；读 `:1732-1769`、`:1834-1850`、`:212-300` 确认模型未答语义与 `catch { resolved = undefined } // fail-open`（`:250-259`）。
5. `grep -n "preset" lib/index.js`、`sed -n '20,60p'`、`sed -n '300,350p'` — `ENTRY_ID='dsh-perm-gate'`、settings `installSection`、`ctx.inject(['settings'])`。
6. `sed -n '1,140p' cordis.patch.yml` — `permissive-yolo` 预设声明（sandbox danger-full-access / approval ask）。
7. `grep -n "resolveDshHome|eventsFile" lib/config.js lib/index.js`、`sed -n '18,30p' lib/config.js`、`sed -n '730,745p' lib/index.js`、`sed -n '240,292p' lib/events.js`、`sed -n '340,362p' lib/events.js` — DSH_HOME/路径/`eventsFile`/append 同步写/nextId。
8. `tail -3 ~/.dsh/perm-gate/events.jsonl`（只读）— 实测记录字段（见 §2.6 样本）。
9. `grep -n "registerEventsRoute|EVENTS_ROUTE" lib/events.js`、`sed -n '442,474p' lib/events.js` — GET events 路由。
10. `sed -n '70,105p' lib/runtime.js` — `sessionEventsOf` 探针（`session.events`/`snapshotEvents()`/`ownEvents()`）。
11. `grep -rn "get('settings')" ds-bot/src/host`、`sed -n '232,262p' context-runtime.js`、`sed -n '1022,1040p' telemetry.js` — DS Bot 已用 `ctx.get('settings').describe({redactSecrets:true})`。
12. `sed -n '3564,3632p' ds-bot/src/host/local-agents/adapter.js` — permission 分支（`answer`、`call`、`pending`、`emitCalls`）。
13. `sed -n '845,900p' ds-bot/src/host/local-agents/index.js` — `approve_agent_action` 定义与 execute 体。
14. `grep -n "requestActionApproval|canAutoAllowFullAccess|=== 'review'|reviewFor" ds-bot/src/host/approvals.js ds-bot/src/host/local-agents/adapter.js` → approvals `:498`、`:1283`、`:366`、`:501`、`:658`；`reviewFor` 四处引用 `:1885/:3573/:4566/:4685`。
15. `grep -rn "approve_agent_action|APPROVE_TOOL" ds-bot/src/host/local-agents/*.js` — `APPROVE_TOOL='approve_agent_action'`（`adapter.js:66`）；`index.js:850+` 定义。
16. `sed -n '1105,1150p' ds-bot/src/host/local-agents/acp.js`、`sed -n '3670,3745p' acp.js` — permission 事件字段与 `callOf/describeCall/detailText`。
17. `grep -rn "permissive" ds-bot/src/host` — 仅一处无关注释（host 零感知）。
18. `grep -n "snapshotEvents|ownEvents|permission/preset" ds-bot/src` — `bot-tasks.js:617/635/695/852/1002/1237`、`channel.js:2469`；DS Bot 已读会话事件。
19. `grep -n "run_code|PTC" ds-bot/src/host/local-agents/adapter.js`、`sed -n '3353,3411p'`、`sed -n '90,110p'` — `wrapCall`/PTC 键注释。
20. `sed -n '2340,2436p' ds-bot/src/host/local-agents/adapter.js`、`sed -n '2436,2600p'` — `remaining`/`acpHumanSteer`/`promptBlocks`/`sendInput`/`settledText`。
21. `grep -n "wrapCall|approvalDecisions|recordApprovalDecision|consumeApprovalDecision|approvalEvidence" ds-bot/src/host/local-agents/adapter.js` — `:290`、`:1543-1566` 等。
22. `grep -n "effectiveModeFor|isLocalAgentRef" ds-bot/src/host/bot-code-mode.js`、`sed -n '96,104p'` — 本地 Agent Bot code-mode 强制 off。
23. 本会话运行时：`Error: yolo: block [yolo-danger:opaque-payload] — no rule matched; default action` 多次；用户消息 `工具审核意见: "已拦截。依据：yolo-danger:opaque-payload。…处置(manual_only)：此命令无法静态核验，请交由用户手动执行。"`。
24. `git status --short -- docs/plans/2026-12-27-acp-perm-gate-yolo-research.md` → `?? docs/plans/2026-12-27-acp-perm-gate-yolo-research.md`；`wc -l` 行数见修订后（本版为 v2）。工作区其他 `M` 为评审前已暂存改动，未触碰。
25. 未运行 build/test/lint（阶段 1 只调研、无代码改动）。

## 10. 附录 B：关键文件行号索引（v2 复核）

dsh-perm-gate（`~/.dsh/profiles/desktop/node_modules/dsh-perm-gate/`）
- `lib/index.js`：`:36` name；`:174-198` makeApprovalAnswerer；`:212-296` makePreExecuteListener（catch fail-open `:250-259`）；`:298` apply；`:315` ENTRY_ID；`:338-346` settings inject；`:459` dataDir；`:514` new PermGateRuntime；`:567-583` readPermissive/readYolo/readYoloWorkspaceExempt；`:607-628` readClassifyConfig；`:736-738` eventsFile 解析；`:750-765` session sweep；`:1011-1021` blockFeedback；`:1022-1039` pre-execute/result 挂载；`:1056` approval/request 挂载；`:1210` return runtime；`:868` events 路由注册
- `lib/runtime.js`：`:82-103` sessionEventsOf；`:107-111` sessionIdOf；`:226` audit=MemoryAuditMirror；`:297-299` events=EventLog；`:451-470` ctxFor；`:689-692` sandboxRewrite gateActive；`:727-729` isYolo；`:745-770` yoloExemptsLocation；`:821-830` classifierUsable；`:837-851` presetOf；`:862-864` gateActive；`:1023-1044` recordEvent；`:1237-1248` decideExecution 入口；`:1658-1731` resolveYolo（allow 记事件 `:1697-1700`；deny `:1713-1716`）；`:1732-1769` modelJudge；`:1779-1785` unattendedModeOf；`:1803-1813` unattendedContextFor；`:1837-1848` mechanicalJudge；`:1862+` resolveSafetyNet
- `lib/events.js`：`:247-290` append（同步 appendFileSync）；`:349-360` nextId；`:442-474` GET events 路由；`:889-935` dry-run 路由
- `lib/config.js`：`:18-28` resolveDshHome/resolveDataDir；`:183,193` classifier 默认；`:207` eventsFile schema
- `lib/preset.js`：`:11-24` permissionPresetOf；`:10-47,60,63-66` DEFAULT_GATE_PRESETS/resolveGatePresets
- `lib/unattended.js` MODE_PRESETS/resolveTierMode/isHumanFree；`lib/engine.d.ts`；`lib/classifier.d.ts`；`lib/shell.d.ts`；`lib/dry-run.d.ts`；`lib/session-sweep.js:70-112`；`cordis.patch.yml`

DS Bot（`E:\A05_MyFile\Code\dsh-bot\ds-bot\src\host\`）
- `local-agents/adapter.js`：`:62-63` keepCliMessage；`:66` APPROVE_TOOL；`:98-105` PTC 键注释；`:290` approvalDecisions；`:1543-1566` approvalEvidence/recordApprovalDecision/consumeApprovalDecision；`:2325-2455` tool 结果/remaining/acpHumanSteer；`:2493-2503` 渲染；`:2543-2583` settledText/promptBlocks/sendInput；`:3353-3411` wrapCall/run_code 包装；`:3569-3628` permission 分支；`:5058-5073` pickAllowOption；`:5076-5083` presetAnswer
- `local-agents/index.js`：`:107-118` presetOf；`:135-145` ownPresetOf；`:850-891` approve_agent_action；`:895+` localAgentTools 作用域注册
- `local-agents/acp.js`：`:1124-1144` permission 事件；`:3628` callOf；`:3705` describeCall；`:3721` detailText；`:1494/:1673` acpMode 调用
- `local-agents/engines.js`：`:218-236` doubao-cli/trae-cli；`:970-983` MODES/cliMode/acpMode
- `approvals.js`：`:366-370` canAutoAllowFullAccess；`:498-506` requestActionApproval；`:658` enabled；`:681-691` approval/request handler；`:738-766` localHumanOnly/reviewMode/automatic；`:1283` Object.assign(rt,…)
- `permissions.js`：`:437-470` isFullAccessSession；`:486` Object.assign
- `context-runtime.js`：`:236-247` settings.describe 用法；`telemetry.js:1027`；`tools.js:6` defineTool 导入
- `bot-tasks.js:617` 等 `snapshotEvents()` 用法；`bot-code-mode.js:96-104` effectiveModeFor
