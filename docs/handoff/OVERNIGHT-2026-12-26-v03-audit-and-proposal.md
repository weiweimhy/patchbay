# 夜间无人值守推进交接：`v0.3.0` 深度审计加固与下一代演进提案

- **日期**：2026-12-26
- **状态**：DONE（已全量门禁验证并在隔离 Worktree 分支完成本地提交，严守未推送远端红线）
- **基线提交**：`e08727f`（`v0.2.7` + P0 审计修复）
- **关联提案**：[20-v0.3.0-下一代演进提案与技术预研.md](../specs/20-v0.3.0-下一代演进提案与技术预研.md)

---

## 1. 任务目标与当前阶段

在 `v0.2.7`（15 工具宿主 MCP 桥接、单层分组、Worktree、FTS5 全文索引与 Quick Edit）基础上完成三项闭环：
1. 针对 15 工具 Host MCP 桥接、Worktree 生命周期边界、FTS5 并发检索与 Quick Edit 写回路径执行深度源码审计，修复确认无疑的边界/竞态缺陷并补强高价值自动化回归测试；
2. 基于真实源码体量与 [04-远期扩展Backlog.md](../roadmap/04-远期扩展Backlog.md) 撰写 [20-v0.3.0-下一代演进提案与技术预研.md](../specs/20-v0.3.0-下一代演进提案与技术预研.md)，给出优先级、零破坏架构设计与 4 项待拍板决策闸门（`G-V03-01 ~ G-V03-04`）；
3. 全量门禁跑绿后在当前隔离 Worktree 分支完成干净的本地 `git commit`（不执行 `git push`）。

---

## 2. 深度体检发现与代码加固清单

本次审计聚焦核心后端与并发边界，共定位并修复 **6 项确定性缺陷**，新增 **1 套 7 项端到端/并发回归测试**（[overnight-v03-audit-hardening.test.ts](../../tests/overnight-v03-audit-hardening.test.ts)）：

1. **Host MCP 15 工具边界校验与运行中归档防护（`src/core/mcp/PatchbayHostMcpServer.ts`）**：
   - `update_project` 批量模式（`assignments`）混用单项目字段的护栏原先遗漏了 `groupId` 与 `sortOrder`，现已补齐统一拦截；
   - `create_session` 的 `groupId` 补齐严格类型校验（拒绝非字符串/非空值静默忽略），`create_session` / `fork_session` / `update_session` 的 `title` 统一清理控制字符与换行符；
   - `update_session` 补齐 `pinned`/`archived`/`title` 严格类型校验，并禁止对处于 `hasActiveTurn` 活跃回合中的会话（含调用方自身）执行 `archived: true`；
   - `get_session_review` 按 `MAX_HANDOFF_CONTENT_CHARS` 截断交接文档时增加 UTF-16 代理对边界保护，避免切出孤立高代理字符。
2. **多字节 UTF-8 交接文档有界读取防乱码（`src/core/handoff/HandoffStore.ts`）**：
   - `readBoundedAsync` 截断大体积中文（3 字节）或 Emoji（4 字节）交接文档时，原直接对字节切片调用 `.toString('utf8')` 会在截断边界产生 `\uFFFD` 乱码；改为截断态使用 `StringDecoder('utf8').write(...)` 无损丢弃尾残字节。
3. **Worktree 卸载竞态与原生 Fork 适配器泄漏防护（`src/core/services/SessionLifecycleService.ts`、`src/core/services/PatchbayCore.ts`）**：
   - `forkSessionFromMessage` 隐式继承 `sourceSession.worktreePath` 时，原先未校验 `isWorktreeRemoving(...)` 与磁盘目录存活状态，现已在解析前后双重拦截删除中 Worktree 并在目录缺失时抛出 `WorktreeError('WORKTREE_NOT_FOUND')`；
   - `forkSessionFromMessage` 原生分叉阶段若 `adapter.forkExternalSession` 已成功但后续 `assertNotClosing` / `createNativeForkedSession` 抛出异常，现已补齐 `adapter.closeSession(newSessionId)` 防止适配器会话泄漏；
   - `createSessionWithWorktree` 异步解析绑定后补齐 `relocatingProjects` 与 `isWorktreeRemoving` 复检；
   - `PatchbayCore.writeProjectFile` 与 `PatchbayCore.createTerminal` 补齐 `isWorktreeRemoving`（及 `isDeletingProject`）守卫，防止删除 Worktree 期间并发打开 `r+` 文件句柄或拉起 PTY 进程触发 Windows `EBUSY`。
4. **FTS5 并发冷启检索静默漏召回修复（`src/core/search/SessionFtsIndexService.ts`）**：
   - `querySessionsAsync` 中，若冷态未入库会话（`!hasMeta` 且不在 `dirtyVersionBySession`）被并发检索/后台 reconcile 触发 `indexSessionAsync` 返回 `'superseded'`，原先会误将其推入 `indexedSessionIds` 导致 SQLite 查出 0 行（静默漏召回）；现统一归入 `unindexedSessions` 走实时流式兜底扫描。
5. **Quick Edit 首写部分字节失败回滚修复（`src/core/files/QuickEditService.ts`）**：
   - 编写 0 字节文件回滚回归测试时暴露出真实隐患：若首次 `fh.write(...)` 已向磁盘写入部分字节后抛出 `EIO`/`ENOSPC`，原先因 `mutated` 尚未置 `true` 而跳过回滚直接返回错误，导致文件残留半截脏字节；现当 `!mutated` 时先经同一句柄复读校验磁盘是否仍与 `originalBytes` 逐字节一致，一旦发生实质变更即执行自动回滚（回滚失败则准确报告 `WRITE_INDETERMINATE`）。

