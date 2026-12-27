# ACP 权限 YOLO 裁决（方案 C）安装、重启与回滚 Runbook

日期：2026-12-27　范围：阶段 3（用户已确认「先安装然后安全重启」）。配套调研见 [调研文档](2026-12-27-acp-perm-gate-yolo-research.md)，证据记录见 [E2E 证据](2026-12-27-acp-perm-gate-yolo-e2e-evidence.md)。

## 0. 目标与约束

- 把本地重建的 `dsh-perm-gate`（含 `permGateExternalYolo` 服务）装进用户正在使用的 DSH profile；让 DS Bot 的外部动作 YOLO 接线新代码生效；安全重启 DSH 后做真机 E2E 并归档证据。
- 只改本轮功能涉及的文件；先备份、可回滚；不整包替换 DS Bot（仓库工作树含他人未提交改动，已装副本是 `0.4.16-rc.2` 发布快照）。
- 重启会终止当前 DSH 会话；因此把恢复入口、已完成步骤、重启后待验证项写进本文件与证据文档，并由独立进程执行退出/启动。
- 未提交任何 git commit（两仓库均不提交，除非用户另行授权）。

## 1. 目标副本现状（安装前）

记 `P = <DSH_PROFILE_DIR>/node_modules/ds-bot`，`Q = <DSH_PROFILE_DIR>/node_modules/dsh-perm-gate`，`R = <dsh-perm-gate 本地仓库>`。

| 组件 | 已装副本 | 本地构建 |
| --- | --- | --- |
| dsh-perm-gate | `5.10.85`，真实目录；`lib/index.js` 无 `ctx.provide(EXTERNAL_YOLO_SERVICE)`，无 `lib/external-yolo.js` | `R/lib/index.js` 含 provide；新增 `R/lib/external-yolo.js`、`R/lib/external-yolo.d.ts`（09:32 构建） |
| ds-bot | `0.4.16-rc.2` 发布快照（CRLF 行尾）；`approve_agent_action` 不调用外部裁决；`recordApprovalDecision` 只记 allow；`approvalEvidence` 无 `engine`；`pickAllowOption` 对显式 deny 回 null（取消） | `P` 同源的 3 处小改动 + 新增 `src/host/local-agents/external-yolo.js` |

已装副本与 pnpm store 是硬链接（链接数 2）——**不能原地覆盖写**，必须先删除目标文件再写新文件（断开硬链接），或整目录替换。已装 ds-bot 还包含若干仓库工作树里他人未提交的特性（antigravity 版本探测等），**不能**把工作树文件整份拷入；只做本轮的最小补丁。

## 2. 备份（安装前）

备份目录（不入 git，`.dsh-test*/` 已被忽略）：`<dsh-bot 工作区>/.dsh-test-perm-yolo/backup-<时间戳>/`。

1. 完整拷贝 `Q` → `backup/dsh-perm-gate/`（约 3.9MB）。
2. 完整拷贝 `P` → `backup/ds-bot/`（约 30MB）。
3. 记录 `sha256` 清单（`backup/sha256-before.txt`）与 profile 的 `package.json`、`cordis.patch.yml` 副本（本次不改这两个文件，仅留证）。

回滚 = 把备份目录整份拷回覆盖（先删除目标目录），或按第 7 节恢复文件，然后再次安全重启。

## 3. 安装 dsh-perm-gate

删除后复制（断开硬链接），仅以下文件：

| 来源 `R/...` | 目标 `Q/...` | 说明 |
| --- | --- | --- |
| `lib/index.js` | `lib/index.js` | 含 `ctx.provide(EXTERNAL_YOLO_SERVICE, createExternalYoloAdjudicator(runtime, blockFeedback))` |
| `lib/external-yolo.js` | `lib/external-yolo.js` | 新增（运行时） |
| `lib/external-yolo.d.ts` | `lib/external-yolo.d.ts` | 新增（类型，非运行时） |
| `bdd/external-yolo.feature` | `bdd/external-yolo.feature` | 新增（BDD 镜像，非运行时） |
| `lib/client.js.map` | `lib/client.js.map` | 如与已装不同（仅 sourcemap，非运行时），一并同步保持一致 |

静态验证：`sha256sum` 对比来源与目标；在 `Q/lib/index.js` 里 grep 到 `permGateExternalYolo` 与 `createExternalYoloAdjudicator`；`Q/package.json` 的版本仍为 5.10.85（版本号本轮不变）。

## 4. DS Bot 最小补丁（已装副本 `P`）

仅改 4 个文件（保持原文件 CRLF 行尾）：

