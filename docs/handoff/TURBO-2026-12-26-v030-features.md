# `v0.3.0` 特性落地交接报告（`auto/turbo-v030-features`）

- **日期**：2026-12-26
- **状态**：DONE（3 大核心特性已在隔离 Worktree 分支落地并通过全量自动化门禁与生产构建；严格未执行 `git push`）
- **分支与基线**：`auto/turbo-v030-features`（基于 Gen 1 `dff33ab`）
- **关联提案**：[20-v0.3.0-下一代演进提案与技术预研.md](../specs/20-v0.3.0-下一代演进提案与技术预研.md) · [Gen 1 夜间审计交接](OVERNIGHT-2026-12-26-v03-audit-and-proposal.md)

---

## 1. 精选落地特性清单（共 3 项核心交付）

在零 SQLite Schema 迁移（`Database.ts` 零改动）、零新第三方依赖（`package.json` 零改动）、零业务仓临时文件与核心层零 `electron` 依赖前提下，完整交付了 `v0.3.0` 提案中杠杆最高、互为闭环的 3 项能力：

### 特性 1：Phase 0 架构治理二期（MCP 处理器模块化、`PatchbayCore` 瘦身与 FTS5 WAL 回收）
- **宿主 MCP 模块化**：将原 2,045 行的 `PatchbayHostMcpServer.ts` 拆分为 4 个高内聚模块（`src/core/mcp/handlers/mcpHandlerContext.ts`、`sessionTools.ts`、`workspaceGroupTools.ts`、`reviewAndStatusTools.ts`），主类收敛至 **606 行**，100% 保持既有 15 工具契约与安全校验。
- **`PatchbayCore` 瘦身**：抽取 `src/core/services/patchbayCoreHelpers.ts`（模型思考档合并、子 Agent 聚合与双引擎配额拉取），在后续新增 10 个公共方法后 `PatchbayCore.ts` 仍从 1,777 行净收敛至 **1,736 行**（安全低于 1,760 / 1,800 行门禁）。
- **FTS5 WAL 回收治理**：`SessionFtsIndexService` 新增 `checkpointWal(mode)` 与 `getWalCheckpointCount()`，在完整 reconcile 收口及累计 32 次增量刷盘后自动执行非阻塞 `PRAGMA wal_checkpoint(PASSIVE)`，防止长程运行 `search-index.db-wal` 持续膨胀。
- **测试**：[tests/v03-phase0-architecture-and-wal.test.ts](../../tests/v03-phase0-architecture-and-wal.test.ts)。

### 特性 2：多会话自主编排可观测拓扑、聚合审阅台与子树级联止损（Phase 1 旗舰主线）
- **零迁移派发溯源元数据**：扩展私有 `sessions/<id>/meta.json`（`SessionMessageStore.ts`），无损记录 `dispatchedBySessionId`、`dispatchKind`（`mcp-create` / `mcp-fork` / `switch-engine` / `manual-fork` / `runbook`）、`orchestrationRootId`、`runbookRunId`、`runbookStepId` 与 `dispatchedAt`；自动由宿主 MCP `create_session` / `fork_session`、`HandoffPackService` 切换/分叉与 Runbook 引擎写入，并对历史会话平滑回退至 `sessions.parent_session_id`。
- **聚合观测与止损核心**：新增纯 Node.js `src/core/orchestration/OrchestrationTopologyService.ts`：
  - `getOrchestrationTree(sessionId)`：以防环 `visited` 集合、最大深度 8 层 / 最大 64 节点上限聚合整棵编排树（节点状态灯、引擎/模式、Worktree 分支与 `mergeStatus`、已结算 + 进行中 Token 与 Context 占比、跨会话 `aggregatedDiffs` 与 `aggregatedApprovals`）；
  - `listActiveOrchestrationTrees(options)`：按紧急度（待审批 > 运行中 > 报错 > 最近活跃）列出活跃及近 24 小时多会话编排树；
  - `abortOrchestrationSubtree(rootSessionId)`：严格仅中止目标子树内的活跃回合（绝不波及祖先或兄弟分支、绝不删会话或 Worktree）。
