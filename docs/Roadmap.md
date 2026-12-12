# Patchbay Roadmap（统筹薄索引）

> 本文档作为项目路线图唯一入口与 `roadmap-runner` 自动调度清单，遵循三层文档解耦规范：
> - 全局契约：[architecture.md](architecture.md)
> - 默认验证命令：`npm run typecheck && npm run test:run`
> - 模块施工图：[docs/specs/](specs/01-背景与需求边界.md) · 阶段交接：[docs/handoff/](handoff/R.FINAL-release-readiness-freeze.md) · 治理分析：[代码体检与优化清单](reviews/代码体检与优化清单.md) · [上帝文件分析与拆分方案](reviews/上帝文件分析与拆分方案.md)

## 当前状态与下一步指针

- **当前阶段**：`阶段 G（全仓架构治理、性能优化与上帝文件拆分，19 / 19 全部闭环；G.FINAL [CHECKPOINT] 已冻结治理终验报告并停机，待人工完成 M-G.1 / M-G.2 实机验收）`（立项、`P0`–`P9` 与 `R` 发布审查共 97 项均已闭环并归档至 [01-已完成阶段归档.md](roadmap/01-已完成阶段归档.md)）
- **最新交接与治理基线**：[handoff/G.FINAL-architecture-governance-closure.md](handoff/G.FINAL-architecture-governance-closure.md) · [reviews/governance-closure-report.md](reviews/governance-closure-report.md) · [handoff/G5.2-db-index-and-hygiene.md](handoff/G5.2-db-index-and-hygiene.md) · [handoff/G5.1-main-process-async-io.md](handoff/G5.1-main-process-async-io.md) · [handoff/G4.2-core-lifecycle-and-diff-services.md](handoff/G4.2-core-lifecycle-and-diff-services.md) · [handoff/G4.1-core-turn-and-approval-services.md](handoff/G4.1-core-turn-and-approval-services.md) · [handoff/G3.4-chat-pane-phase-c-hooks.md](handoff/G3.4-chat-pane-phase-c-hooks.md) · [handoff/G3.3-chat-pane-phase-b-split.md](handoff/G3.3-chat-pane-phase-b-split.md) · [handoff/G3.2-chat-pane-phase-a-split.md](handoff/G3.2-chat-pane-phase-a-split.md) · [handoff/G3.1-prompt-composer-split.md](handoff/G3.1-prompt-composer-split.md) · [handoff/G2.5-vcs-and-diff-split.md](handoff/G2.5-vcs-and-diff-split.md) · [handoff/G2.4-left-sidebar-split.md](handoff/G2.4-left-sidebar-split.md) · [handoff/G2.3-settings-modal-split.md](handoff/G2.3-settings-modal-split.md) · [handoff/G2.2-plugin-dock-and-adapters-split.md](handoff/G2.2-plugin-dock-and-adapters-split.md) · [handoff/G2.1-right-workbench-split.md](handoff/G2.1-right-workbench-split.md) · [handoff/G1.4-lightweight-eslint-safety-net.md](handoff/G1.4-lightweight-eslint-safety-net.md) · [handoff/G1.3-shared-helpers-dedup.md](handoff/G1.3-shared-helpers-dedup.md) · [handoff/G1.2-lazy-chunks-and-zustand-selectors.md](handoff/G1.2-lazy-chunks-and-zustand-selectors.md) · [handoff/G1.1-deps-cleanup-and-unused-guard.md](handoff/G1.1-deps-cleanup-and-unused-guard.md) · [handoff/G0-governance-plan-freeze.md](handoff/G0-governance-plan-freeze.md) · [specs/14-G-架构治理与性能重构施工图.md](specs/14-G-架构治理与性能重构施工图.md) · [reviews/代码体检与优化清单.md](reviews/代码体检与优化清单.md) · [reviews/上帝文件分析与拆分方案.md](reviews/上帝文件分析与拆分方案.md)。
- **下一步直接执行**：当前活跃自动队列已全部闭环（`G.FINAL [CHECKPOINT]` 停机），请人工审阅 [reviews/governance-closure-report.md](reviews/governance-closure-report.md) 并按 [02-人工实机核验清单.md](roadmap/02-人工实机核验清单.md) 完成 `M-G.1` / `M-G.2` 实机验收（后续可归档阶段 G 并推进 `M-R.FINAL` 发版签收）。