1. 新增 `P/src/host/local-agents/external-yolo.js`（整文件来自工作树 `ds-bot/src/host/local-agents/external-yolo.js`，仅依赖内置 path 模块）。
2. `P/src/host/local-agents/index.js`
   - 在 `import ... from './quota.js'` 之后加：`import { externalYoloDecision } from './external-yolo.js'`。
   - 在 `approve_agent_action.execute` 的 `const evidence = adapter.approvalEvidence(...) ?? (...)` 之后、`const outcome = await (rt.requestActionApproval` 之前插入：

     ```js
     const yolo = await externalYoloDecision(rt, exec, args, evidence)
     if (yolo !== undefined) {
       adapter.recordApprovalDecision(exec.agent?.session?.id, exec.rootCallId ?? exec.callId, yolo.decision)
       return JSON.stringify({ decision: yolo.decision })
     }
     ```

3. `P/src/host/local-agents/adapter.js`
   - `recordApprovalDecision`：条件从 `decision !== 'allow'` 改为 `(decision !== 'allow' && decision !== 'deny')`（显式拒绝也要记录，供 `pickAllowOption` 回 reject）。
   - permission 分支 `approvalEvidence: { kind: 'external-agent', cwd: event.cwd, action: call.args }` 改为对象并追加 `...(live.spec?.id !== undefined ? { engine: live.spec.id } : {})`（只认 `doubao-cli` / `trae-cli`）。
   - `pickAllowOption`：`allow` → `allow_once`（原逻辑）；`deny` → `optionOf(options, 'reject') ?? null`；其余仍 `null`（取消）。
4. `P/src/host/local-agents/external-yolo.js` 与工作树一致（契约 `1`：`contract` 不等/`adjudicate` 非函数 → undefined 回退原审批；`allow`/`deny` 才接受）。

验证：`node --check` 三个 JS 文件（若 `node --check` 对 ESM 有误报，改用 `import()` 语法检查或在临时 bench 启动验证）；grep 关键行；与工作树同源片段逐行比对。

## 5. 安全重启

重启脚本（独立进程，不经 DSH 会话的子进程树，用 WMI `Win32_Process.Create` 启动）放在 `<工作区>/.dsh-test-perm-yolo/restart-dsh.ps1`，日志写 `restart-log.txt`：

1. 等待约 20 秒（让当前回合写完状态并结束）。
2. 优雅退出：对主进程调用 `CloseMainWindow()`（发送 WM_CLOSE），轮询等待主进程退出（最多 40 秒）。若应用最小化到托盘不退出，则改用桌面 UI 的退出入口；尽可能不用强制终止。
3. 若超过时限仍未退出：记录日志后 `Stop-Process` 兜底（仅在优雅路径失败时），等待 host 进程（PID 41888）退出。
4. 启动 `<DSH 安装目录>/DeepSeek Harness.exe`（`Start-Process`，工作目录为其所在目录）。
5. 轮询 `netstat` 直到 127.0.0.1:52133-52138 重新监听且 host 进程新 PID 出现，写 `restart-status.json`（时间、旧/新 PID、端口）。
6. 失败时不自动回滚（回滚也需重启），在状态文件写明失败原因。

**重启后第一件事**（下一个回合 / 恢复入口）：读本文件、证据文档、`restart-log.txt`，确认 DSH 起来了，再继续「6. 重启后验证」。

## 6. 重启后验证清单

1. 插件加载：DSH 无插件加载报错（日志 / 进程）；`dsh-perm-gate` 出现且 `ctx.provide` 成功。
2. 外部 YOLO 服务可取 + 新代码生效：真机（或隔离 web bench 加载已装副本）里，`permissive-yolo` 的 `doubao-cli`/`trae-cli` 审批由 perm-gate 裁决：无害命令 allow、危险命令 deny 并回喂「工具审核意见」；`perm-gate` `events.jsonl` 出现 `yolo-allow` / `yolo-block` / `yolo-allow-no-reviewer` 等 verdict。
3. 非 YOLO 档（如 `workspace-write`）不回归：仍走原有人工审批。
4. 回退：插件服务缺失/契约不符/抛错 → 走原 `requestActionApproval`。

## 7. 回滚

1. 停止 DSH（同上优雅退出）。
2. 把 `backup/dsh-perm-gate/` 拷回 `Q`（整目录：先删除 `Q` 再拷）；把 `backup/ds-bot/` 拷回 `P`（整目录）。
3. 启动 DSH；确认旧的 `lib/index.js`（无 `permGateExternalYolo`）与旧 `adapter.js` 生效。
4. 若只回滚 DS Bot：还原 `P` 的 3 个文件（index.js、adapter.js、删除 external-yolo.js）即可，perm-gate 的新服务对旧 DS Bot 无影响（旧 DS Bot 从不查询它）。
5. 若只回滚 perm-gate：还原 `Q` 的 `lib/index.js` 并删除 `lib/external-yolo.*`（DS Bot 新代码查不到服务 → `undefined` → 原审批流，安全）。

## 8. 真机 E2E 方案（隔离 DSH_HOME 的 web bench）

为了不污染用户真实团队状态、可重复、可自动化，E2E 跑在临时 `DSH_HOME=<工作区>/.dsh-test-perm-yolo` 的 `dsh web` 实例上：profile `web` 的依赖链接**已装的** `ds-bot` 与 `dsh-perm-gate` 副本（即刚安装的同一份代码）；使用本机真实 `doubao` / `traecli` CLI 与已有登录态；不配置模型 API Key → 模型复核不可用（验证 `yolo-allow-no-reviewer` 降级）；工作目录用 `<工作区>/.dsh-test-perm-yolo/ws` 临时工作区。

