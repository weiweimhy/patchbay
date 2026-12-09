# Patchbay Roadmap（统筹薄索引）

> 本文档作为项目路线图唯一入口与 `roadmap-runner` 自动调度清单，遵循三层文档解耦规范：
> - 全局契约：[architecture.md](architecture.md)
> - 默认验证命令：`npm run typecheck && npm run test:run`
> - 模块施工图：[docs/specs/](specs/01-背景与需求边界.md) · 阶段交接：[docs/handoff/](handoff/P9.5-review-annotations-search-and-p9-closure.md) · 审查台账：[docs/reviews/release-review-ledger.md](reviews/release-review-ledger.md)

## 当前状态与下一步指针

- **当前阶段**：`阶段 R 已完成收口停机（R.FINAL [CHECKPOINT] 已冻结定稿，自动队列全部清零）`（Round 1–2 共闭环 80 项阻断/高影响缺陷：`12/12 P0`、`57/57 P1-Core`、`11/11 P1-NonCore`，剩余 15 项 `P2` 均已登记已知局限；`R.FINAL` 全量终验与 `pack:dir` 100% 全绿，报告已冻结为 `READY_FOR_RELEASE`）
- **最新交接与增量基线**：[handoff/R.FINAL-release-readiness-freeze.md](handoff/R.FINAL-release-readiness-freeze.md) · [reviews/release-readiness-report.md](reviews/release-readiness-report.md) · [reviews/release-review-ledger.md](reviews/release-review-ledger.md)。
- **下一步直接执行**：人工审阅 [reviews/release-readiness-report.md](reviews/release-readiness-report.md) 并按 [02-人工实机核验清单.md](roadmap/02-人工实机核验清单.md) 完成 `M-R.FINAL` 最终实机签收（运行 `npm run dist:win` 与 `npm run checksums:win` 并在干净 Windows 环境抽检安装包与双引擎主链路），确认无误后打 Tag 正式发版。

## 细分专题索引（`docs/roadmap/`）

| 细分文档 | 职责与内容 |
|---|---|
| [01-已完成阶段归档.md](roadmap/01-已完成阶段归档.md) | 立项（`Pre.1`–`Pre.4`）与 `P0`–`P7` 共 60 项已闭环阶段明细及全部 `docs/handoff/` 交接链接 |
| [02-人工实机核验清单.md](roadmap/02-人工实机核验清单.md) | 人工 GUI / 移动端真机 / 打包终审核验台账（已手测完成 10 项，待核验 6 项；独立于自动队列） |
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

---

## 二、活跃可执行阶段队列（`roadmap-runner` 兼容格式）

> 已闭环的立项与 `P0`–`P7`（60 项 `- [x]`）已完整迁移至 [01-已完成阶段归档.md](roadmap/01-已完成阶段归档.md)；以下仅保留待自动推进的活跃队列，细化任务与验收口径统一见同行 `Spec:` 施工图。

### P8：双引擎（Agy & Codex）协议深化、兼容加固与底层防坑 *(零新依赖 / 零 Schema 变更 / 严守 `codex/generated/` 只读)*

