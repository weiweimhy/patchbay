# Patchbay Roadmap（统筹薄索引）

> 本文档作为项目路线图唯一入口与 `roadmap-runner` 自动调度清单，遵循三层文档解耦规范：
> - 全局契约：[architecture.md](architecture.md)
> - 默认验证命令：`npm run typecheck && npm run test:run`
> - 模块施工图：[docs/specs/](specs/01-背景与需求边界.md) · 阶段交接：[docs/handoff/](handoff/G.FINAL-architecture-governance-closure.md) · 治理分析：[治理终验报告](reviews/governance-closure-report.md) · [代码体检与优化清单](reviews/代码体检与优化清单.md) · [上帝文件分析与拆分方案](reviews/上帝文件分析与拆分方案.md)

## 当前状态与下一步指针

- **当前阶段**：`v0.3.2`（Windows x64，修复 Windows 应用内一键更新 detached PowerShell 静默退出缺陷并加固 NSIS/Portable 更新校验与日志，包含 `v0.3.0`–`v0.3.1` 全部编排拓扑台、Runbook 引擎、宿主 MCP 17 工具与高负载进程树回收加固）已于 `2026-12-28` 完成发版准备并推送 `v0.3.2` tag 触发正式打包。
- **最新交接与治理基线**：[v0.3.0 特性落地交接报告](handoff/TURBO-2026-12-26-v030-features.md) · [20-v0.3.0 演进提案](specs/20-v0.3.0-下一代演进提案与技术预研.md) · [P14.6 保存联动与收口交接](handoff/P14.6-quick-edit-sync-and-closure.md) · [P14.5 防丢稿生命周期与关闭守卫交接](handoff/P14.5-quick-edit-lifecycle-and-close-guard.md) · [P14.4 轻编辑 UI 与键盘隔离交接](handoff/P14.4-quick-edit-ui-and-keyboard-isolation.md) · [P14.3 预览隔离与草稿状态机交接](handoff/P14.3-quick-edit-drafts-and-workbench-convergence.md) · [P14.2 安全保存与传输接线交接](handoff/P14.2-quick-edit-safe-write-and-transport.md) · [P14.1 编解码与资格判定交接](handoff/P14.1-quick-edit-codec-and-editability.md) · [P14.PLAN 签核交接](handoff/P14.PLAN-quick-edit-plan-signoff.md) · [19-P14 施工图（已闭环）](specs/19-P14-文件浏览轻量文本编辑施工图.md) · [P13.3 收口交接](handoff/P13.3-app-updates-and-cli-compat-closure.md) · [18-P13 施工图](specs/18-P13-应用更新检查与CLI兼容治理施工图.md) · [P12.3 收口交接](handoff/P12.3-canvas-annotation-closure.md) · [P12.2 标注弹窗与接线交接](handoff/P12.2-annotator-modal-and-composer-wiring.md) · [P12.1 标注引擎交接](handoff/P12.1-canvas-annotation-engine.md) · [17-P12 施工图](specs/17-P12-待发截图Canvas轻标注施工图.md) · [P11.4 收口交接](handoff/P11.4-fts5-and-diagnostic-zip-closure.md) · [16-P11 施工图](specs/16-P11-FTS5全文索引与脱敏诊断ZIP施工图.md) · [P10.5 收口交接](handoff/P10.5-git-worktree-closure.md) · [Windows RC 验收](handoff/V0.1-RC.md) · [handoff/G.FINAL-architecture-governance-closure.md](handoff/G.FINAL-architecture-governance-closure.md) · [reviews/governance-closure-report.md](reviews/governance-closure-report.md) · [reviews/release-readiness-report.md](reviews/release-readiness-report.md) · [01-已完成阶段归档.md](roadmap/01-已完成阶段归档.md) · [02-人工实机核验清单.md](roadmap/02-人工实机核验清单.md)。
- **下一步直接执行**：待 GitHub Actions `v0.3.2` Windows 打包完成后核验 Draft Release 产物与 `SHA256SUMS.txt` 并正式发布；后续可按 [02-人工实机核验清单.md](roadmap/02-人工实机核验清单.md) 推进 `M-V03.1`、`M-P10.1`–`M-P13.1` 补抽检及移动端 Beta 真机验证，或从 [04-远期扩展Backlog.md](roadmap/04-远期扩展Backlog.md) 评估下一阶段立项。