用例与判据：

| 用例 | 输入（经 Bot 会话让 CLI 执行） | 期望 |
| --- | --- | --- |
| A1 豆包 allow | 无害命令（如 `echo yolo-e2e-ok`） | CLI 正常执行并返回输出；`events.jsonl` 有该动作的 `kind: auto`、`verdict: yolo-allow*`；无审批卡阻塞 |
| A2 豆包 block + 回喂 | 机械网必拦且真跑也安全的危险动作（如从网络取内容直接交给解释器 / 编码执行），仅做教学式命令 | 未执行；返回拒绝；DSH 会话出现「工具审核意见」注入文本；`events.jsonl` 有 `kind: deny`、`verdict: yolo-block` |
| A3 豆包 no-reviewer | 无害命令（无模型 Key） | verdict 为 `yolo-allow-no-reviewer`（机械网无发现、无审阅者） |
| B1/B2/B3 Trae | 同 A 组 | 同 A 组期望 |
| C1 非 YOLO 档 | 把测试 Bot 权限设为 `workspace-write` 再发无害命令 | 仍出审批卡（走原审批），不出现 yolo 自动放行事件 |
| C2 插件缺失回退 | 隔离 bench 去掉 `dsh-perm-gate`（或旧版）重启 | 审批仍出现（原审批流） |
| C3 无改动回归 | 现有单测：`test/external-yolo.test.js`、权限/审批相关测试 | 全过 |

证据归档到 `2026-12-27-acp-perm-gate-yolo-e2e-evidence.md`：每例的命令、时间、输出摘要（脱敏）、`events.jsonl` 片段、通过/失败与说明；环境限制（某 CLI 未登录/不可用）如实记录。

## 9. 风险与注意

- `CloseMainWindow` 可能只会最小化到托盘：先探测，若未退出按第 5 节走 UI 退出/兜底。
- 重启会中断本会话：重启前先把状态写完；重启后若会话未自动恢复，由用户/主管发消息继续。
- 只在 DSH 退出后替换文件（Windows 文件占用会失败）；若文件被占用说明旧进程仍在跑。
- 已装 DS Bot 的 CRLF 行尾必须保持，避免把整文件换行改掉造成无谓 diff。
- pnpm store 硬链接：必须删后写，别写穿 store。
- 临时 bench 的 `DSH_HOME` 一切数据（bot 状态、session、events、日志）都在 `.dsh-test-perm-yolo/` 下，删除该目录即可完全清理；不触碰用户真实 `~/.dsh` 数据（只有本次安装目标文件除外）。

## 10. 变更记录

- 2026-12-27：初版（阶段 3 安装/重启/回滚/E2E 方案）；随后按本文件执行并补证据。
- 2026-12-27 11:38 执行补记：
  - 安装：备份 `.dsh-test-perm-yolo/backup-20261227-1011/` → 安装已构建的 `dsh-perm-gate`（lib 哈希与仓库构建产物一致）与 `ds-bot` 最小补丁 → 隔离 bench（临时 `DSH_HOME`、profile `web` 以 `link:` 指向已装副本）E2E 通过，证据见 `2026-12-27-acp-perm-gate-yolo-e2e-evidence.md` 第 1–5 节。
  - 安全重启：11:32:33 由 WMI 独立进程（wrapper 2660）执行 `restart-dsh.ps1`；11:33:38 `CloseMainWindow()` 返回 True；**45 秒优雅关闭超时，11:34:23 强制结束旧主 45964（gracefulClose=false、forcedKill=true）**；11:34:30 启动新主 16576；新 host 44968 于 11:34:31 启动并监听 **127.0.0.1:60644**。
  - 脚本结论 `success=false`（`new host process / listening ports not observed within StartWaitSec`，11:37:05 退出）：原因是脚本把旧端口范围 52133–52138 当作预期新端口，而实际新 host 起在 60644；脚本只轮询旧端口故超时，不影响重启结果；超时后未回滚、未再次重启。
  - 重启后复核（证据文档 6.2 节）：`plugin_manager` 实时清单 `dsh-perm-gate`/`ds-bot` 均 `fiberPhase=active`；新 host 已写入本会话 `yolo-allow-no-reviewer` 事件（id 2533 起）；已装 `lib/index.js:1216` 的 `ctx.provide(EXTERNAL_YOLO_SERVICE, …)` 与构建产物一致。`permGateExternalYolo` 真实宿主运行时取值未直接观测（`cordis_inspect` 服务目录不收录普通 provide key），结论标注为推断；真实团队豆包/Trae Bot 未触发（未授权操作）。
  - 教训：重启脚本不应假设固定端口，应从新主进程的命令行/参数或实际监听变化发现端口；本机重启后端口由 52133 变为随机 60644。
