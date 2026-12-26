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
- **`PatchbayCore` 瘦身**：抽取 `src/core/services/patchbayCoreHelpers.ts`（模型思考档合并、子 Agent 聚合与双引擎配额拉取），在后续新增 10 个公共方法后 `PatchbayCore.ts` 仍从 1,777 行净收敛至 **1,702 行**（安全低于 1,800 行门禁）。
- **FTS5 WAL 回收治理**：`SessionFtsIndexService` 新增 `checkpointWal(mode)` 与 `getWalCheckpointCount()`，在完整 reconcile 收口及累计 32 次增量刷盘后自动执行非阻塞 `PRAGMA wal_checkpoint(PASSIVE)`，防止长程运行 `search-index.db-wal` 持续膨胀。
- **测试**：[tests/v03-phase0-architecture-and-wal.test.ts](../../tests/v03-phase0-architecture-and-wal.test.ts)。

### 特性 2：多会话自主编排可观测拓扑、聚合审阅台与子树级联止损（Phase 1 旗舰主线）
- **零迁移派发溯源元数据**：扩展私有 `sessions/<id>/meta.json`（`SessionMessageStore.ts`），无损记录 `dispatchedBySessionId`、`dispatchKind`（`mcp-create` / `mcp-fork` / `switch-engine` / `manual-fork` / `runbook`）、`orchestrationRootId`、`runbookRunId`、`runbookStepId` 与 `dispatchedAt`；自动由宿主 MCP `create_session` / `fork_session`、`HandoffPackService` 切换/分叉与 Runbook 引擎写入，并对历史会话平滑回退至 `sessions.parent_session_id`。
- **聚合观测与止损核心**：新增纯 Node.js `src/core/orchestration/OrchestrationTopologyService.ts`：
  - `getOrchestrationTree(sessionId)`：以防环 `visited` 集合、最大深度 8 层 / 最大 64 节点上限聚合整棵编排树（节点状态灯、引擎/模式、Worktree 分支与 `mergeStatus`、已结算 + 进行中 Token 与 Context 占比、跨会话 `aggregatedDiffs` 与 `aggregatedApprovals`）；
  - `listActiveOrchestrationTrees(options)`：按紧急度（待审批 > 运行中 > 报错 > 最近活跃）列出活跃及近 24 小时多会话编排树；
  - `abortOrchestrationSubtree(rootSessionId)`：严格仅中止目标子树内的活跃回合（绝不波及祖先或兄弟分支、绝不删会话或 Worktree）。
- **全栈接线与安全边界**：打通 `shared/types.ts`、`shared/transport.ts`、`PatchbayCore`、`registerIpc.ts`、`ElectronIpcTransport`、`WebSocketTransport`、`RemotePolicyGuard`（`getOrchestrationTree`/`listActiveOrchestrationTrees` 为 L0，`abortOrchestrationSubtree` 为 L1）及 `LocalGatewayServer`（远端 `getOrchestrationTree` 自动剔除敏感路径 `aggregatedDiffs`）；宿主 MCP `get_session_review` 在保持 15 工具不变前提下追加紧凑 `orchestration` 摘要。
- **懒加载前端指挥台**：`src/renderer/components/orchestration/OrchestrationTopologyModal.tsx`（`React.lazy` 独立 chunk **12.76 kB**，顶部 `TitleBar` 入口），支持拓扑树直跳会话、聚合待审 Diff 一键跳右栏 CM6 内联审阅、聚合审批队列与二次确认一键止损。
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
- **懒加载前端工作台**：`src/renderer/components/orchestration/RunbookCenterModal.tsx`（`React.lazy` 独立 chunk **18.59 kB**，顶部 `TitleBar` 入口），支持模板库浏览/克隆/编辑、运行记录步骤时间线、一键「在拓扑台查看」联动及紧急中止；双主题样式表 `src/renderer/styles/12-orchestration-runbooks.css` 已纳入 `src/renderer/styles.css` 级联清单并通过全仓令牌与无重复选择器校验。
- **测试**：[tests/v03-runbook-engine.test.ts](../../tests/v03-runbook-engine.test.ts)（含真实临时 Git 仓库隔离 Worktree 集成测试、门禁失败、Token/时长预算熔断、实时取消与冷启动恢复）。

---

## 2. 全量实证验证记录

在 `cbfc6d9` 基础上执行全仓门禁与构建命令：`npm run typecheck && npm run lint && npm run check:gateway-contract && npm run test:run && npm run build` — **全部通过（退出码 `0`）**：

- `npm run typecheck`（`tsconfig.node.json` + `tsconfig.web.json` + `tsconfig.test.json`）：通过（0 errors）
- `npm run lint`（`eslint src tests`）：通过（0 errors, 0 warnings）
- `npm run check:gateway-contract`：`Gateway contract v1 check passed (7 fixtures, sha256=b5babf4b4940...)`
- `npm run test:run`：**`168 passed (168)`** 测试文件、**`1692 passed | 2 skipped (1694)`** 用例（2 项 skipped 为需 `PATCHBAY_LIVE_CLI_SMOKE=1` 的实机 CLI 冒烟；含 `round1-browser.test.ts` Chromium 实测与新增 3 套 `v03` 测试文件共 11 项深度测试全过）
- `npm run build`（`electron-vite build`）：通过（`main` `1.23s`、`preload` `7ms`、`renderer` `12.94s`；独立懒加载分包 `OrchestrationTopologyModal` `12.76 kB`、`RunbookCenterModal` `18.59 kB`）

### 工程红线实测快照
| 校验项 | 实测结果 | 门禁 |
|---|---|---|
| `src/core/mcp/PatchbayHostMcpServer.ts` | **606 行**（原 2,045 行） | `<= 650` |
| `src/core/services/PatchbayCore.ts` | **1,702 行** / 163 public 方法 | `< 1,800` |
| `src/renderer/components/ChatPane.tsx` | **1,645 行**（未改动） | `<= 1,650` |
| `src/renderer/components/PromptComposer.tsx` | **981 行**（未改动） | `<= 1,000` |
| `src/renderer/components/RightWorkbench.tsx` | **1,331 行**（未改动） | `<= 1,450` |
| `src/renderer/components/LeftSidebar.tsx` | **892 行**（未改动） | `<= 900` |
| `src/core/` 引入 `electron` / `Database.ts` 变更 / `codex/generated/` 变更 / `package.json` 变更 | **全部 0** | 硬红线 0 |

---

## 3. 未验证边界与后续人工抽检建议

- **未实机启动 Electron 桌面 GUI 点击验视觉排版**：已通过 `electron-vite build`、CSS 令牌/重复选择器测试及纯逻辑辅助单测，但 `OrchestrationTopologyModal` 与 `RunbookCenterModal` 的亮/暗双主题视觉细节与弹窗交互需在桌面实机 `npm run dev` 下抽检（对应提案 `M-V03.1`）。
- **未运行 `PATCHBAY_LIVE_CLI_SMOKE=1` 与 Codex `review/start` / `thread/goal/*` 实机协议探针**（提案切片 `V03.2a` 留待按需独立验证，确保不触碰 `experimentalApi: false` 稳定基线）。
- **并发极限下的既有测试备注**：全仓 168 文件并行跑 Git Worktree 时，偶发 I/O 争抢可能导致既有 `tests/audit-p0-fixes.test.ts` 短时 WS 超时（独立重跑 21/21 稳定通过，终验全仓并行亦 168/168 一次全绿）。
