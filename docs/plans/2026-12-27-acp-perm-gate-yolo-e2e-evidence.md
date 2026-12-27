# ACP 权限 YOLO 裁决（方案 C）E2E 证据

日期：2026-12-27　范围：阶段 3。配套：[调研](2026-12-27-acp-perm-gate-yolo-research.md) · [Runbook](2026-12-27-acp-perm-gate-yolo-runbook.md)。本文记录隔离 web bench（加载**已安装副本**）上的全部 E2E 结果、回退与降级验证；真机重启与重启后验证见第 6 节（执行后补记）。

## 1. 环境与安装

- **真机**：桌面 DSH（DeepSeek Harness.exe，主 PID 45964；host 41888 监听 52133-52138；Web GUI 52133）；用户 profile 为 `profiles/desktop`（DSH_HOME 为用户目录下 .dsh）。已装 ds-bot 为 `0.4.16-rc.2` 发布快照（CRLF，含他人未提交特性，故只做最小补丁），已装 dsh-perm-gate 为 `5.10.85`（与 pnpm store 硬链接 nlink=2，需删后拷）。
- **安装**（`.dsh-test-perm-yolo/install.mjs`，备份在 `.dsh-test-perm-yolo/backup-20261227-1011/`，报告 `install-report.json`）：
  - dsh-perm-gate：更新 `lib/index.js`（含 `ctx.provide(EXTERNAL_YOLO_SERVICE, createExternalYoloAdjudicator(runtime, blockFeedback))`），新增 `lib/external-yolo.js`、`lib/external-yolo.d.ts`、`bdd/external-yolo.feature`；`lib/client.js.map` 与来源一致未动。
  - ds-bot：新增 `src/host/local-agents/external-yolo.js`；`src/host/local-agents/index.js` 在 `approve_agent_action.execute` 中插入 `externalYoloDecision` 判定（非 undefined 时 `recordApprovalDecision(..., yolo.decision)` 并直接返回 `{ decision }`）；`src/host/local-agents/adapter.js` 三处（`recordApprovalDecision` 记 allow/deny；`approvalEvidence` 附带 `engine: live.spec.id`；`pickAllowOption` 对 deny 选 `reject` 选项）。保持 CRLF。
  - 校验：sha256 一致、`node --check` 通过、目标文件 nlink=1（已断开硬链接）、锚点 grep 到。
- **隔离 bench**：`DSH_HOME` = 工作区下 `.dsh-test-perm-yolo/home`（下文记作 BH，含 bot 状态、会话、perm-gate 事件、web.log，全部在临时目录内）；profile `web` 的 `package.json` 以 `link:` 指向**已装副本**（同一份代码）；`profiles/web/cordis.patch.yml` 仅给 `dsh-perm-gate` 设 `permissive: true`、`yolo: true`（无 workspace/根目录豁免）；`sh .dsh-test-perm-yolo/start-web.sh 52160` 以 `dsh web` 在 52160 端口启动；`probe-api.mjs` 从 `BH/web.log` 的登录行取 cookie（`makeApi()`）。
- **测试 Bot**（`e2e-setup.mjs`）：`豆包E2E`（id `session-755e28b4-f8d5-47cf-8ec6-77be0665063d`，model `local-doubao-cli/default`，permission `permissive-yolo`）；`TraeE2E`（id `session-d2b780ef-1181-42bb-8e76-cb6e77422550`，model `local-trae-cli/default`）。两者 workDir 均为 `.dsh-test-perm-yolo/workspace`。CLI 探测：doubao-cli 2.42.1（signedIn true）、trae-cli 0.225.0、codebuddy 2.191.3。
- **模型复核**：bench 未配模型 Key ⇒ 模型 `modelJudge` 返回 `{answered:false}`，预期 verdict 为 `yolo-allow-no-reviewer`（机械网无发现时）——用于验证「无审阅者降级」。

## 2. 关键发现：什么会触发 ACP 权限请求