- **全栈接线与安全边界**：打通 `shared/types.ts`、`shared/transport.ts`、`PatchbayCore`、`registerIpc.ts`、`ElectronIpcTransport`、`WebSocketTransport`、`RemotePolicyGuard`（`getOrchestrationTree`/`listActiveOrchestrationTrees` 为 L0，`abortOrchestrationSubtree` 为 L1）及 `LocalGatewayServer`（远端 `getOrchestrationTree` 自动剔除敏感路径 `aggregatedDiffs`）；宿主 MCP `get_session_review` 在保持 15 工具不变前提下追加紧凑 `orchestration` 摘要。
- **懒加载前端指挥台**：`src/renderer/components/orchestration/OrchestrationTopologyModal.tsx`（`React.lazy` 独立 chunk **13.91 kB**，顶部 `TitleBar` 入口），支持拓扑树直跳会话、聚合待审 Diff 一键跳右栏 CM6 内联审阅、聚合审批队列与二次确认一键止损（根节点与子节点均含「取消」按钮且中止中禁用全部止损触发器）。
- **测试**：[tests/v03-orchestration-topology.test.ts](../../tests/v03-orchestration-topology.test.ts)。

### 特性 3：本地结构化 Runbook 编排引擎、安全熔断与模板工作台（Phase 2）
- **私有隔离存储**：新增 `%APPDATA%\patchbay\workflows\<id>.json`（模板）与 `%APPDATA%\patchbay\runbook-runs.json`（近 200 次运行环形记录，冷启动自动将崩溃遗留的 `running` 恢复为 `interrupted`），严禁写入业务仓库。
- **内置模板与硬安全护栏**（`src/core/orchestration/builtinRunbooks.ts` & `RunbookService.ts`）：
  - 内置 3 套不可删除模板：「隔离 Worktree 深度审计与加固」「双引擎变更交叉审阅」「构建与测试健康巡检」，支持克隆、新建与删除自定义模板（严格校验 ID 防止路径穿越与 Windows 保留文件名 `CON`/`NUL`/`COM1` 等）；
  - 硬安全红线：`forbidRemoteGitWrite: true` 恒注入每步指令；`main-read-only` 策略强制把全部步骤钳制为 `read-only`；Runbook 永不允许 `turbo` 模式；`create-isolated` 强制要求 Git 仓库并预先创建隔离 Worktree 绑定全流程步骤；
  - 跨步自动经 `HandoffStore` 在会话私有 `handoff/` 目录落盘摘要并插值传入下一步；
  - 支持白名单确定性后置检查预设（`typecheck` / `lint` / `test-run` / `gateway-contract`，走 `runBoundedCommand` 且无任意 Shell 注入）与 `maxDurationMs` / `maxTotalTokens` 双重预算熔断；
  - 每步自动写入 `dispatchKind: 'runbook'` 溯源，实时接入特性 2 编排拓扑台。
- **远端策略分级**：`listRunbooks`/`listRunbookRuns`/`getRunbookRun` 为 L0 只读，`cancelRunbookRun` 为 L1 紧急止损，`saveRunbook`/`deleteRunbook`/`startRunbookRun` 为 L3 主机独占拒绝。
- **懒加载前端工作台**：`src/renderer/components/orchestration/RunbookCenterModal.tsx`（`React.lazy` 独立 chunk **22.28 kB**，顶部 `TitleBar` 入口），支持模板库浏览/克隆/编辑、复用已有隔离 Worktree 选单、运行记录步骤时间线、一键「在拓扑台查看」联动及紧急中止；双主题样式表 `src/renderer/styles/12-orchestration-runbooks.css` 已纳入 `src/renderer/styles.css` 级联清单并通过全仓令牌与无重复选择器校验。
- **测试**：[tests/v03-runbook-engine.test.ts](../../tests/v03-runbook-engine.test.ts)（含真实临时 Git 仓库隔离 Worktree 集成测试、门禁失败、Token/时长预算熔断、实时取消与冷启动恢复）。

---

