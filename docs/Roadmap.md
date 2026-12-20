# Patchbay Roadmap（统筹薄索引）

> 本文档作为项目路线图唯一入口与 `roadmap-runner` 自动调度清单，遵循三层文档解耦规范：
> - 全局契约：[architecture.md](architecture.md)
> - 默认验证命令：`npm run typecheck && npm run test:run`
> - 模块施工图：[docs/specs/](specs/01-背景与需求边界.md) · 阶段交接：[docs/handoff/](handoff/G.FINAL-architecture-governance-closure.md) · 治理分析：[治理终验报告](reviews/governance-closure-report.md) · [代码体检与优化清单](reviews/代码体检与优化清单.md) · [上帝文件分析与拆分方案](reviews/上帝文件分析与拆分方案.md)

## 当前状态与下一步指针

- **当前阶段**：立项至 G 的 116 项自动阶段已归档；`v0.1.0`（Windows x64）已于 `2026-12-20` 完成隔离实机验收并正式开源发布。
- **最新交接与治理基线**：[Windows RC 验收](handoff/V0.1-RC.md) · [handoff/G.FINAL-architecture-governance-closure.md](handoff/G.FINAL-architecture-governance-closure.md) · [reviews/governance-closure-report.md](reviews/governance-closure-report.md) · [reviews/release-readiness-report.md](reviews/release-readiness-report.md) · [01-已完成阶段归档.md](roadmap/01-已完成阶段归档.md) · [02-人工实机核验清单.md](roadmap/02-人工实机核验清单.md)。
- **下一步直接执行**：按 [人工清单](roadmap/02-人工实机核验清单.md) 择机补齐移动端 PWA / Android 真机联调（Beta），或在 [04-远期扩展Backlog.md](roadmap/04-远期扩展Backlog.md) 中规划 `v0.2.0` / `P10`。

## 细分专题索引（`docs/roadmap/`）

| 细分文档 | 职责与内容 |
|---|---|
| [01-已完成阶段归档.md](roadmap/01-已完成阶段归档.md) | 立项（`Pre.1`–`Pre.4`）、`P0`–`P9`、`R` 与 `G` 共 116 项已闭环阶段明细及全部 `docs/handoff/` 交接链接 |
| [02-人工实机核验清单.md](roadmap/02-人工实机核验清单.md) | 人工 GUI / 移动端真机 / 打包终审核验台账（已核验 16 项桌面端含 `M-RC.1`，待核验 3 项移动端 PWA、1 项 Android 真机；独立于自动队列） |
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

---

## 二、活跃可执行阶段队列（`roadmap-runner` 兼容格式）

> 已闭环的立项、`P0`–`P9`、`R` 与 `G`（共 116 项 `- [x]`）均已完整归档至 [01-已完成阶段归档.md](roadmap/01-已完成阶段归档.md)。当前无活跃待推进自动阶段；后续规划新里程碑（如 `P10`）时，按 `roadmap-runner` 兼容格式在此追加。

---

## 三、推进原则与归档纪律

1. **薄索引 + 单阶段垂直切片**：主文件仅维护全景进度与待执行队列，单阶段控制在 10–15 分钟（`< 1200s`）内可自证闭环，模块细项下沉至 `docs/specs/`；每个大阶段全部闭环并收口后，将已完成的 `- [x]` 明细归档入 [01-已完成阶段归档.md](roadmap/01-已完成阶段归档.md)。
2. **先 `[PLAN]` 冻结再编码**：涉及未授权新依赖、SQLite Schema 迁移或互斥架构选型的大阶段，必须前置 `[PLAN] [CHECKPOINT]` 经确认后再开码；人工实机/真机项一律登记在 [02-人工实机核验清单.md](roadmap/02-人工实机核验清单.md)，严禁混入自动队列。
3. **严守系统不变量**：绝不往用户业务仓落盘临时文件、绝不手改 `src/core/adapters/codex/generated/`、绝不在 `src/core/` 引入 `electron`、绝不做全能编辑器/LSP/内置重型浏览器（详见 [AGENTS.md](../AGENTS.md)）。