## 细分专题索引（`docs/roadmap/`）

| 细分文档 | 职责与内容 |
|---|---|
| [01-已完成阶段归档.md](roadmap/01-已完成阶段归档.md) | 立项（`Pre.1`–`Pre.4`）、`P0`–`P9` 与 `R` 共 97 项已闭环阶段明细及全部 `docs/handoff/` 交接链接 |
| [02-人工实机核验清单.md](roadmap/02-人工实机核验清单.md) | 人工 GUI / 移动端真机 / 打包终审核验台账（已手测完成 10 项，待核验 8 项；独立于自动队列） |
| [03-核心痛点与任务对照.md](roadmap/03-核心痛点与任务对照.md) | 立项 15 项核心痛点与各里程碑/施工图模块落点对照矩阵 |
| [04-远期扩展Backlog.md](roadmap/04-远期扩展Backlog.md) | `v0.2.0` / `P10` 候选方向（Worktree 托管、多目录项目、FTS5 等，不进入当前自动队列） |

---

## 一、大阶段全景规划（Macro Roadmap）

| 阶段 | 阶段主题 | 自动阶段 | 人工核验状态 | 施工图 / 归档 |
|---|---|---|---|---|
| **立项** | 背景定稿、双 CLI PoC 与文档基座 | 4 / 4 | — | [01-背景](specs/01-背景与需求边界.md) · [02-PoC](specs/02-CLI协议PoC实测基线.md) · [归档](roadmap/01-已完成阶段归档.md) |
| **P0** | 底座与双引擎协议闭环 | 5 / 5 | 已手测闭环（`M-P0.5.3`） | [03-P0底座施工图](specs/03-P0底座施工图.md) |
| **P1** | 核心工作台、内联 Diff 与双 VCS | 6 / 6 | 已手测闭环（3 项全过） | [04-P1工作台与Diff施工图](specs/04-P1工作台与Diff施工图.md) |
| **P2** | 跨 Agent 编排、全局插件与可观测报表 | 8 / 8 | 已手测闭环（`M-P2.5`） | [05-P2编排与插件施工图](specs/05-P2编排与插件施工图.md) |
| **P3** | 性能治理、工程加固与开源首版 | 5 / 5 | 待 `M-P3.3` | [06-P3打磨与开源发布施工图](specs/06-P3打磨与开源发布施工图.md) |
| **P4** | 远程访问与多端协同 *(远期扩展)* | 5 / 5 | 待 `M-P4.3b` | [07-P4远程访问与多端施工图](specs/07-P4远程访问与多端施工图.md) |
| **P5** | 全工作台面板精修与视觉一致性 | 10 / 10 | `M-P5.1` 完成，待 `M-P5.2` | [08-P5全工作台面板体验精修施工图](specs/08-P5全工作台面板体验精修施工图.md) |
| **P6** | 深度体验升级与状态稳定性治理 | 9 / 9 | `M-P6.1` 完成，待 `M-P6.2` | [09-P6深度体验升级与状态稳定性施工图](specs/09-P6深度体验升级与状态稳定性施工图.md) |
| **P7** | 防事故守护、长程运行效率与多窗审阅闭环 | 8 / 8 | `M-P7.1` 完成，待 `M-P7.2` | [10-P7防事故守护与长程运行效率施工图](specs/10-P7防事故守护与长程运行效率施工图.md) |
| **P8** | 双引擎协议深化、兼容加固与底层防坑 | 7 / 7 | 已手测闭环（`M-P8.1`） | [12-P8双引擎协议深化与微调施工图](specs/12-P8-双引擎协议深化与工作台微调施工图.md) |
| **P9** | 审阅批注闭环、跨会话检索与效率守护 | 6 / 6 | 已手测闭环（`M-P9.1`） | [13-P9审阅批注闭环与效率升级施工图](specs/13-P9-审阅批注闭环与工作台效率升级施工图.md) |
| **R** | 发布前全量代码审查与质量收敛循环 *(上限 4 轮)* | 24 / 24 | 待 `M-R.FINAL` | [11-发布前全量代码审查与收敛施工图](specs/11-发布前全量代码审查与收敛施工图.md) |
| **G** | 全仓架构治理、性能优化与上帝文件拆分 *(速赢 + Batch 1–4 + IO/索引)* | 19 / 19 | 待 `M-G.1` / `M-G.2` | [14-G架构治理与性能重构施工图](specs/14-G-架构治理与性能重构施工图.md) · [治理终验报告](reviews/governance-closure-report.md) |