## 2. 深度复核与边界加固记录（第 2 轮实证修复）

在完成首轮落地后，针对 Windows 真实子进程路径、并发竞态、远端脱敏与前端状态闭环执行了破坏性复核并修复以下确定性缺陷：

1. **Windows 真实 `npm.cmd` 后置门禁修复与进程树回收等待**（`src/core/utils/resolveExecutable.ts`、`src/core/utils/runBoundedCommand.ts`）：
   - `resolveExecutable.ts` 补齐官方 Windows Node.js 间接变量启动器（`SET "<VAR>=%~dp0\...\*.js"` + `"%NODE_EXE%" "%<VAR>%" %*`）安全解析，使 `defaultRunCheckCommand` 调用 `npm run typecheck/lint/test:run/check:gateway-contract` 在 Windows 实机可直接以 `node.exe`（`shell: false`）执行，仍严拒任意 `.cmd` 批处理与目录穿越；
   - `runBoundedCommand.ts` 修复 `abort`/`timeout` 期间 `child.on('close')` 抢先于 `terminateProcessTree`（`taskkill /T /F`）完成结算的竞态，杜绝取消运行中门禁后立即清理工作区目录时触发 Windows `EPERM`/`EBUSY`。
2. **Runbook 外部止损、时长看门狗与异常状态收敛**（`src/core/orchestration/RunbookService.ts`、`src/core/orchestration/builtinRunbooks.ts`、`src/core/services/PatchbayCore.ts`）：
   - 同步打通 `abortOrchestrationSubtree`、`abortTurn`、`forceStopSession` 与 `turn.completed` 中止信号到 `RunbookService`，杜绝外部停止步骤回合后 Runbook 误判成功并继续拉起下一步；
   - 为 `maxDurationMs` 增加真实运行中超时看门狗定时器（并按剩余预算裁剪门禁子进程超时），超预算时主动中止卡死步骤并准确落态为 `budget-exceeded`；
   - 外层异常捕获补齐 `activeStepIndex` 收敛与会话被删除检测，杜绝异常后步骤永久滞留 `running` / `pending`；
   - `sanitizeCustomRunbookId` 封堵带扩展名的 Windows 保留设备名（如 `con.v1`、`nul.audit`）；`safeStepId` 清理 `..` 与首尾点号防止运行期写交接文档触发 `HandoffStore` 拒绝；补齐 `isDeletingProject`/`isWorktreeRemoving` 启动锁、`create-isolated` 随机后缀防同毫秒冲突、`persistRuns` 活跃运行防驱逐及 `runTtlCleanup` 活跃会话保护。
3. **编排拓扑远端计数脱敏一致性与列表预过滤**（`src/core/orchestration/OrchestrationTopologyService.ts`、`src/core/gateway/LocalGatewayServer.ts`）：
   - 远端 `getOrchestrationTree` 与 `listActiveOrchestrationTrees` 统一在聚合计数前按 `isLexicallySensitiveRemoteRelPath` 剔除敏感路径，消除 `summary.totalChangedFiles` / `node.changedFilesCount` 与 `aggregatedDiffs` 不一致及敏感改动计数泄漏；
   - `listActiveOrchestrationTrees` 增加纯内存前置过滤，跳过已过期或全归档历史树，避免无谓的 `listSessionDiffs` 与 `listWorktrees` I/O。
4. **双弹窗交互与令牌修复**（`OrchestrationTopologyModal.tsx`、`RunbookCenterModal.tsx`、`runbookViewHelpers.ts`）：
   - `OrchestrationTopologyModal` 修复「内联审阅」打开 Worktree Diff 时未同步 `setSelectedWorktree` 与 `worktreePath` 的问题，消除 `selectedRootId` 进入 `refreshAll` 依赖导致的重复拉取，增加活跃树低频静默轮询，并补齐子节点行「确认中止子树」旁缺失的「取消」按钮；
   - `RunbookCenterModal` 修复删步再加步产生重复 `stepId` 的缺陷（`allocateNextRunbookStepId`）、补齐自定义模板「编辑」入口（`buildEditRunbookDraft`）与时长/Token 熔断表单项、修复刷新重置 `strategyOverride` 缺陷、替换未定义变量 `--text-muted` 为 `--text-2`，并补齐 `requestSeqRef` 防乱序与运行中自动刷新。