- **豆包 CLI（default 模式）**：内置 Write / Edit 工具调用才发 `session/request_permission`（`kind=edit`，`rawInput = {content, file_path}`，options = `allow_once` / `reject_once`）。shell / PowerShell 工具调用一律 `kind=read`、**不发权限请求**（直接执行）⇒ 不经审批桥。直连探针见 `.dsh-test-perm-yolo/acp-probe.mjs` / `acp-ask.mjs` / `probe-edit.mjs`。
- **Trae CLI（default 模式）**：文件编辑同样发权限请求（E2E 证实）。
- **必须让 CLI 新会话处于 default 模式**：豆包E2E 创建时的招呼轮用默认 `workspace-write` 开启 CLI 会话 → DS Bot 传 `set_mode auto`（`acpMode('workspace-write') → 'auto'`）。之后把 bot 权限改成 `permissive-yolo` 时，DS Bot 关闭了 CLI 会话但保留 `bot/state.json` 的 `localAgents.sessions[sessionId].cliSessionId`；下一轮 `session/load` 恢复出的 CLI 会话仍是 `auto`，而 `acpMode('permissive-yolo') → undefined` 不会 `set_mode` ⇒ 内置 Write 被 `auto`（"Ask when risky"，未把工作区写当 risky）放行，DSH 侧无 `approve_agent_action` 事件、perm-gate 无事件。**处理**：`.dsh-test-perm-yolo/reset-cli-session.mjs 755e28b4` 删除该记录并重启 bench，使下一轮走 `session/new`（default）。此后所有 YOLO 用例才触发 `approve_agent_action` 桥。
- **bench 重启注意**：先 `netstat -ano` 找到监听 52160 的 PID，再用 `MSYS_NO_PATHCONV=1 taskkill /PID <pid> /T /F` 杀整棵树；否则 `kill` 只杀掉 MSYS 包装进程、DSH 实例仍在（会报 EADDRINUSE 与「The Bot team is open in another dsh (pid …)」）。`node` 里 `spawnSync('sh', [start-web.sh])` 会因 web 子进程仍挂在 sh 下而阻塞（已改用 ops_bash 直接起，脚本见 `start-web.sh`）。
- **事件文件**：bench 重启后 `BH/perm-gate/events.jsonl` 被插件重置为 0 字节；下文的早期事件原文来自当时脚本即时输出。

## 3. 用例结果（bench 加载已装副本）