## 细分专题索引（`docs/roadmap/`）

| 细分文档 | 职责与内容 |
|---|---|
| [01-已完成阶段归档.md](roadmap/01-已完成阶段归档.md) | 立项（`Pre.1`–`Pre.4`）、`P0`–`P11`、`R` 与 `G` 共 127 项已闭环阶段明细及全部 `docs/handoff/` 交接链接 |
| [02-人工实机核验清单.md](roadmap/02-人工实机核验清单.md) | 人工 GUI / 移动端真机 / 打包终审核验台账（已核验 17 项桌面端含 `M-RC.1` 与 `M-P14.1`，待核验 5 项 P10–P13 与 v0.3.0 桌面抽检、3 项移动端 PWA、1 项 Android 真机；独立于自动队列） |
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
| **P3** | 性能治理、工程加固与开源首版 | 5 / 5 | 已手测闭环（`M-P3.3`） | [06-P3打磨与开源发布施工图](specs/06-P3打磨与开源发布施工图.md) |
| **P4** | 远程访问与多端协同 *(远期扩展)* | 5 / 5 | 待 `M-P4.3b` *(移动端真机)* | [07-P4远程访问与多端施工图](specs/07-P4远程访问与多端施工图.md) |
| **P5** | 全工作台面板精修与视觉一致性 | 10 / 10 | `M-P5.1` 完成，待 `M-P5.2` *(移动端真机)* | [08-P5全工作台面板体验精修施工图](specs/08-P5全工作台面板体验精修施工图.md) |
| **P6** | 深度体验升级与状态稳定性治理 | 9 / 9 | `M-P6.1` 完成，待 `M-P6.2` *(移动端真机)* | [09-P6深度体验升级与状态稳定性施工图](specs/09-P6深度体验升级与状态稳定性施工图.md) |
| **P7** | 防事故守护、长程运行效率与多窗审阅闭环 | 8 / 8 | 已手测闭环（`M-P7.1`、`M-P7.2`） | [10-P7防事故守护与长程运行效率施工图](specs/10-P7防事故守护与长程运行效率施工图.md) |
| **P8** | 双引擎协议深化、兼容加固与底层防坑 | 7 / 7 | 已手测闭环（`M-P8.1`） | [12-P8双引擎协议深化与微调施工图](specs/12-P8-双引擎协议深化与工作台微调施工图.md) |
| **P9** | 审阅批注闭环、跨会话检索与效率守护 | 6 / 6 | 已手测闭环（`M-P9.1`） | [13-P9审阅批注闭环与效率升级施工图](specs/13-P9-审阅批注闭环与工作台效率升级施工图.md) |
| **R** | 发布前全量代码审查与质量收敛循环 *(上限 4 轮)* | 24 / 24 | 已手测闭环（`M-R.FINAL`） | [11-发布前全量代码审查与收敛施工图](specs/11-发布前全量代码审查与收敛施工图.md) |
| **G** | 全仓架构治理、性能优化与上帝文件拆分 *(速赢 + Batch 1–4 + IO/索引)* | 19 / 19 | 桌面端已手测闭环（`M-G.1` 桌面、`M-G.2`；Mobile PWA 并入 `M-P4.3b`） | [14-G架构治理与性能重构施工图](specs/14-G-架构治理与性能重构施工图.md) · [治理终验报告](reviews/governance-closure-report.md) |
| **P10** | `v0.2.0` Git Worktree 托管与「Fork 会话到新 Worktree」 | 6 / 6 | 待手测 `M-P10.1` | [15-P10-GitWorktree托管施工图](specs/15-P10-GitWorktree托管施工图.md) · [归档](roadmap/01-已完成阶段归档.md) |
| **P11** | `v0.2.0` SQLite FTS5 持久化全文索引与脱敏诊断 ZIP 导出 | 5 / 5 | 待手测 `M-P11.1` | [16-P11-FTS5全文索引与脱敏诊断ZIP施工图](specs/16-P11-FTS5全文索引与脱敏诊断ZIP施工图.md) · [归档](roadmap/01-已完成阶段归档.md) |
| **P12** | `v0.2.0` 待发截图应用内 Canvas 轻标注弹窗 | 4 / 4 | 待手测 `M-P12.1` | [17-P12-待发截图Canvas轻标注施工图](specs/17-P12-待发截图Canvas轻标注施工图.md) |
| **P13** | `v0.2.0` GitHub Releases 应用检查更新与 CLI 兼容基线治理 | 4 / 4 | 待手测 `M-P13.1` | [18-P13-应用更新检查与CLI兼容治理施工图](specs/18-P13-应用更新检查与CLI兼容治理施工图.md) |
| **P14** | `v0.2.3` 文件浏览轻量文本快速编辑（Quick Edit，不做 IDE） | 7 / 7 | 已手测闭环（`M-P14.1`） | [19-P14-文件浏览轻量文本编辑施工图](specs/19-P14-文件浏览轻量文本编辑施工图.md) |
| **R1** | 远程接入体验收敛、分层诊断、登录自启与双端模板（L1 接入辅助 + 限量 L2） | 4 / 4 | 并入 `M-P4.3b` / `M-AND.1` 真机验收 | [21-远程接入体验收敛与诊断增强施工图](specs/21-远程接入体验收敛与诊断增强施工图.md) · [进阶部署参考](guides/远程访问进阶部署参考.md) |