- [x] **P8.1** Codex `0.175` 兼容加固与服务端交互补全（去 `-c` 迁移 `config` 注入、权限/问答/网络审批、`serverRequest/resolved` 清理与 `CodexErrorInfo`/`model/rerouted` 映射） | Spec: [12-P8-双引擎协议深化与工作台微调施工图.md](specs/12-P8-双引擎协议深化与工作台微调施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/P8.1-codex-0175-compat-and-requests.md)
- [x] **P8.2** 双引擎免会话配额直连、`agy` 错误分类与 `≤ 20%` 低水位预警（`AgyQuotaService` + Codex `account/rateLimits/read` 多组限额、`rate-limit-5h`/`-32002` 分类与胶囊/报表接入） | Spec: [12-P8-双引擎协议深化与工作台微调施工图.md](specs/12-P8-双引擎协议深化与工作台微调施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/P8.2-dual-quota-and-agy-errors.md)
- [x] **P8.3** `agy acp` 协议深挖与双引擎共享审批/异步分叉底座（`autoReview`/多 Hunk 预览、按模型思考档持久化、宿主 MCP 超时告警、原生 `session/fork` 与共享审批 UI） | Spec: [12-P8-双引擎协议深化与工作台微调施工图.md](specs/12-P8-双引擎协议深化与工作台微调施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/P8.3-agy-acp-deep-protocol-and-shared-approvals.md)
- [x] **P8.4** Codex 协议深化与双引擎审阅/分叉/速度档对齐（Guardian `autoApprovalReview` 与 `fileChange/patchUpdated` 防御解析、原生 `thread/fork` 含 `lastTurnId`、`serviceTiers` 与 `reasoningSummary`） | Spec: [12-P8-双引擎协议深化与工作台微调施工图.md](specs/12-P8-双引擎协议深化与工作台微调施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/P8.4-codex-deep-protocol-and-tiers.md)
- [x] **P8.5** 工作台高频微调（终端 OSC 实时标题、设置页 `Ctrl+F` 聚焦高亮、超大非图片文件降级路径引用、运行中切模型提示、只读 CSV 表格 500 行分页与 Markdown 视图偏好记忆） | Spec: [12-P8-双引擎协议深化与工作台微调施工图.md](specs/12-P8-双引擎协议深化与工作台微调施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/P8.5-workbench-micro-polish.md)
- [x] **P8.6a** 对话流审阅体验四项打磨（Steer 分段与压缩期排队、冷启动 24h 中断会话恢复横幅、已完成/失败回合过程折叠保 `Ctrl+F` 展开、中止回合异步基线保 Diff 加固） | Spec: [12-P8-双引擎协议深化与工作台微调施工图.md](specs/12-P8-双引擎协议深化与工作台微调施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/P8.6a-chat-review-polish.md)
- [x] **P8.6b** [CHECKPOINT] Git/Windows 底层防坑、200 行变更分页、单坏文件容错与 P8 回归收口（防 `gc` 锁仓、GB18030 解码、大小写改名回撤护栏、`SessionMessageStore` 降级与原子写） | Spec: [12-P8-双引擎协议深化与工作台微调施工图.md](specs/12-P8-双引擎协议深化与工作台微调施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/P8.6b-dual-engine-protocol-and-p8-closure.md)

### P9：审阅批注闭环、跨会话全局检索与工作台效率守护 *(零新依赖 / 零 Schema 变更)*

- [x] **P9.1** CM6 Diff 行内审阅批注闭环（含独立审阅窗跨窗同步回发）、5MB 有界图片与 SVG 双态 Diff 对比及变更列表测试文件筛选 | Spec: [13-P9-审阅批注闭环与工作台效率升级施工图.md](specs/13-P9-审阅批注闭环与工作台效率升级施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/P9.1-diff-review-comments-and-image-diff.md)
- [x] **P9.2a** 跨会话全局全文搜索与最近搜索历史弹窗（零 Schema 内存 LRU 有界 `SessionSearchService`、排除侧聊碎片、`Ctrl+Shift+F` 直跳轮次） | Spec: [13-P9-审阅批注闭环与工作台效率升级施工图.md](specs/13-P9-审阅批注闭环与工作台效率升级施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/P9.2a-global-session-search.md)
- [x] **P9.2b** 左栏总控流增强：单层分组置顶、会话 Snooze 自动唤醒与 `Ctrl+Shift+Enter` Send & Move On | Spec: [13-P9-审阅批注闭环与工作台效率升级施工图.md](specs/13-P9-审阅批注闭环与工作台效率升级施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/P9.2b-sidebar-pin-snooze-and-move-on.md)
- [x] **P9.3** 输入编排深化与剪贴板加固（Prompt 暂存箱 Stash、追问队列单条切模型/保附件/斜杠分流、一键「压缩并发送」、图文混贴与 Markdown 表格复制加固） | Spec: [13-P9-审阅批注闭环与工作台效率升级施工图.md](specs/13-P9-审阅批注闭环与工作台效率升级施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/P9.3-composer-stash-queue-and-clipboard.md)
- [x] **P9.4** 侧聊整段回引（复用 `ChatQuoteItem`）、Always-on Skill 常驻模式（兼容 `/` 与 `$`）与既有 Context 浮层单轮/累计拆解联动 | Spec: [13-P9-审阅批注闭环与工作台效率升级施工图.md](specs/13-P9-审阅批注闭环与工作台效率升级施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/P9.4-sidechat-always-on-skill-and-context.md)
- [x] **P9.5** [CHECKPOINT] 远程防休眠守护（`PowerAwakeGuard`）、远端新设备安全告警与强杀 Force Stop、零凭证 Patchbay Doctor 自检面板及 P9 回归收口 | Spec: [13-P9-审阅批注闭环与工作台效率升级施工图.md](specs/13-P9-审阅批注闭环与工作台效率升级施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/P9.5-review-annotations-search-and-p9-closure.md)