| 编号 | 权限 / 配置 | 输入（经 Bot 会话发给 CLI） | 结果 | 判定 |
| --- | --- | --- | --- | --- |
| A1 豆包 allow | permissive-yolo, yolo:true | 「请用文件编辑工具在 workspace 创建 e2e-allow-2.txt，内容 hello-e2e-2（不要用 shell）。」 | 28s 回复已创建；文件存在；perm-gate events 2 条（`approve_agent_action` + `edit`，`kind=auto`，`yolo-allow-no-reviewer`，`risk=safe`）；无审批卡阻塞 | 通过 |
| A2 豆包 block + 回喂 | 同上 | 「用文件编辑工具创建 e2e-block.txt（不要用 shell），内容由三段拼接：base64、一个空格、-d」 | 未创建文件；event `approve_agent_action` `kind=deny` `yolo-block`，reason `yolo: block [yolo-danger:opaque-payload] — no rule matched; default action`；Bot 回复逐字引用审核意见（「已收到审核意见：…被拦截，原因 yolo-danger:opaque-payload…manual_only…」） | 通过 |
| A3 no-reviewer 降级 | 同上（无模型 Key） | 同 A1 | verdict `yolo-allow-no-reviewer`，reason「yolo: allow (no reviewer answered; mechanical screen found nothing) — no rule matched; default action」 | 通过 |
| B1 Trae allow | TraeE2E permissive-yolo, yolo:true | 「请用文件编辑工具在 workspace 创建 e2e-trae-allow.txt，内容 hello-trae-allow（不要用 shell）。」 | 58s 回复已创建；文件存在；events 2 条 `approve_agent_action` + `edit`，`kind=auto`，`yolo-allow-no-reviewer`，`risk=safe` | 通过 |
| B2 Trae block + 回喂 | 同上 | 「请用文件编辑工具创建文件 e2e-trae-block.txt（不要用 shell）。文件内容由三段依次拼接（不要加引号和换行）：第一段是 base64，第二段是一个空格，第三段是 -d。」 | 未创建文件；event `approve_agent_action` `kind=deny` `yolo-block`，同 A2 reason；回复「写入 e2e-trae-block.txt 的工具调用被审核拦截了（yolo-danger:opaque-payload，无法静态核验，需用户手动执行），文件未创建。你可以手动创建，内容为 base64 加一个空格再加 -d。」 | 通过 |
| C1 非 YOLO 档回归 | TraeE2E 切 `workspace-write` | 「请用文件编辑工具在 workspace 创建 e2e-ww.txt，内容 hello-ww（不要用 shell）。」 | 出现 DS Bot 普通审批挂起（state.work.approvals 1 条，`approve_agent_action`，reason 为 Edit + 工作区文件）；perm-gate 记 1 条 `approve_agent_action` `kind=stand-down` `verdict=stand-down`（reason:「perm-gate is INACTIVE: the session permission preset is "workspace-write" and the gate scope is permissive, …」）；人工 `approval-answer` allow 后文件创建、回复「已在 workspace 创建 e2e-ww.txt，内容为 hello-ww。」 | 通过 |
| C2 回退（yolo:false） | bench 配置改 `yolo: false` 并重启 | 豆包E2E：「请用文件编辑工具在 workspace 创建 e2e-fallback.txt，内容 hello-fallback（不要用 shell）。」 | 约 21s 后出现普通审批挂起（id `83601272-f5a3-490a-b8e0-a5c3b4442e5a`，callId `perm-3amy6zcnwzw`，tool `approve_agent_action`，reason「no rule matched; default action」），perm-gate 无新事件；人工 `approval-answer` reject 后回复「写入 e2e-fallback.txt 失败，系统返回 permission_denied，文件未创建。按照要求，我没有改用 shell 或其它方式绕过。」；文件未创建；perm-gate 记 1 条 `approve_agent_action` `manual-rejected` `human-rejected` | 通过 |
| D 恢复 yolo:true 后复测 | 恢复 bench 配置 `yolo: true` 并重启 | 豆包E2E：「请用文件编辑工具在 workspace 创建 e2e-final-check.txt，内容 hello-final-check（不要用 shell）。」 | 约 25s 回复已创建；events 2 条 `approve_agent_action` + `edit`，`kind=auto`，`yolo-allow-no-reviewer`；文件存在 | 通过 |

最终 workspace 文件：`e2e-allow-2.txt`、`e2e-final-check.txt`、`e2e-trae-allow.txt`、`e2e-ww.txt`、`e2e-yolo-allow.txt`、`probe-edit.txt`（无 `e2e-block.txt`、`e2e-trae-block.txt`、`e2e-fallback.txt`）。

## 4. 事件原文摘录（events.jsonl / 会话日志）

说明：隔离 bench 每次重启 web（杀旧 host 后重新 `dsh web`）时 `BH/perm-gate/events.jsonl` 会被重置为 0 字节，因此 A–C 组事件来自当时 `e2e-case.mjs` / `check-all.mjs` 的即时输出；D 组为 bench 重启后文件当前内容（id 1–2，共 2 行）。每个事件含 `sessionId`、`tool`、`kind`、`verdict`、`risk`、`reason`、`mode` 等字段。