---

## 二、活跃可执行阶段队列（`roadmap-runner` 兼容格式）

> 已闭环的立项、`P0`–`P11`、`R` 与 `G`（共 127 项 `- [x]`）均已完整归档至 [01-已完成阶段归档.md](roadmap/01-已完成阶段归档.md)。
> **审批闸门**：`P12.1`–`P12.3` 须待监控台/用户拍板 `G-P12-01 ~ G-P12-03` 后按签认选项启动自动推进（零后端/零 DB/零新依赖、严守 `ChatPane.tsx <= 1,650` 与 `PromptComposer.tsx <= 1,000`）。

### P12：`v0.2.0` 待发截图应用内 Canvas 轻标注弹窗（4 / 4）

- [x] **P12.PLAN** [PLAN] [CHECKPOINT] 基于真实源码与 `ChatPane.tsx` / `PromptComposer.tsx` 行数门禁基线完成纯前端零依赖 Canvas 2D 矢量标注架构、高 DPI 坐标映射与防 OOM 方案、3 个垂直切片及 3 项待拍板决策（`G-P12-01 ~ G-P12-03`）候选施工图 | Spec: [17-P12-待发截图Canvas轻标注施工图.md](specs/17-P12-待发截图Canvas轻标注施工图.md)
- [x] **P12.1** 纯前端零依赖 Canvas 2D 矢量标注引擎、高 DPI 双向坐标映射、防 OOM 尺寸/像素校验（`8192×8192`）、不可变 Undo/Redo 命令栈、确定性马赛克渲染器与 1:1 原图导出核心（纯逻辑 + 算法单测） | Spec: [17-P12-待发截图Canvas轻标注施工图.md](specs/17-P12-待发截图Canvas轻标注施工图.md) | 验收: `npm run typecheck && npm run test:run -- tests/p12-annotation-engine.test.ts` | 交接: [P12.1-canvas-annotation-engine.md](handoff/P12.1-canvas-annotation-engine.md)
- [x] **P12.2** [CHECKPOINT] 独立懒加载 `ImageAnnotatorModal` 弹窗、工具栏与 IME 安全文字浮层、分层键盘隔离（`Ctrl+Z`/`Ctrl+Y`/`Esc`/`Enter` 不穿透）、ObjectURL 释放及 `useSessionComposer` 无损原地替换/一键「还原原图」接线（严守 `ChatPane.tsx <= 1,650`、`PromptComposer.tsx <= 1,000` 与零后端改动） | Spec: [17-P12-待发截图Canvas轻标注施工图.md](specs/17-P12-待发截图Canvas轻标注施工图.md) | 验收: `npm run typecheck && npm run test:run -- tests/p12-annotator-ui-and-composer.test.ts tests/p12-annotation-engine.test.ts tests/g3-chat-pane-hooks.test.ts tests/g3-prompt-composer-split.test.ts tests/chat-attachments-paste-and-lists.test.ts && npm run build` | 交接: [P12.2-annotator-modal-and-composer-wiring.md](handoff/P12.2-annotator-modal-and-composer-wiring.md)
- [x] **P12.3** [CHECKPOINT] 边界硬化回归（高 DPI/OOM/远端 `10 MB` vs 本地 `20 MB`/ObjectURL 零泄漏/键盘隔离/零后端与行数静检）、登记 `M-P12.1`、更新 `AGENTS.md` 路由表与 P12 全量回归收口 | Spec: [17-P12-待发截图Canvas轻标注施工图.md](specs/17-P12-待发截图Canvas轻标注施工图.md) | 验收: `npm run typecheck && npm run lint && npm run test:run && npm run build` | 交接: [P12.3-canvas-annotation-closure.md](handoff/P12.3-canvas-annotation-closure.md)