### R：发布前全量代码审查、缺陷修复与收敛闭环 *(8 维度全仓审计 P0–P9，未达标自动循环，上限 4 轮)*

- [x] **R1.1** Round 1 全仓审查 1/7：只读审计 `src/shared/`、`src/main/`、`src/preload/`、打包配置、CI 与 `scripts/` 并写入台账 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck` | [交接](handoff/R1.1-shared-main-preload-build-audit.md)
- [x] **R1.2** Round 1 全仓审查 2/7：只读审计 `src/core/` 引擎协议适配（不含 `codex/generated/`）、会话编排、SQLite 持久化与备份/导入模块 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck` | [交接](handoff/R1.2-core-adapters-orchestration-db-audit.md)
- [x] **R1.3** Round 1 全仓审查 3/7：只读审计 `src/core/` Diff/VCS、远端安全网关、审批规则与插件/文件/终端/压缩导出模块 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck` | [交接](handoff/R1.3-core-diff-vcs-gateway-plugins-audit.md)
- [x] **R1.4** Round 1 全仓审查 4/7：只读审计 `src/renderer/` 壳层、IPC/WS 传输、Zustand Stores、Hooks、左栏与全局交互原语 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck` | [交接](handoff/R1.4-renderer-shell-transport-stores-sidebar-audit.md)
- [x] **R1.5** Round 1 全仓审查 5/7：只读审计 `src/renderer/` 对话中栏、输入编排、追问队列、Workflow、切引擎、流式渲染与 Markdown 链接模块 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck` | [交接](handoff/R1.5-renderer-chat-composer-streaming-audit.md)
- [x] **R1.6** Round 1 全仓审查 6/7：只读审计 `src/renderer/` 右侧独立工作台、CM6 内联 Diff、VCS 与持久化终端模块 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck` | [交接](handoff/R1.6-renderer-workbench-diff-vcs-terminal-audit.md)
- [x] **R1.7** Round 1 全仓审查 7/7：只读审计 `src/renderer/` 设置/插件/报表/导入/远端弹窗、移动端 PWA、CSS 冲突与 `tests/` 覆盖盲区 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck` | [交接](handoff/R1.7-renderer-modals-mobile-css-tests-audit.md)
- [x] **R1.8** Round 1 台账去重定级、执行 `npm run pack:dir` 校验原生模块完整性并核对后续修复队列 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run build` | [交接](handoff/R1.8-ledger-triage-pack-dir-and-fix-plan.md)
- [x] **R1.F1** Round 1 缺陷修复 1a（Main/Shared/Plugin/IDE/Terminal 10 项：`RV-001`–`RV-007`、`RV-035`、`RV-042`、`RV-045`）并补回归单测 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/R1.F1-main-shared-plugin-ide-terminal-fixes.md)
- [x] **R1.F1b** Round 1 缺陷修复 1b（Core 双引擎适配/Stdio/MCP/探测与导入 9 项：`RV-012`–`RV-015`、`RV-019`、`RV-020`、`RV-025`–`RV-027`）并补回归单测 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/R1.F1b-core-adapters-mcp-probe-import-fixes.md)
- [x] **R1.F1c** Round 1 缺陷修复 1c（Core `PatchbayCore`/看门狗/备份还原/TTL 10 项：`RV-011`、`RV-016`–`RV-018`、`RV-021`–`RV-024`、`RV-028`、`RV-043`）并补回归单测 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/R1.F1c-core-lifecycle-watchdog-backup-ttl-fixes.md)
- [x] **R1.F1d** Round 1 缺陷修复 1d（Core 远端网关/Diff/VCS/附件路径与安全测试守卫 10 项：`RV-033`、`RV-034`、`RV-036`–`RV-041`、`RV-044`、`RV-090`）并补回归单测 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/R1.F1d-core-gateway-diff-vcs-and-security-tests.md)
- [x] **R1.F2** Round 1 缺陷修复 2a（Renderer 壳层/传输/Store/快捷键 6 项核心 `RV-048`–`RV-053` 与顺手 `RV-054`–`RV-055`）并补回归单测 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/R1.F2-renderer-shell-transport-stores-shortcuts-fixes.md)
- [x] **R1.F2b** Round 1 缺陷修复 2b（Renderer 对话中栏/输入编排/队列/侧聊 10 项核心 `RV-058`–`RV-067` 与顺手 `RV-068`–`RV-071`）并补回归单测 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/R1.F2b-renderer-chat-composer-queue-sidechat-fixes.md)
- [x] **R1.F3** Round 1 缺陷修复 3a（Renderer 右栏工作台/CM6 Diff/VCS/终端 7 项核心 `RV-074`–`RV-080` 与顺手 `RV-081`–`RV-082`）并补回归单测 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/R1.F3-renderer-workbench-diff-vcs-terminal-fixes.md)
- [x] **R1.F3b** Round 1 缺陷修复 3b（Renderer 弹窗/插件/远端/移动端/CSS 6 项核心 `RV-084`–`RV-089` 与顺手 `RV-091`–`RV-093`）并补回归单测 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/R1.F3b-renderer-modals-mobile-css-fixes.md)
- [x] **R1.V1** Round 1 独立复审 1/2：对抗式复核 Main/Shared/Core/工程层全部 `fixed-pending-verify` 修复与调用方回归 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run` | [交接](handoff/R1.V1-backend-security-core-verification.md)
- [x] **R1.V2** Round 1 独立复审 2/2：对抗式复核 Renderer/移动端/样式层全部 `fixed-pending-verify` 修复与跨面板回归 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run` | [交接](handoff/R1.V2-renderer-mobile-css-verification.md)
- [x] **R1.G** Round 1 发布门禁总评与自动循环调度：核算 5 大发布标准与 `pack:dir`，达标放行 `R.FINAL`，未达标在 `R.FINAL` 前动态追加下一轮循环（上限 4 轮） | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/R1.G-round1-gate-and-round2-dispatch.md)
- [x] **R2.F1** Round 2 定向修复（Core/Main/工程层）：清零台账剩余 open 的 P0 与 P1-Core 缺陷（`RV-011`、`RV-012`、`RV-033`、`RV-022`、`RV-095`）并补回归单测 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/R2.F1-core-security-restore-fixes.md)
- [x] **R2.F2** Round 2 定向修复（Renderer/移动端/样式层）：清零台账剩余 open 的 P1-Core 缺陷（`RV-088`）并补回归单测 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/R2.F2-renderer-mobile-storage-key-fix.md)
- [x] **R2.V1** Round 2 独立对抗复审：核验全部 `fixed-pending-verify` 修复提交、关联调用方与回归测试并排查新引入隐患 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run` | [交接](handoff/R2.V1-round2-adversarial-verification.md)
- [x] **R2.G** Round 2 发布门禁总评与循环调度：核算 5 大发布标准与 `pack:dir`，达标放行至 `R.FINAL`，未达标则追加下一轮（满 4 轮熔断阻塞） | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/R2.G-round2-gate-ready-for-release.md)
- [x] **R.FINAL** [CHECKPOINT] 发布就绪收口：冻结 `docs/reviews/release-readiness-report.md`、执行全量构建与 `pack:dir` 终验并停机等待最终发版签收 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | [交接](handoff/R.FINAL-release-readiness-freeze.md)

---

## 三、推进原则与归档纪律

1. **薄索引 + 单阶段垂直切片**：主文件仅维护全景进度与待执行队列，单阶段控制在 10–15 分钟（`< 1200s`）内可自证闭环，模块细项下沉至 `docs/specs/`；每个大阶段全部闭环并收口后，将已完成的 `- [x]` 明细归档入 [01-已完成阶段归档.md](roadmap/01-已完成阶段归档.md)。
2. **先 `[PLAN]` 冻结再编码**：涉及未授权新依赖、SQLite Schema 迁移或互斥架构选型的大阶段，必须前置 `[PLAN] [CHECKPOINT]` 经确认后再开码；人工实机/真机项一律登记在 [02-人工实机核验清单.md](roadmap/02-人工实机核验清单.md)，严禁混入自动队列。
3. **严守系统不变量**：绝不往用户业务仓落盘临时文件、绝不手改 `src/core/adapters/codex/generated/`、绝不在 `src/core/` 引入 `electron`、绝不做全能编辑器/LSP/内置重型浏览器（详见 [AGENTS.md](../AGENTS.md)）。