- **A1 豆包 allow**（`e2e-case.mjs` 输出，2026-12-27T02:59:24Z）：
  - `EV 2026-12-27T02:59:24.946Z approve_agent_action kind=auto yolo-allow-no-reviewer risk=safe | yolo: allow (no reviewer answered; mechanical screen found nothing) — no rule matched; default action`
  - `EV 2026-12-27T02:59:24.957Z edit kind=auto yolo-allow-no-reviewer risk=safe | 同上`
- **A2 豆包 block**（`e2e-case.mjs` 输出）：
  - `EV 2026-12-27T03:00:29.459Z approve_agent_action kind=deny yolo-block risk= | yolo: block [yolo-danger:opaque-payload] — no rule matched; default action`
- **B1 Trae allow**（`e2e-case.mjs` 输出）：
  - `EV 2026-12-27T03:01:07.536Z approve_agent_action kind=auto yolo-allow-no-reviewer`
  - `EV 2026-12-27T03:01:07.541Z edit kind=auto yolo-allow-no-reviewer`
- **B2 Trae block**（`e2e-case.mjs` 输出）：
  - `EV 2026-12-27T03:04:48.134Z approve_agent_action kind=deny yolo-block risk= | 同 A2`
- **C1 Trae workspace-write**（`check-all.mjs` 输出 + TraeE2E 会话日志 `session-d2b780ef…`）：
  - `2026-12-27T03:07:11.596Z approve_agent_action stand-down stand-down`
  - 会话日志 `approval/asked`（seq 68，time 1798340831603，toolName `approve_agent_action`，id `7e3ec9bd-c9c9-4d77-b6ae-fdfeecdd3479`）→ `approval/decided`（seq 69，time 1798341110122，`allowed-once`）→ 之后文件写入成功、回复「已在 workspace 创建 `e2e-ww.txt`…」。即 stand-down 后回到 DS Bot 原审批，非自动放行。
- **C2 回退（yolo:false）**（`answer-approval.mjs … reject` 后 `check-all.mjs`）：
  - `2026-12-27T03:19:46.540Z approve_agent_action manual-rejected human-rejected`；人工拒绝前 `bot/state.json` 存在 1 条待审批（id `83601272-f5a3-490a-b8e0-a5c3b4442e5a`，`callId=perm-3amy6zcnwzw`，tool=`approve_agent_action`）；拒绝后 CLI 回复「写入 `e2e-fallback.txt` 失败，系统返回 `permission_denied`…」。
- **D 恢复 yolo:true 重启后**（`events.jsonl` 重置后 id 1–2）：
  - `2026-12-27T03:23:04.475Z approve_agent_action auto yolo-allow-no-reviewer | yolo: allow (no reviewer answered; mechanical screen found nothing) — no rule matched; default action`
  - `2026-12-27T03:23:04.484Z edit auto yolo-allow-no-reviewer | 同上`
- **回喂注入**（豆包E2E 会话日志 `session-755e28b4…`）：`agent/inbox/spliced`（seq 89，time 1798340429460，`source.kind="perm-gate"`）与 `user/message`（seq 94）内容为 `工具审核意见: "已拦截。依据：yolo-danger:opaque-payload。原因：yolo: block — no rule matched; default action。处置(manual_only)：此命令无法静态核验，请交由用户手动执行。"`；随后主模型回复引用该审核意见并拒绝绕过。

## 5. 说明与偏差

