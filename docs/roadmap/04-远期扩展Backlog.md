# 04 - 远期扩展 Backlog（`v0.2.0` / `P10` 候选）

> 返回统筹索引：[../Roadmap.md](../Roadmap.md) · 全局契约：[../architecture.md](../architecture.md)
>
> **准入边界**：以下项来自 Codex / Agy / Cursor / T3 Code 生态演进方向，但涉及 SQLite Schema 扩展、工作区模型重塑或外部诊断归档子系统，**不进入当前 `v0.1.0` 自动推进队列**。统一延后至 `R.FINAL` 发布收敛完成后，以带前置 `[PLAN] [CHECKPOINT]` 的新大阶段立项评估。

| 候选方向 | 来源参考 | 核心价值与前置评估要点 |
|---|---|---|
| **Git Worktree 托管与「Fork 会话到新 Worktree」** | `Codex CLI 0.154–0.162`、`Codex app 26.1021 / 26.1111`、`T3 Code` | 彻底隔离并发会话磁盘写冲突；需规划 Worktree 生命周期、rebase/cherry-pick 已合入清理二次确认、与外部 IDE 定位衔接及左栏层级展示模型 |
| **多目录关联项目与跨仓汇总 Diff** | `Codex app 26.715 / 26.727 / 26.730`、`T3 Code v0.1.12` | 适配前后端分离/微服务多仓联调；需评估 `projects` 表主目录 + 附加目录 Schema 迁移及右栏 VCS 多仓聚合 |
| **Codex 原生 `review/start` 与 `thread/goal/*` 预算联动** | `Codex app 26.519`、`ClientRequest.ts` | 将 Codex 原生 commit/branch/uncommitted 审阅协议与长程 Goal `tokenBudget` 接入本地 Host MCP 会话编排链路 |
| **SQLite FTS5 持久化全文索引与脱敏诊断 ZIP 导出** | `Codex CLI 0.166 / 0.169`、`Cursor 3.11` | 当单机历史突破万级会话时以 FTS5 持久化索引替代 `P9.2a` 内存增量缓存（涉及 DB Schema 迁移），并在 `P9.5` Doctor 面板上扩展一键打包脱敏诊断 ZIP（严格剔除凭证与 Token） |
| **待发截图应用内 Canvas 轻标注弹窗** | `T3 Code v0.1.12–v0.1.16` | 原 `P9.3` 候选，考虑 Windows 系统自带 `Win+Shift+S`/Snipaste 已成熟且 Canvas 高 DPI/文字/撤销维护成本较高，延后至 `v0.2.0` 按需评估 |