---

## 3. `v0.3.0` 演进提案摘要

详见 [20-v0.3.0-下一代演进提案与技术预研.md](../specs/20-v0.3.0-下一代演进提案与技术预研.md)，核心建议如下：

- **Phase 0（P0 前置 · `G2.0` 精准瘦身）**：当前 `ChatPane.tsx`（1,645/1,650）、`PromptComposer.tsx`（981/1,000）、`PatchbayCore.ts`（1,777/1,790）均仅余 5–19 行余量，且 `workbenchStore.ts` 已涨至 3,627 行、`PatchbayHostMcpServer.ts` 达 2,045 行；建议先用 2 个纯重构切片腾出结构空间并补齐 FTS5 WAL checkpoint 与多 Worktree 内存压测。
- **Phase 1（P0 旗舰主线 · 多会话自主编排可观测拓扑 & 聚合审阅台）**：基于 `meta.json` 零 Schema 迁移记录 MCP 派发溯源，新增 `OrchestrationTopologyService` + 懒加载 `OrchestrationTopologyModal`，把多会话并发 Worktree 状态、待审 Diff、待审批卡片与聚合 Token 收口到一个指挥视图。
- **Phase 2（P1 · Codex `review/start` & `thread/goal/*` 稳妥探路 + 手动 Runbook 引擎）**：在严守 `experimentalApi: false` 握手前提下实机探针验证 Codex 审阅/目标协议（不可用时无感降级），并落地隔离 Worktree 的本地 Runbook 模板引擎；定时 Cron 调度与移动端协同升级建议顺延 `v0.3.1`，多目录关联项目延后至 `v0.4.0`。

---

## 4. 仓库与远端事实（交接快照）

- **工作区路径**：`D:/WorkSapce/apps/patchbay.worktrees/patchbay-v0-3-0`
- **当前分支**：`auto/overnight-v03-audit-and-hardening`（无上游追踪分支，基于基线 commit `e08727f`）
- **改动文件列表（共 8 项）**：
  - 修改：`src/core/mcp/PatchbayHostMcpServer.ts`、`src/core/handoff/HandoffStore.ts`、`src/core/services/SessionLifecycleService.ts`、`src/core/services/PatchbayCore.ts`、`src/core/search/SessionFtsIndexService.ts`、`src/core/files/QuickEditService.ts`
  - 新增：`tests/overnight-v03-audit-hardening.test.ts`、`docs/specs/20-v0.3.0-下一代演进提案与技术预研.md`、`docs/handoff/OVERNIGHT-2026-12-26-v03-audit-and-proposal.md`
- **提交与推送状态**：本交接文档与上述全部改动随本轮完成**本地 `git commit`**；**严格未执行 `git push`**，未触碰主仓库工作区。
- **工作区环境备注**：为在隔离 Worktree 中零拷贝复用已编译的 `better-sqlite3` 与 `@lydell/node-pty` 原生依赖，在工作区根建立了 `.gitignore` 已忽略的 `node_modules` 目录联接点（指向主仓 `D:\WorkSapce\apps\patchbay\node_modules`），不进入 Git 跟踪。

---

## 5. 已执行验证与红线核验结果

- **全量门禁命令**：`npm run typecheck && npm run lint && npm run test:run && npm run check:gateway-contract` — **全部通过（退出码 `0`）**：
  - `npm run typecheck`（`tsconfig.node.json` + `tsconfig.web.json` + `tsconfig.test.json`）：通过（0 errors）；
  - `npm run lint`（`eslint src tests`）：通过（0 errors, 0 warnings）；
  - `npm run test:run`：**`165 passed (165)`** 测试文件、**`1681 passed | 2 skipped (1683)`** 用例（2 项 skipped 为需 `PATCHBAY_LIVE_CLI_SMOKE=1` 的实机 CLI 冒烟；新增 `tests/overnight-v03-audit-hardening.test.ts` 7/7 全过）；
  - `npm run check:gateway-contract`：`Gateway contract v1 check passed (7 fixtures, sha256=b5babf4b4940...)`。
- **未运行项说明**：`npm run build` / Electron 实机 GUI 打包与 `PATCHBAY_LIVE_CLI_SMOKE=1` 本轮未运行（按夜间任务指令聚焦后端核心加固与门禁验证）。
- **红线核验**：
  - `src/renderer/components/ChatPane.tsx`：`1,645` 行（`<= 1,650`，未修改）
  - `src/renderer/components/PromptComposer.tsx`：`981` 行（`<= 1,000`，未修改）
  - `src/renderer/components/RightWorkbench.tsx`：`1,331` 行（`<= 1,450`，未修改）
  - `src/core/services/PatchbayCore.ts`：`1,777` 行（`<= 1,790`，public 方法数保持 `153` 不变）
  - `src/core/` 引入 `electron`：`0` 处
  - `src/core/adapters/codex/generated/`、`package.json`、`package-lock.json`、`src/core/db/Database.ts`：`0` 改动

---

## 6. 下一步起点（供用户明早审阅与拍板）

1. 在工作区检视本次本地提交 diff（`git log -n 2 --stat` / `git show HEAD`），确认 6 项审计加固符合预期后按需合入 `main`。
2. 阅读 [20-v0.3.0-下一代演进提案与技术预研.md](../specs/20-v0.3.0-下一代演进提案与技术预研.md) 第四节，拍板 `G-V03-01 ~ G-V03-04` 四项决策闸门，随后即可写入 `docs/Roadmap.md` 并按 `V03.0a → V03.2c` 垂直切片推进 `v0.3.0`。