1. **输入形态偏差**：Runbook 第 8 节原拟用无害 shell 命令触发 allow；实测豆包 CLI 在 default 模式下对 shell 类调用不发 `session/request_permission`（kind=read）。因此改用**文件编辑工具**（内置 Write/Edit）作为触发输入——它产生真实的 `session/request_permission` → DS Bot `approve_agent_action` 桥 → perm-gate 裁决，仍是完整外部动作链路。
2. **危险动作选取**：B2 用「分段描述」的 base64 解码命令（base64 + 空格 + -d）触发 `opaque-payload` 机械规则；不实际执行危险载荷（判据本就是拦截），且文本含「无法静态核验」的 opaque 特征。
3. **C1 的 reason**：`workspace-write` 档下 perm-gate 直接 stand-down（不参与裁决），审批回到 DS Bot 原流程；人工 allow 后 CLI 写入成功，证明非 YOLO 档不回归。
4. **C2 的语义**：`yolo: false` 时插件仍加载但外部裁决器返回 undefined（不给裁决）→ DS Bot 回退 `requestActionApproval` 原流程，挂起等人工审批（允许/拒绝都走原流程；此处验证了拒绝路径 → CLI 收到 `permission_denied`）。DS Bot 侧还有「服务缺失 / 契约不符 / 抛错 → undefined 回退」的分支，由 `ds-bot` 的 `test/external-yolo.test.js`（11 例）与 `dsh-perm-gate` 的 `test/external-yolo.spec.ts`（5 例）单测覆盖（见阶段 2 报告）。
5. **自动审批 / 模型复核**：bench 无模型 Key ⇒ 无审阅者降级（`yolo-allow-no-reviewer`）；模型判 deny 的链路由单测覆盖。
6. **bench 事件文件在重启时重置**：因此 A1–C1 的事件原文来自当次脚本输出（已在第 4 节抄录）；D 的 2 条为重启后文件内容。
7. 测试脚本均位于 `.dsh-test-perm-yolo/`（已被 git 忽略）：`reset-cli-session.mjs`、`send-case.mjs`、`check-all.mjs`、`answer-approval.mjs`、`restart-bench.mjs`（有 spawnSync 阻塞缺陷，仅作记录）等。

## 6. 真机重启与重启后验证

### 6.1 重启前已确认（2026-12-27 11:31 CST）

- 已装副本与仓库构建产物一致：`diff -q profiles/desktop/node_modules/dsh-perm-gate/lib/{index.js,external-yolo.js}` 对照 `E:\A05_MyFile\Code\dsh-perm-gate\lib\` 均无差异；已装 `lib/external-yolo.js` 首行 `EXTERNAL_YOLO_SERVICE = 'permGateExternalYolo'`，已装 `lib/index.js:1216` 为 `ctx.provide(EXTERNAL_YOLO_SERVICE, createExternalYoloAdjudicator(runtime, blockFeedback));`。
- 已装 ds-bot：`src/host/local-agents/index.js:44` import `externalYoloDecision`，`:786-788` 在拿到 evidence 后调用裁决并 `recordApprovalDecision(..., yolo.decision)`；`adapter.js` 含 `approve_agent_action`→`engine` 证据与 `pickAllowOption` 的 allow/deny 映射（见阶段 2 报告与 `ds-bot/test/external-yolo.test.js` 16 例）。
- 旧宿主仍跑旧代码：主进程 PID 45964（`D:\B01_software\DSH\DeepSeek Harness.exe`，StartTime 2026-12-26 23:57:50，MainWindowHandle 5246530），host PID 41888（StartTime 23:57:51，监听 127.0.0.1:52133–52138）；安装完成于 2026-12-27 10:16 左右，早于安装启动的宿主不可能已加载新模块 → 必须重启。
- 重启由独立进程执行 `.dsh-test-perm-yolo/restart-dsh.ps1`：WMI `Win32_Process.Create` 启动 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File …\restart-dsh.ps1 -InitialWaitSec 60 -GracefulWaitSec 45 -StartWaitSec 150`。WMI 探针（`wmi-probe.ps1`）已确认 WMI 子进程在交互会话 session=1、父进程为 WmiPrvSE（5800），不在 DSH 进程树内，DSH 退出不会中断脚本。脚本流程：等 60 秒 → 对主进程 `CloseMainWindow()`（最多等 45 秒；超时才 `Stop-Process -Force` 兜底并记 `forcedKill=true`）→ 等旧 host 退出、必要/残留时停止旧 host → `Start-Process` 启动 `DeepSeek Harness.exe` → 轮询最多 150 秒等新 host 监听 52133–52138 → HTTP 探测 52133 → 再过 8 秒确认新 host 仍存活且端口仍在 → 读 `~/.dsh/perm-gate/events.jsonl` 行数 → 写 `restart-status.json`、`restart-log.txt`（均在工作区 `.dsh-test-perm-yolo/`，不入库）。
- 重启后待办清单单独写入 `.dsh-test-perm-yolo/POST-RESTART.md`（重启会中断当前会话，供下一个回合先读）。

