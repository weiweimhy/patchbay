# Changelog

本文件遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [0.1.0] - 2026-12-04

Patchbay 首个开源发布版本，完成跨 Agent 编排、全文内联逐块 Diff、Git/SVN 双版本控制、Token/Context 观测、性能治理与 Windows 打包交付闭环。

### Added

- **P0 工程底座与双引擎原生协议闭环**：
  - 建立 Electron 45 + React 19 + TypeScript + Zustand 桌面工程，严格保持 `src/core/` 零 `electron` 依赖并抽象 `IPatchbayTransport` 与带单调 `seq` 的 `EventEnvelope` 环形缓冲。
  - 落地 `%APPDATA%\patchbay\` 私有数据目录、SQLite 7 表（`better-sqlite3`）与 `settings.json` 配置管理。
  - 实现 `AgyAcpAdapter`（`agy acp --sandbox --process-per-session`）与 `CodexAppServerAdapter`（`codex app-server` + `generate-ts` 强类型绑定），配套 `ProbeService` 本地工具链健康探针与 `scripts/sync-codex-types.ps1` 同步脚本。
- **P1 核心工作台、全文内联 Diff 与双 VCS**：
  - 多项目总控左栏：单层项目分组与单层对话分组（固定自定义拖拽排序、`ON DELETE SET NULL` 安全删组）、跨项目活跃/Pinned 看板（强制 `[项目徽标]` + 引擎图标 + 状态灯）、Tag 筛选与批量会话整理。
  - 增强对话中栏：实时 Context 进度条、三档权限/只读模式锁、安全 Markdown 渲染与 UTF-8 中文路径链接站内右侧定位、一键导出干净 GFM Markdown。
  - 独立右侧工作台：彻底与会话解耦的文件树、只读预览与持久化 PowerShell 终端（`@lydell/node-pty` + xterm.js）。
  - 全文内联 Diff 与 Baseline 快照引擎：CodeMirror 6 `unifiedMergeView` 多文件 Tab、Session Baseline / VCS `HEAD`/`BASE` 双基线切换、逐块（Hunk）与整文件 Accept/Revert、外部冲突检测与软删 `trash/` Undo 栈。
  - Git & SVN 统一 VCS 视图：Git 强制关闭路径八进制转义，SVN 统一 `--xml` UTF-8 解析与可配置 `svn.exe` 路径；内置改动列表、二次确认安全 Discard、Commit Log、单文件 History 与 Blame。
  - 双阈值自动上下文压缩（绝对 Token 上限 + 窗口比例上限，支持按引擎/模型覆盖）与分级 TTL 缓存清理（`Pinned`/`neverExpire` 豁免、`usage_records` 永久保留）。
- **P2 跨 Agent 编排、全局插件与可观测报表**：
  - 实现 `CodexExecAdapter`、`WorkflowTemplateLoader` 与 `WorkflowOrchestrator` 状态机，内置 2 套跨 Agent 模板（如 `agy` 实现 → `codex` 只读 Review）及中栏 `WorkflowCanvas` + 交接文档抽屉。
  - 支持会话引擎锁定、双向切引擎生成交接包续接（`HandoffPackService` + `SwitchEngineModal`）与父子会话溯源。
  - 新增最右侧永久常驻 `GlobalPluginDock` 与主进程 `PluginSecurityGuard` 硬沙箱隔离（支持拖拽排序、缩放与自动休眠）。
  - 新增多维 Token 账本聚合分析（`UsageAnalyticsService` + `UsageReportModal`）、配额快照与 CSV/JSON 导出。
  - 新增 `ExternalIdeService`（VS Code / Antigravity IDE / JetBrains Rider / 自定义 IDE 预设与无 Shell 安全参数数组唤起）并接入全工作台右键菜单。
- **P3 性能治理、Windows 硬化与开源首版发布**：
  - 长对话流、文件树与 Commit Log 接入零依赖虚拟滚动，CM6 Diff Tab 支持激活态懒挂载与 LRU 回收，输出流与终端缓冲实施裁剪上限。
  - 新增 Agent CLI 崩溃检测、一键 `resume` 续接与 Windows 退出进程树防孤儿清理（`ShutdownCoordinator` + `taskkill /T /F /PID`）。
  - 全面硬化 Windows 边界：中文空格/长路径/跨盘符/盘符相对路径防护、CRLF/LF 与 UTF-8 BOM 保真、SVN 缺失降级、PowerShell 无 BOM UTF-8 初始化与核心层只读模式纵深防御。
  - 新增 `electron-builder` Windows NSIS 安装包与 Portable 便携版打包配置（`npmRebuild: false`、`better-sqlite3` 与 `@lydell/node-pty` ASAR 解包适配）、应用图标、首启环境引导向导、GitHub Actions CI/Release 工作流、`SHA256SUMS.txt` 校验脚本与 MIT 开源治理文档。