---

## 二、活跃可执行阶段队列（`roadmap-runner` 兼容格式）

> 已闭环的立项、`P0`–`P9` 与 `R`（共 97 项 `- [x]`）已完整迁移至 [01-已完成阶段归档.md](roadmap/01-已完成阶段归档.md)；以下仅保留待自动推进的活跃队列，细化任务、明确不拆清单与验收口径统一见同行 `Spec:` 施工图。

### G：全仓架构治理、性能优化与上帝文件拆分 *(前置 `G0 [PLAN]` 冻结 ESLint 依赖与 `usage_records` 索引授权；严守 `codex/generated/` 只读与 `src/core/` 零 `electron`)*

- [x] **G0** [PLAN] [CHECKPOINT] 冻结阶段 G 授权边界与技术契约（核定 H3 轻量 ESLint `devDependencies` 清单与规则集、M4 `usage_records(created_at DESC)` 无损索引迁移、H2 19 个纯前端依赖归位与 H1 Vite 分包方案） | Spec: [14-G-架构治理与性能重构施工图.md](specs/14-G-架构治理与性能重构施工图.md) | 验收: `npm run typecheck` | Handoff: [G0-governance-plan-freeze.md](handoff/G0-governance-plan-freeze.md)
- [x] **G1.1** 速赢 1：将 `package.json` 中 19 个纯前端包移至 `devDependencies`（瘦身 `app.asar` ~45 MB），清理全仓 20 处死变量/死参数/死导入并在双 tsconfig 开启 `noUnusedLocals`/`noUnusedParameters`，实测 `pack:dir` 产物 | Spec: [14-G-架构治理与性能重构施工图.md](specs/14-G-架构治理与性能重构施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | Handoff: [G1.1-deps-cleanup-and-unused-guard.md](handoff/G1.1-deps-cleanup-and-unused-guard.md)
- [x] **G1.2** 速赢 2：为低频重弹窗、`MobilePwaShell`、`DetachedWorkbenchShell`、`CodeMirrorDiffView`、`TerminalPanel` 接入 `React.lazy` + Vite `manualChunks` 打破 5.48 MB 单体 JS；改造 13 处 Zustand 无 selector 全量订阅 | Spec: [14-G-架构治理与性能重构施工图.md](specs/14-G-架构治理与性能重构施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | Handoff: [G1.2-lazy-chunks-and-zustand-selectors.md](handoff/G1.2-lazy-chunks-and-zustand-selectors.md)
- [x] **G1.3** 速赢 3a：跨文件重复工具函数收口（双端配对码 6 函数统一至 `src/shared/pairing.ts` 与 `pairingClient.ts`，新建 `runtimeGuards.ts`、`browserStorage.ts` 与统一 `hasBlockingModalOpen()` 并清理双份 helper） | Spec: [14-G-架构治理与性能重构施工图.md](specs/14-G-架构治理与性能重构施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | Handoff: [G1.3-shared-helpers-dedup.md](handoff/G1.3-shared-helpers-dedup.md)
- [x] **G1.4** [CHECKPOINT] 速赢 3b：按 `G0` 批准清单接入轻量 ESLint（`react-hooks/rules-of-hooks`、`react-hooks/exhaustive-deps`、`@typescript-eslint/no-floating-promises`），注册 `npm run lint` 并清零阻断报错，停机验收速赢成果 | Spec: [14-G-架构治理与性能重构施工图.md](specs/14-G-架构治理与性能重构施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | Handoff: [G1.4-lightweight-eslint-safety-net.md](handoff/G1.4-lightweight-eslint-safety-net.md)
- [x] **G2.1** Batch 1a：拆分 `RightWorkbench.tsx`（4,404 → ~1,300 行）至 `workbench/`（`VirtualizedFileTree`、`ReadOnlyCodePreview`、`WorkbenchTabBar`、`useWorkbenchSync`），保持与活跃会话解耦及入口兼容 | Spec: [14-G-架构治理与性能重构施工图.md](specs/14-G-架构治理与性能重构施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | Handoff: [G2.1-right-workbench-split.md](handoff/G2.1-right-workbench-split.md)
- [x] **G2.2** Batch 1b：拆分 `GlobalPluginDock.tsx`（迁出 `plugins/PluginWebviewSlot.tsx`）与双引擎 Adapter 纯映射/解析函数（`codex/codexEventMappers.ts`、`agy/agyPayloadParsers.ts`，不动协议类主干且严禁触碰 `codex/generated/`） | Spec: [14-G-架构治理与性能重构施工图.md](specs/14-G-架构治理与性能重构施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | Handoff: [G2.2-plugin-dock-and-adapters-split.md](handoff/G2.2-plugin-dock-and-adapters-split.md)
- [x] **G2.3** Batch 2a：拆分 `SettingsModal.tsx`（4,871 → ~500 行）至 `settings/`（引入 `SettingsDraftContext` 消除 90 个顶层 `useState` + 拆出 6 个 Tab 组件，保留 `Ctrl+F` 与脏保护并修 `L3969` `key={index}`） | Spec: [14-G-架构治理与性能重构施工图.md](specs/14-G-架构治理与性能重构施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | Handoff: [G2.3-settings-modal-split.md](handoff/G2.3-settings-modal-split.md)
- [x] **G2.4** Batch 2b：拆分 `LeftSidebar.tsx`（5,022 → ~800 行）至 `sidebar/`（`SidebarFilterBar`、`SessionRow` 含 `React.memo`、`ProjectNode`、`ProjectGroupSection`、`InlineRenameInput` + 拖拽/右键/批量 3 个 Hook） | Spec: [14-G-架构治理与性能重构施工图.md](specs/14-G-架构治理与性能重构施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | Handoff: [G2.4-left-sidebar-split.md](handoff/G2.4-left-sidebar-split.md)
- [x] **G2.5** [CHECKPOINT] Batch 2c：轻拆 `VcsPanel.tsx`（`vcs/VcsChangesSection`、`VcsHistorySection`）与 `CodeMirrorDiffView.tsx`（`diff/cmDiffWidgets`、`cmDiffAnnotations`、`DiffAnnotationPopover`、`DiffToolbarHeader`），停机抽检 Batch 1–2 | Spec: [14-G-架构治理与性能重构施工图.md](specs/14-G-架构治理与性能重构施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | Handoff: [G2.5-vcs-and-diff-split.md](handoff/G2.5-vcs-and-diff-split.md)
- [x] **G3.1** Batch 3a：拆分 `PromptComposer.tsx`（4,889 → ~1,000 行）至 `composer/`（`ComposerTokenSpeedCap`、`ComposerAttachmentBar`、`ComposerQueueStashBar`、`ComposerToolbar` + `useComposerCompletions`、`useComposerDraft`） | Spec: [14-G-架构治理与性能重构施工图.md](specs/14-G-架构治理与性能重构施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | Handoff: [G3.1-prompt-composer-split.md](handoff/G3.1-prompt-composer-split.md)
- [x] **G3.2** Batch 3b（ChatPane Phase A）：零行为改写搬移 `ChatPane.tsx` 前 2,017 行内联子组件至 `chat/`（`ApprovalRowCard`、`ToolCallItemView`、`ToolCallsFold`、`ThinkingFold`、`MessageAttachmentsGallery`、`ChatMessageCard` 并修 `L1888` `key={index}`） | Spec: [14-G-架构治理与性能重构施工图.md](specs/14-G-架构治理与性能重构施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | Handoff: [G3.2-chat-pane-phase-a-split.md](handoff/G3.2-chat-pane-phase-a-split.md)
- [x] **G3.3** Batch 3c（ChatPane Phase B）：拆离 `ChatPane.tsx` 6 个独立 UI 区块至 `chat/`（`ChatHeaderBar`、`ChatEmptyState`、`ChatSearchBar`、`ChatApprovalBanner`、`ChatSubagentPanel`、`ChatImageLightbox` 并修 `L8207` `key={index}`） | Spec: [14-G-架构治理与性能重构施工图.md](specs/14-G-架构治理与性能重构施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | Handoff: [G3.3-chat-pane-phase-b-split.md](handoff/G3.3-chat-pane-phase-b-split.md)
- [x] **G3.4** [CHECKPOINT] Batch 3d（ChatPane Phase C）：收敛 `ChatPane.tsx` 336 个 Hooks 为 5 个领域 Hook（`useChatScrollAndVirtualizer`、`useChatStreamingRender`、`useChatApprovalFlow`、`useChatMessageActions`、`useChatShortcuts`），主壳收敛至 ~1,200 行并停机抽检 | Spec: [14-G-架构治理与性能重构施工图.md](specs/14-G-架构治理与性能重构施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | Handoff: [G3.4-chat-pane-phase-c-hooks.md](handoff/G3.4-chat-pane-phase-c-hooks.md)
- [x] **G4.1** Batch 4a：`PatchbayCore.ts` 内部协作者抽离 1/2——拆出 `TurnExecutionService.ts` 与 `ApprovalPolicyService.ts`（134 个 `public` 方法签名、单调 `seq` 与零 `electron` 依赖零变动） | Spec: [14-G-架构治理与性能重构施工图.md](specs/14-G-架构治理与性能重构施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | Handoff: [G4.1-core-turn-and-approval-services.md](handoff/G4.1-core-turn-and-approval-services.md)
- [x] **G4.2** Batch 4b：`PatchbayCore.ts` 内部协作者抽离 2/2——拆出 `SessionLifecycleService.ts` 与 `SessionDiffCoordinator.ts`，`PatchbayCore.ts` 收敛至 ~1,400 行薄门面 | Spec: [14-G-架构治理与性能重构施工图.md](specs/14-G-架构治理与性能重构施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | Handoff: [G4.2-core-lifecycle-and-diff-services.md](handoff/G4.2-core-lifecycle-and-diff-services.md)
- [x] **G5.1** 主进程热路径同步 IO 异步化（M3）：将 `FileTreeService`、`DataBackupService`、`CliHistoryImportService`、`TtlCleanupService` 遍历/归档/清理路径及 4 处 `execFileSync` 异步化（保护 `DiffService` 短原子事务边界） | Spec: [14-G-架构治理与性能重构施工图.md](specs/14-G-架构治理与性能重构施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | Handoff: [G5.1-main-process-async-io.md](handoff/G5.1-main-process-async-io.md)
- [x] **G5.2** SQLite 索引与代码卫生收口（M4 + L1 + L2）：按 `G0` 授权追加 `idx_usage_records_created_at` 并用 `EXPLAIN QUERY PLAN` 验证；核心非预期持久化/回调异常接入节流 `DiagnosticLogger`；清理剩余移动端 `key={index}` 与核心边界 `as unknown as` | Spec: [14-G-架构治理与性能重构施工图.md](specs/14-G-架构治理与性能重构施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | Handoff: [G5.2-db-index-and-hygiene.md](handoff/G5.2-db-index-and-hygiene.md)
- [x] **G.FINAL** [CHECKPOINT] 阶段 G 终验与治理收口：实测全仓文件行数、分包体积、`pack:dir` 降幅与静态防线，冻结 `docs/reviews/governance-closure-report.md` 并停机等待最终验收签收（详见 `M-G.1`/`M-G.2`） | Spec: [14-G-架构治理与性能重构施工图.md](specs/14-G-架构治理与性能重构施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | Handoff: [G.FINAL-architecture-governance-closure.md](handoff/G.FINAL-architecture-governance-closure.md)

---

## 三、推进原则与归档纪律

1. **薄索引 + 单阶段垂直切片**：主文件仅维护全景进度与待执行队列，单阶段控制在 10–15 分钟（`< 1200s`）内可自证闭环，模块细项下沉至 `docs/specs/`；每个大阶段全部闭环并收口后，将已完成的 `- [x]` 明细归档入 [01-已完成阶段归档.md](roadmap/01-已完成阶段归档.md)。
2. **先 `[PLAN]` 冻结再编码**：涉及未授权新依赖、SQLite Schema 迁移或互斥架构选型的大阶段，必须前置 `[PLAN] [CHECKPOINT]` 经确认后再开码；人工实机/真机项一律登记在 [02-人工实机核验清单.md](roadmap/02-人工实机核验清单.md)，严禁混入自动队列。
3. **严守系统不变量**：绝不往用户业务仓落盘临时文件、绝不手改 `src/core/adapters/codex/generated/`、绝不在 `src/core/` 引入 `electron`、绝不做全能编辑器/LSP/内置重型浏览器（详见 [AGENTS.md](../AGENTS.md)）。