### P13：`v0.2.0` GitHub Releases 应用检查更新与 CLI 兼容基线治理（4 / 4）

- [x] **P13.PLAN** [PLAN] [CHECKPOINT] 基于 `release.yml` / `electron-builder.yml` / `ProbeService` 现状与双 CLI 实测完成零依赖 GitHub Releases 轻量检查与 CLI 本地基线/按需新版探测方案签认 | Spec: [18-P13-应用更新检查与CLI兼容治理施工图.md](specs/18-P13-应用更新检查与CLI兼容治理施工图.md)
- [x] **P13.1** 共享更新与 CLI 兼容契约、`SettingsStore.updates` 持久化校验、`VersionUtils`、`AppUpdateService`（ETag/304/冷却/白名单 URL/跳过版本）及 `ProbeService` 本地兼容基线与 `checkCliUpdates` 核心实现与单测 | Spec: [18-P13-应用更新检查与CLI兼容治理施工图.md](specs/18-P13-应用更新检查与CLI兼容治理施工图.md) | 验收: `npm run typecheck && npm run test:run -- tests/p13-updates-and-cli-compat.test.ts` | 交接: [P13.3-app-updates-and-cli-compat-closure.md](handoff/P13.3-app-updates-and-cli-compat-closure.md)
- [x] **P13.2** `PatchbayCore` / `IPatchbayTransport` / `registerIpc` / `RemotePolicyGuard`（L1 只读状态 + L3 主机独占检查）/ `ElectronIpcTransport` / `WebSocketTransport`、`protocol/v1` 契约刷新与 `workspaceStore` 启动静默检查接线 | Spec: [18-P13-应用更新检查与CLI兼容治理施工图.md](specs/18-P13-应用更新检查与CLI兼容治理施工图.md) | 验收: `npm run typecheck && npm run check:gateway-contract && npm run test:run -- tests/gateway-android-p0.test.ts tests/p13-updates-and-cli-compat.test.ts` | 交接: [P13.3-app-updates-and-cli-compat-closure.md](handoff/P13.3-app-updates-and-cli-compat-closure.md)
- [x] **P13.3** [CHECKPOINT] `StatusBar` 更新徽章、`AppUpdateSettingsSection`（版本/Release Notes/外链下载/跳过此版本/设置搜索）、`CliUpdateControls`（基线告警/`codex` 新版/活跃会话二次确认终端升级）及全仓验证与收口交接 | Spec: [18-P13-应用更新检查与CLI兼容治理施工图.md](specs/18-P13-应用更新检查与CLI兼容治理施工图.md) | 验收: `npm run typecheck && npm run lint && npm run test:run && npm run check:gateway-contract && npm run build` | 交接: [P13.3-app-updates-and-cli-compat-closure.md](handoff/P13.3-app-updates-and-cli-compat-closure.md)