5. **独立复核第 3 轮根因治理**（`processTree.ts`、`runBoundedCommand.ts`、`RunbookService.ts`、`02-人工实机核验清单.md`）：
   - **根治 Windows `npm` 中途取消 `EPERM` 句柄竞态**：实测定位到 `taskkill /PID <pid> /T /F` 在 `npm -> cmd.exe -> node.exe` 创建窗口期存在 TOCTOU 漏杀（`cmd.exe` 刚拉起 `node.exe` 即被终止，`node.exe` 成为孤儿继续占用管道与 `cwd`）。在 `runBoundedCommand.ts` 增加真实子进程 `child.on('close')` 管道 EOF 等待、`terminating` 防重入锁与仅在 Windows 逃逸兜底触发的 `PATCHBAY_CMD_TREE_ID` 标记；在 `processTree.ts` 新增 `parseTaskkillKilledPids`（纯 ASCII `PID` 图可达解析，严排自身 PID/PPID）与 `sweepWindowsOrphanDescendants`（PPID 传递清扫 + 严格 NUL 分隔 PEB 精确环境项匹配），正常中止零额外开销，命中逃逸窗口时 100% 回收孤儿孙进程并立即释放 `cwd`；
   - **修复 `RunbookService` 根会话被删后止损回退与 200 条历史驱逐顺序**：抽取 `abortActiveRunSessions`，在 `cancelRunbookRun` 与 `deadlineTimer` 中遍历根会话、当前步骤会话与历史步骤会话并逐级回退（`abortOrchestrationSubtree` 抛 `Session not found` 时继续对当前步骤调用 `abortOrchestrationSubtree` 覆盖其派生的子会话，仍失败再回退 `abortTurn`）；调整 `startRunbookRun` 为先 `activeRuns.set(runId, control)` 再 `persistRuns()`，杜绝满 200 条历史叠加时钟回拨时误驱逐新启动运行；
   - **文档闭环对齐**：已在 [02-人工实机核验清单.md](../roadmap/02-人工实机核验清单.md) 登记 `M-V03.1` 并同步更新 [Roadmap.md](../Roadmap.md) 待核验计数（桌面抽检 `4 → 5` 项、总待核验 `8 → 9` 项）。
6. **独立对抗复核第 4 轮边界根治**（`runBoundedCommand.ts`、`processTree.ts`、`RunbookService.ts`、`PatchbayCore.ts`、`OrchestrationTopologyModal.tsx`）：
   - **修复 `runBoundedCommand` `abortForOverflow` 提前销毁管道导致 Windows 死桥孤儿孙进程逃逸的 `EPERM` 缺陷**：不再于进程树清理前调用 `child.stdout?.destroy()` / `child.stderr?.destroy()`（移至 `finish()` 收尾），确保超限中止时 `child.on('close')` 真实反映继承管道的孤儿孙进程并触发 Tier 1/Tier 2 回收；同步做大小写不敏感 `PATCHBAY_CMD_TREE_ID` 注入归一化；
   - **修复 `sweepWindowsOrphanDescendants` 多轮清扫提前跳出缺陷**：分离 `$walkedSeeds` 与 `$liveTargets`，每轮对仍存活的目标进程重发 `Stop-Process -Force` 直至全部退出，并对齐 `Encoding.Unicode.GetString` 偶数字节长度与 `PID[:=]` 分隔解析；
   - **修复 `PatchbayCore.dispose()` 与 `restoreBackupArchive()` 活跃 Runbook 竞态**：为 `RunbookService` 增加 `waitForIdle()` 与 `hasActiveRuns()`，`PatchbayCore.dispose()` 在关闭 SQLite 前等待活跃 Runbook（含真实 `npm` 门禁子进程树）彻底收尾退出，消除关机/测试清理 `EPERM`；`restoreBackupArchive()` 拒绝在活跃 Runbook（含后置门禁）期间热还原；`abortActiveRunSessions` 增加单飞合并防止看门狗与手动取消并发重复风暴；
   - **补齐 `OrchestrationTopologyModal` 中止态触发器禁用与真实 Electron Chromium DOM 点击回归**：中止进行中同步禁用「一键止损」与「止损子树」按钮，并在 `tests/v03-modals-ssr-and-interactions.test.ts` 中新增无头 Electron Chromium 实测点击「止损子树 → 取消 → 确认中止子树」完整交互闭环。