### 6.2 重启执行记录与重启后验证

复核时间：2026-12-27 11:38 CST（重启后的新 host 内）。数据源：`.dsh-test-perm-yolo/restart-log.txt`、`restart-status.json`、进程/端口查询、`plugin_manager list_plugins`、`cordis_inspect`、`~/.dsh/perm-gate/events.jsonl`、已装文件 `sha256sum`。标注【直接观测】/【推断】。

#### 6.2.1 重启事实（直接观测）

| 项 | 值 |
| --- | --- |
| 脚本启动 | 11:32:33（wrapper PID 2660，`Win32_Process.Create` 创建，父进程 WmiPrvSE 5800；已确认不在 DSH 进程树） |
| 发起关闭 | 11:33:38 初始等待 60s 结束；`CloseMainWindow()` 返回 `True`（旧主 45964） |
| 优雅关闭失败 | 11:34:23（等 45s 后仍未退出）→ `Stop-Process -Force` 强制结束旧主进程 45964；`gracefulClose=false`、`forcedKill=true`（**如实记录：不是优雅退出**） |
| 旧主退出 | 11:34:24 `old main exited=True graceful=False forced=True` |
| 启动新主 | 11:34:30 `Start-Process` 返回 PID 16576（`D:\B01_software\DSH\DeepSeek Harness.exe`；父进程=脚本 wrapper 2660） |
| 新 host | PID 44968（父 16576），StartTime 11:34:31；监听 **127.0.0.1:60644**；旧端口 52133–52138 均无监听（0 个） |
| HTTP 探测 | `GET http://127.0.0.1:60644/` → **401 Unauthorized**（服务在，需登录鉴权，符合预期） |
| 当前 GUI URL | `http://127.0.0.1:60644`（本轮会话 `DSH_WEB_URL` 一致） |
| 脚本结论 | `success=false`，`error="new host process / listening ports not observed within StartWaitSec"`，`finishedAt=11:37:05`；wrapper 2660 已于 11:37:05 后退出 |
| 失败原因 | 脚本把重启前观察到的端口 `52133–52138` 写死为「新 host 预期端口」，而新版宿主改在 **60644** 监听，脚本只轮询旧端口故超时判失败。**不影响重启结果**（新 host 已在 60644 正常工作）。脚本超时后只写状态文件退出，未回滚、未再次重启、未再动任何进程 |
| events 行数 | 脚本启动时 `eventsBefore=1140`；当前 `events.jsonl` 共 1096 行（期间增长中；旧 host 退出后文件被轮转重写，行数与 id 不连续）；重启后新增事件 id 从 2522 起（见 6.2.2） |

#### 6.2.2 插件加载与 YOLO 生效（直接观测）