### P14：`v0.2.3` 文件浏览轻量文本快速编辑（Quick Edit，7 / 7）

> **审批闸门**：`G-P14-01 ~ G-P14-04` 已于 `2026-12-23` 全部按选项 A 签核，已解锁 `P14.1`–`P14.6` 编码（零新依赖、零 SQLite Schema 变更、零业务仓临时文件、`RightWorkbench.tsx < 1,450`）。

- [x] **P14.PLAN** [PLAN] [CHECKPOINT] 联合 Codex 基于真实源码基线冻结 Quick Edit 产品边界、写入安全与乐观锁契约、草稿防丢稿退出矩阵及 `G-P14-01 ~ G-P14-04` 签核 | Spec: [19-P14-文件浏览轻量文本编辑施工图.md](specs/19-P14-文件浏览轻量文本编辑施工图.md) | 交接: [P14.PLAN-quick-edit-plan-signoff.md](handoff/P14.PLAN-quick-edit-plan-signoff.md)
- [x] **P14.1** 编辑资格判定与 UTF-8/BOM/EOL 无损往返编解码：`shared/types.ts`、`QuickEditCodec.ts` 与 `FileTreeService.ts` 读取快照扩展（`sha256`、`eolKind`、`editability`、1 MiB/混合行尾/GB18030/截断边界） | Spec: [19-P14-文件浏览轻量文本编辑施工图.md](specs/19-P14-文件浏览轻量文本编辑施工图.md) | 验收: `npm run typecheck && npm run test:run -- tests/p14-quick-edit-codec.test.ts` | 交接: [P14.1-quick-edit-codec-and-editability.md](handoff/P14.1-quick-edit-codec-and-editability.md)
- [x] **P14.2** 安全保存全链路：`QuickEditService.ts`（独立根内路径/敏感文件/symlink/hardlink 校验、`r+` 受控原地覆写、共享 `WorkspaceFileLock` + `expectedSha256` 乐观锁）、`PatchbayCore`、IPC/Transport 接线与 `RemotePolicyGuard` `hostOnly` L3 恒拒绝 | Spec: [19-P14-文件浏览轻量文本编辑施工图.md](specs/19-P14-文件浏览轻量文本编辑施工图.md) | 验收: `npm run typecheck && npm run test:run -- tests/p14-quick-edit-write.test.ts tests/p14-quick-edit-transport.test.ts && npm run check:gateway-contract` | 交接: [P14.2-quick-edit-safe-write-and-transport.md](handoff/P14.2-quick-edit-safe-write-and-transport.md)
- [x] **P14.3** Worktree 预览身份隔离与内存草稿状态机：`quickEditDrafts.ts`、`workbenchStore.ts` 统一 `worktreeScope + relPath` 预览缓存/序号/重水合与草稿切片，并抽取 `RightWorkbench.tsx` 适配 Hook 收敛至 `<= 1,400` 行消化现有 G2 超限 | Spec: [19-P14-文件浏览轻量文本编辑施工图.md](specs/19-P14-文件浏览轻量文本编辑施工图.md) | 验收: `npm run typecheck && npm run test:run -- tests/p14-quick-edit-drafts.test.ts tests/g2-right-workbench-split.test.ts` | 交接: [P14.3-quick-edit-drafts-and-workbench-convergence.md](handoff/P14.3-quick-edit-drafts-and-workbench-convergence.md)
- [x] **P14.4** [CHECKPOINT] CM6 显式轻编辑 UI、特殊格式源码往返与键盘隔离：`useQuickEditController.ts`、`QuickEditToolbar.tsx`、`ReadOnlyCodePreview.tsx`（`codemirror` `minimalSetup` + `Compartment`）、冲突提示/复制草稿/重载、MD/CSV/SVG 临时源码往返及 `Ctrl+Z` Diff Undo/IME 隔离 | Spec: [19-P14-文件浏览轻量文本编辑施工图.md](specs/19-P14-文件浏览轻量文本编辑施工图.md) | 验收: `npm run typecheck && npm run test:run -- tests/p14-quick-edit-ui.test.ts tests/p6-workbench-diff-search-and-tabs.test.ts tests/p8-workbench-micro-polish.test.ts tests/g2-right-workbench-split.test.ts` | 交接: [P14.4-quick-edit-ui-and-keyboard-isolation.md](handoff/P14.4-quick-edit-ui-and-keyboard-isolation.md)
- [x] **P14.5** 防丢稿生命周期闭环：统一异步关 Tab 协调器（单关/其他/右侧/全部/中键/`Ctrl+W`）、删项目/删 Worktree 预检与外部删 Worktree 孤立草稿保护、主进程关闭守卫与 Renderer 异步保存协调及托盘保活 | Spec: [19-P14-文件浏览轻量文本编辑施工图.md](specs/19-P14-文件浏览轻量文本编辑施工图.md) | 验收: `npm run typecheck && npm run test:run -- tests/p14-quick-edit-lifecycle.test.ts tests/p14-quick-edit-drafts.test.ts` | 交接: [P14.5-quick-edit-lifecycle-and-close-guard.md](handoff/P14.5-quick-edit-lifecycle-and-close-guard.md)
- [x] **P14.6** [CHECKPOINT] 保存后观察视图联动与收口：`onProjectFileSaved` 联动（VCS 轻量刷新、父目录树局部刷新、工作区/Session Diff 刷新、Detached 副窗缓存失效、Agent Turn 基线不变性回归）、核对 `M-P14.1`、全仓验证与收口交接 | Spec: [19-P14-文件浏览轻量文本编辑施工图.md](specs/19-P14-文件浏览轻量文本编辑施工图.md) | 验收: `npm run typecheck && npm run lint && npm run test:run && npm run check:gateway-contract && npm run build` | 交接: [P14.6-quick-edit-sync-and-closure.md](handoff/P14.6-quick-edit-sync-and-closure.md)

---

## 三、推进原则与归档纪律

1. **薄索引 + 单阶段垂直切片**：主文件仅维护全景进度与待执行队列，单阶段控制在 10–15 分钟（`< 1200s`）内可自证闭环，模块细项下沉至 `docs/specs/`；每个大阶段全部闭环并收口后，将已完成的 `- [x]` 明细归档入 [01-已完成阶段归档.md](roadmap/01-已完成阶段归档.md)。
2. **先 `[PLAN]` 冻结再编码**：涉及未授权新依赖、SQLite Schema 迁移或互斥架构选型的大阶段，必须前置 `[PLAN] [CHECKPOINT]` 经确认后再开码；人工实机/真机项一律登记在 [02-人工实机核验清单.md](roadmap/02-人工实机核验清单.md)，严禁混入自动队列。
3. **严守系统不变量**：绝不往用户业务仓落盘临时文件、绝不手改 `src/core/adapters/codex/generated/`、绝不在 `src/core/` 引入 `electron`、绝不做全能编辑器/LSP/内置重型浏览器（详见 [AGENTS.md](../AGENTS.md)）。