7. **Codex 异构只读深度复核全量闭环（3 项 P0 + 11 项 P1 + 5 项 P2 全部采纳并根治）**：
   - **P0-1（消除 Windows PID 复用误杀风险）**：`processTree.ts` 的 `sweepWindowsOrphanDescendants` 改为强制要求 128-bit 随机 `PATCHBAY_CMD_TREE_ID` 在存活进程 PEB 中精确验证，并以 `(ProcessId, CreationDate.Ticks)` 绑定进程实例（绝不凭已退出裸 PID 强杀或沿死亡父 PID 扩散）；`runBoundedCommand.ts` 监听 `exit` 并在 `childExited === true` 后跳过 `taskkill /PID`。
   - **P0-2（`main-read-only` 严禁在主仓运行项目脚本门禁）**：`builtinRunbooks.ts` 新增 `clampRunbookPostCheckPreset` 在 `main-read-only` 下将模板保存与运行期 `postCheckPreset` 统一钳制为 `'none'`（内置健康巡检同步调整为纯只读无脚本门禁），`RunbookService.ts` 为隔离门禁子进程注入最小化脱敏白名单环境 `buildSanitizedCheckEnv()`（剥离 `TOKEN`/`SECRET`/`KEY`/`COOKIE`/`PASSWORD` 等宿主凭证）。
   - **P0-3（运行期权限上限不变量）**：`RunbookService` 维护 `activeStepModeCeilings` 并经 `TurnExecutionService.getSessionModeCeiling` 锁定运行中步骤，阻止 `setSessionMode` 或异步基线采集期间越权提升至高于 `effectiveMode`（含 `turbo`）的模式。
   - **P1-1 ~ P1-11（控制/生命周期/契约全面收口）**：分离 `OrchestrationTopologyService` 控制遍历（全树无截断）与展示遍历（上限提至 12 层并保留 `focusSessionId` 与隐藏活跃计数）；区分单回合 `notifyExternalTurnAbort` 与子树 `notifyExternalSubtreeAbort`；接入 `deleteSession`/`deleteProject` 生命周期中止与写交接前复检防孤儿目录重建；`removeWorktree`/`relocateProject` 接入 `isWorktreeInUse`/`isProjectInUse` 覆盖门禁期；结算 Token 后立即执行预算判定（含单步/末步）；步骤终态采用 `idle`/`completed-unread` 白名单拦截 `waiting-input`；门禁 `cwd` 复用 `resolveSessionWorkRoot` 支持 Monorepo 子目录；`existing-worktree` 后端拒主仓/bare 且前端补齐隔离 Worktree 选单；`restoreBackupArchive` 与 `startRunbookRun` 建立双向互斥与 `startingReservations`；补齐 `RunbookService.forceCleanupSync()`、`getActiveTaskSummary()` 非重复计入及 3.5s 退出预算对齐；`WebSocketTransport` 省略 `undefined` 可选参数且 `RemotePolicyGuard` 兼容 `[null]`。
   - **P2-1 ~ P2-5（观测一致性、轮询与容错）**：`OrchestrationTopologyService` 对单树与多树候选统一同步原子快照 `inFlight` + `settled` 用量防重算、按轻量信号先截断 `limit` 再做异步 Diff 聚合、支持 `includeDiffs: false` 供 MCP 跳过全树 Diff；双弹窗拆离 `foregroundSeqRef` / `dataSeqRef` / `silentInFlightRef` 防静默轮询永久锁死 `loading`；`persistRuns` 仅对已结束历史做 200 条截断并新增 `MAX_CONCURRENT_RUNBOOKS = 16`；MCP `create_session`/`fork_session` 溯源写入异常降级为 `warning` 不中断后续通知与派单。