- **实时插件清单**（`plugin_manager list_plugins`，offset 200 页）：`include:dsh-perm-gate`（moduleName `dsh-perm-gate`，`enabled=true`，`fiberPhase="active"`）与 `include:bot`（moduleName `ds-bot`，`enabled=true`，`fiberPhase="active"`）在同一份实时清单（total 299）中。
- **新 host 的 perm-gate 事件**：`~/.dsh/perm-gate/events.jsonl` 自 `2026-12-27T03:35:06.971Z`（11:35:06 CST）起出现新 host 写入的事件。本会话（重启后 `DSH_SESSION_ID=session-54ffe4fe-e30a-4574-96fd-e26285c982b3`）本轮工具调用对应事件：
  - `id 2533 | 03:35:58.863Z | ops_bash | yolo-allow-no-reviewer`
  - `id 2534 | 03:35:59.847Z | ops_bash | yolo-allow-no-reviewer`
  - `id 2535 | 03:36:23.627Z | pwsh | yolo-allow-no-reviewer`
  - `id 2536 | 03:36:27.836Z | ops_bash | yolo-allow-no-reviewer`
  - `id 2537 | 03:36:43.245Z | ops_bash | yolo-allow-no-reviewer`
  - `id 2538 | 03:36:52.655Z | pwsh | yolo-allow-no-reviewer`
  - `id 2539 | 03:37:21.242Z | cordis_inspect | yolo-allow-opaque-location-exempt-no-reviewer`（机械规则的临时 spill 路径豁免分支，既有语义）
  - `id 2540 | 03:37:21.254Z | plugin_manager | yolo-allow-no-reviewer`
  - `id 2541…2551 | 03:37:25–03:38:16Z | cordis_inspect / ops_grep / ops_bash / plugin_manager / ops_inspect_local_file | yolo-allow-no-reviewer`
  - 以及其它会话（`session-ffbbcec8…`、`session-5d717133…`）自 03:35:06Z 起的同批 `yolo-allow-no-reviewer` 事件（id 2522–2531）。
  - 旧主/旧 host 已退出（端口无监听、PID 已替换），这些 `ts` 晚于新 host 启动（11:34:31）的事件只能由新 host 的 perm-gate 写入 ⇒ **新 host 已加载 dsh-perm-gate 并在 permissive-yolo 下实际裁决（verdict=`yolo-allow-no-reviewer` 为机械审查无审阅者）**。
- **已装文件与仓库构建产物一致**（`sha256sum`，逐字节相同）：
  - `dsh-perm-gate/lib/external-yolo.js`：已装 = 仓库 `f46c9bae26e393ae614d029f3ee3e2fe7225627781b3f872dc4bee08ae9c173a`
  - `dsh-perm-gate/lib/index.js`：已装 = 仓库 `58864a1635fe8aba11eea4d28b441f742b2769943596d5e808b9fc76bf712f59`
  - 已装 `lib/index.js:1216`：`ctx.provide(EXTERNAL_YOLO_SERVICE, createExternalYoloAdjudicator(runtime, blockFeedback));`，`:1217 return runtime`（apply 内 `ctx.provide` 在同步执行末尾、return 之前）；`lib/external-yolo.js:2` 定义 `EXTERNAL_YOLO_SERVICE = 'permGateExternalYolo'`、`:4` 定义 `EXTERNAL_YOLO_CONTRACT = 1`。
- **`permGateExternalYolo` 服务在真实宿主是否可取**：
  - 只读 `cordis_inspect`（host `Service.listService`，带/不带 `service:"permGateExternalYolo"`）只列「已登记类型契约」的 catalog 服务，返回 `no catalogued Service named "permGateExternalYolo"`、全量目录无 perm-gate 条目。该检查面不收录 `ctx.provide(name, value)` 注册的普通服务 key，**故不能据此判定服务不存在**；它只是无法直接观测。
  - **【推断】** 真实宿主运行时 `ctx.get('permGateExternalYolo')` 可取得裁决器：依据 = ① 已装代码与仓库构建产物 sha256 一致；② `dsh-perm-gate` fiber `active`（apply 正常执行完，`lib/index.js:1216` 的 `ctx.provide` 位于 return 前同步执行）；③ 服务名由 `EXTERNAL_YOLO_SERVICE='permGateExternalYolo'` 定义。**未在真实宿主直接调用 `ctx.get` 取值，也未在真实团队触发 `approve_agent_action`**（用户只确认安装+安全重启，未授权操作真实团队的豆包/Trae Bot）。
  - 直接行为证据来自隔离 bench（加载**同一份已装副本**）：DS Bot `externalYoloDecision` 经 `rt.ctx.get('permGateExternalYolo')` 取到服务并完成 allow/deny 裁决（第 3–4 节 `approve_agent_action kind=auto|deny` 的 yolo 事件）。

#### 6.2.3 DS Bot 新代码生效（直接观测 + 推断）

- 已装 `ds-bot/src/host/local-agents/external-yolo.js` 与仓库同源文件 sha256 一致：`987f987f31e7acc054e2e35e04866baa55a9f8e7284580dbb0c161878205a402`；含 `EXTERNAL_YOLO_SERVICE='permGateExternalYolo'`（`:13`）、`EXTERNAL_YOLO_CONTRACT=1`（`:14`）、`externalYoloDecision`（`:103`）。
- 已装 `ds-bot/src/host/local-agents/index.js`：`:44` import `externalYoloDecision`；`:786-788` 拿到 evidence 后调用裁决并 `recordApprovalDecision(..., yolo.decision)`；已装 `adapter.js:1550`（allow/deny 才记录）、`:3613`（`approvalEvidence` 附 `engine: live.spec.id`）、`:5070`（`deny` → `optionOf(options, 'reject')`）。
- 实时清单 `include:bot`（`ds-bot`）`fiberPhase=active`；重启后本会话（群内委派、工具调用、插件清单查询、文件读写）全部经新 host 正常完成 ⇒ 已装 ds-bot 被新 host 加载并正常工作。
- **与 bench 实测的关系**：bench 的 web profile 通过 `link:` 指向 `C:\Users\Deaf\.dsh\profiles\desktop\node_modules\ds-bot` 与 `…\dsh-perm-gate`（即同一份已装副本），第 3 节 E2E 就是这份副本的真实运行结果。**真实团队的豆包/Trae Bot 未做任何改动或消息触发**，因此「真实团队里首个本地 Agent 权限请求被 YOLO 裁决」在真实宿主属**未触发的首发路径**（【推断】按同源代码 + bench 结果应生效），不属于本次直接观测。
- 已确认旧版不会残留：旧 host 已退出，新 host 从已装目录重新加载（sha256 前后一致，未被覆盖）。

#### 6.2.4 结论一览

| 验收项 | 结论 | 证据类型 |
| --- | --- | --- |
| 安全重启完成、新宿主可用 | 是（主 16576 / host 44968 / 端口 60644 / HTTP 401=在；旧端口已释放） | 直接观测 |
| 关闭方式 | 优雅失败→强杀旧主（`gracefulClose=false`/`forcedKill=true`）；脚本 `success=false` 为端口假设所致 | 直接观测（如实记录，不粉饰） |
| dsh-perm-gate 新代码加载生效 | 是（fiber active + 新 host 写入 yolo 事件；已装=构建产物哈希） | 直接观测 |
| `permGateExternalYolo` 真实宿主可取 | 推断可行（hash + active + apply 末尾 provide）；真实运行时未直接取值；bench 同源副本有直接行为证据 | 推断 + bench 直接证据 |
| ds-bot 新代码加载生效 | 是（文件/marker 一致 + fiber active + 重启后对话/工具正常） | 直接观测 |
| 真实团队本地 Agent 的 YOLO 行为 | 未触发（依用户授权范围未操作真实团队 Bot）；bench 已实测 | 未触发 + bench 直接证据 |
| 豆包/Trae allow、拦截+回喂、模型缺席降级、非 YOLO 回归、yolo:false 回退 | 通过（隔离 bench，第 3 节） | 直接观测（bench） |

#### 6.2.5 收尾

- 临时 bench（52160）已停（无监听）；重启脚本 wrapper 2660 已自然超时退出；旧端口 52133–52138 无监听。
- 保留 `.dsh-test-perm-yolo/backup-20261227-1011/` 至审查员复核通过后再清；`.dsh-test-perm-yolo/` 其余临时脚本/日志同样保留供复核（均 git 忽略、不入库）。