---

## 3. 全量实证验证记录

执行全仓门禁与构建命令：`npm run typecheck && npm run lint && npm run check:gateway-contract && npm run test:run && npm run build` — **全部通过（退出码 `0`）**：

- `npm run typecheck`（`tsconfig.node.json` + `tsconfig.web.json` + `tsconfig.test.json`）：通过（0 errors）
- `npm run lint`（`eslint src tests`）：通过（0 errors, 0 warnings）
- `npm run check:gateway-contract`：`Gateway contract v1 check passed (7 fixtures, sha256=b5babf4b4940...)`
- `npm run test:run`：**`169 passed (169)`** 测试文件、**`1704 passed | 2 skipped (1706)`** 用例（2 项 skipped 为需 `PATCHBAY_LIVE_CLI_SMOKE=1` 的实机 CLI 冒烟；已覆盖本轮 Codex 复核全部 19 项 P0/P1/P2 回归用例、真实 Electron Chromium DOM 点击测试与 Windows 中文/空格路径真实 `npm` 进程树清理）
- `npm run build`（`electron-vite build`）：通过
- **协同执行记录**：
  - 第 1 轮异构只读初审：`codex`（`read-only`，`high` 档位，耗时 `399.19s`，退出码 `0`），针对 `dff33ab..b43af7b` 输出 3 项 P0、11 项 P1、5 项 P2 发现；主控逐条对照真实源码核验全部属实并在 `be0ef8f`、`643618c`、`783c558` 全量修复与补测。
  - 第 2 轮定界复核：`codex`（`read-only`，`medium` 档位，耗时 `4.75s`，退出码 `1`，触发 Codex Plus 配额限流），依 `AGENTS.md` 规定禁重试并由主控兜底完成 `b43af7b..HEAD` 逐项定界复核（额外发现并修复 `listActiveOrchestrationTrees` 多树场景 `settledUsageCache` 同步预快照缺口）。

### 工程红线实测快照
| 校验项 | 实测结果 | 门禁 |
|---|---|---|
| `src/core/mcp/PatchbayHostMcpServer.ts` | **606 行**（原 2,045 行） | `<= 650` |
| `src/core/services/PatchbayCore.ts` | **1,736 行** / 163 public 方法 | `< 1,760` / `< 1,800` |
| `src/renderer/components/ChatPane.tsx` | **1,645 行**（未改动） | `<= 1,650` |
| `src/renderer/components/PromptComposer.tsx` | **981 行**（未改动） | `<= 1,000` |
| `src/renderer/components/RightWorkbench.tsx` | **1,331 行**（未改动） | `<= 1,450` |
| `src/renderer/components/LeftSidebar.tsx` | **892 行**（未改动） | `<= 900` |
| `src/core/` 引入 `electron` / `Database.ts` 变更 / `codex/generated/` 变更 / `package.json` 变更 | **全部 0** | 硬红线 0 |

---

## 4. 未验证边界与后续人工抽检建议

- **未实机启动 Electron 桌面 GUI 肉眼核验亮/暗双主题视觉排版**：已通过 `electron-vite build`、双弹窗 React SSR 冒烟、真实无头 Electron Chromium DOM 点击交互回归（`OrchestrationTopologyModal` 子节点「止损子树 → 取消 → 确认中止子树」及中止态禁用）、CSS 令牌/重复选择器测试及纯逻辑单测，但 `OrchestrationTopologyModal` 与 `RunbookCenterModal` 的亮/暗双主题视觉细节仍需在桌面实机 `npm run dev` 下抽检（对应提案 `M-V03.1`）。
- **未运行 `PATCHBAY_LIVE_CLI_SMOKE=1` 与 Codex `review/start` / `thread/goal/*` 实机协议探针**（提案切片 `V03.2a` 留待按需独立验证，确保不触碰 `experimentalApi: false` 稳定基线）。
