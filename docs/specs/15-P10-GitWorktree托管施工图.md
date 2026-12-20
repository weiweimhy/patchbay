# 15 - P10：Git Worktree 托管与「Fork 会话到新 Worktree」施工图（候选草案）

> 目标版本：`v0.2.0` | 目标周期：按需连续自动推进（5 个垂直切片 `P10.1`–`P10.5`，单阶段 10–15 分钟内自证闭环；前置 `P10.PLAN [PLAN] [CHECKPOINT]`，中途 `P10.2` 与收口 `P10.5` 设 `[CHECKPOINT]`） | 当前状态：**已签认解冻（`G-P10-01 ~ G-P10-05` 全按选项 A 批准），解锁 `P10.1`–`P10.2` 编码**
> 前置契约：[../architecture.md](../architecture.md) · 需求来源：[../roadmap/04-远期扩展Backlog.md](../roadmap/04-远期扩展Backlog.md) · 返回索引：[../Roadmap.md](../Roadmap.md)
> **2026-12-19 监控台签认**：受用户授权，G-P10-01 ~ G-P10-05 全部批准按选项 A（推荐）执行，解锁 P10.1–P10.2 编码（零新表、3 可空列幂等迁移、不改 DiffService.ts）。

---

## 一、P10 交付目标、范围边界与基线约束

### 1.1 核心痛点与能力范围

多会话并行驱动 `agy` / `codex` 修改同一 Git 仓库时，容易出现工作区文件互相覆盖、`.git/index.lock` 竞争与 Diff 归属串台。`P10` 将 Git Worktree 托管与「Fork 会话到新 Worktree」纳入 Patchbay，**严守轻量化编排与审阅定位**（不做 Git 冲突解决器 / 全能 IDE / 远程 PR 流水线）：

- **In Scope（P10 必交付）**：
  1. Git Worktree 全生命周期托管：列表探测（`git worktree list --porcelain`）、新建（默认新分支，防撞名/防 unborn HEAD）、状态观测（dirty / ahead-behind / 常规 merge 与 rebase-cherry-pick 合入提示 / locked / prunable）、安全清理二次确认（防误删运行中会话、Windows 文件锁重试、可选删分支）与失效记录 `prune`。
  2. 会话工作目录（`effectiveCwd`）隔离：新建会话到 Worktree、从已有会话/消息 **Fork 到新 Worktree**（兼容双引擎原生 fork 失败回退 Markdown handoff），以及 Diff、VCS、Baseline、审批、终端、外部 IDE、文件树与链接解析的完整目录透传。
  3. 左栏轻量状态与管理入口（严守**单层分组**不变量 #11）+ 右栏独立 Worktree 作用域切换器（严守**右栏与会话解耦**不变量 #2）。
  4. 宿主 MCP 编排接入：新增只读 `list_worktrees`，扩展 `create_session` 支持可选 Worktree 绑定（含上限防爆盘）。
  5. 非 Git 项目（`svn` / `none`）优雅降级隐藏/禁用，Windows 路径/编码/文件锁/junction 安全边界硬化。
- **Non-Goals（明确不做 / 延后）**：
  1. 不在 Patchbay 内实现交互式 `git merge` / `git rebase` 冲突编辑与三方合并器（仅提供状态诊断与一键复制命令 / 打开终端）。
  2. 不默认自动创建 `node_modules` 等目录 Junction（避免在 Worktree 执行 `npm install` 反向污染主仓依赖；后续按需在 `v0.2.1` 评估显式 `postCreateCommand` 钩子）。
  3. 不向宿主 MCP 暴露 `remove_worktree`（破坏性磁盘删除仅限本机桌面 UI 二次确认）。
  4. 不引入任何新第三方 npm 依赖（零 `package.json` 依赖变更）。

### 1.2 系统不变量与现有基线对齐

1. **零业务仓临时文件（不变量 #1）**：Worktree 目录默认创建在**主仓同盘符外部容器目录**（如 `<repo-parent>\<repo-name>.worktrees\<slug>`），绝不创建在用户 Git 仓库内部，且不向主仓自动写入 `.gitignore` 或 `.patchbay*`。
2. **右栏与会话彻底解耦（不变量 #2）**：`RightWorkbench` 仍绑定 `selectedProjectId`，仅在项目存在 `>= 1` 个 linked worktree 时展示作用域切换器；无活跃会话时仍可独立切换并浏览任意 Worktree 的文件树、VCS、Diff 与终端。
3. **Core 零 Electron 与契约稳定（不变量 #10）**：新增 `GitWorktreeService` 与目录解析逻辑全部置于 `src/core/`，严禁 `import 'electron'`；不修改 `IAgentAdapter` / `IVcsProvider` 公开接口签名；严禁触碰 `src/core/adapters/codex/generated/`。
4. **左栏单层分组（不变量 #11）**：不在 `ProjectNode` 与 `SessionGroup` 之间插入新的 Worktree 嵌套层级，保持单层分组与固定排序不跳动。
5. **网关协议契约同步**：`scripts/export-gateway-contract.mjs` 跟踪 `src/shared/transport.ts` 与 `src/shared/events.ts`。凡修改上述文件的切片（`P10.2` 及必要时的 `P10.5`）必须执行 `npm run export:gateway-contract` 并通过 `npm run check:gateway-contract`。
6. **主仓并发改动冲突隔离提示**：立项时主仓 `main` 存在 4 个未提交改动（`src/core/diff/DiffService.ts`、`src/core/gateway/LocalGatewayServer.ts`、`tests/diff-and-baseline.test.ts`、`tests/gateway-android-p0.test.ts`）。本方案将所有 `effectiveCwd` 解析收敛在调用方（`SessionDiffCoordinator` / `TurnExecutionService`），**全程不修改 `DiffService.ts` 及该两个测试文件**；`LocalGatewayServer.ts` 仅在 `P10.5` 按需做极小补丁（或待主仓合入后再补），最大程度避免合并冲突。

---

## 二、待拍板关键决策清单（`G-P10-01 ~ G-P10-05`）

> 以下决策涉及 SQLite 持久化 Schema、默认磁盘路径与交互边界（命中 `AGENTS.md` §4「Ask First」），须在启动 `P10.1` 编码前由监控台/用户确认。**未特别指定时按推荐选项执行。**

| 编号 | 决策主题 | 选项 A（推荐） | 选项 B | 影响切片与说明 |
|---|---|---|---|---|
| **`G-P10-01`** | **默认 Worktree 存放目录** | **(推荐) 主仓同盘符外部容器目录**：`<parent>\<repo-name>.worktrees\<slug>`（盘符根目录回退 `<drive>\.patchbay-worktrees\<proj8>\<slug>`），支持 `settings.worktreeRootDir` 自定义 | 集中存放于 `%LOCALAPPDATA%\patchbay\worktrees\<projectId>\<slug>`（注意：绝不放 `%APPDATA%\Roaming`） | `P10.1`；A 避免写爆 `C:` 盘、路径更短、同盘 I/O 更快且与主仓物理隔离；B 不在主仓同级建目录但易占 `C:` 盘空间 |
| **`G-P10-02`** | **SQLite Schema 与绑定基数** | **(推荐) `sessions` 表 3 列最小增量（零新表）**：新增可空列 `worktree_path`、`worktree_branch`、`worktree_base_ref` + 索引；实盘列表以 `git worktree list --porcelain` 为唯一真相源，天然支持多会话复用同一 Worktree | 新增 `project_worktrees` 独立表（含 `id`/`managed`/`created_at`），`sessions` 加外键 `worktree_id`（`ON DELETE SET NULL`）并同步修改 `Database.ts` `RESTORE_TABLE_*` | `P10.1`；A 与现仓 `migrateSessionsLineageColumns()` 完全同构、零备份还原表序改造、跨版本双向兼容最好；B 适合后续扩展自定义标签但需维护 DB 与磁盘双源同步 |
| **`G-P10-03`** | **左栏与右栏展示模型** | **(推荐) 左栏徽标 + 管理弹窗；右栏顶栏切换器**：`SessionRow` 显示紧凑 `⎇ branch` 徽标，项目头显示 `WT N` 入口打开 `WorktreeManagerModal`；右栏按项目维护 `selectedWorktreeByProject`，点击会话自动跟随且允许手动独立切回主仓 | 在左栏 `ProjectNode` 下新增 Worktree 折叠子树（Project → Worktree → SessionGroup → Session） | `P10.3` / `P10.4`；A 严格遵守不变量 #2（右栏解耦）与 #11（单层分组）；B 会打破单层分组约束并增加左栏缩进深度 |
| **`G-P10-04`** | **依赖目录复用与合入交互** | **(推荐) 不自动建 `node_modules` Junction；合入仅做状态检测 + 命令复制**：创建后由用户按需在终端安装/链接；面板展示 `merge-base --is-ancestor` 与 `git cherry` 状态及一键复制 `merge`/`rebase` 命令 | 创建时自动对主仓 `node_modules` 建 Windows Junction，并在面板提供一键执行 `git merge` | `P10.1` / `P10.3`；A 零误污染主仓风险且不引入冲突解决 UI；B 在 Worktree 内跑 `npm install` 会直接篡改主仓 `node_modules` |
| **`G-P10-05`** | **MCP 与远端网关权限边界** | **(推荐) MCP 开放只读 `list_worktrees` + `create_session` 可选 `worktree`（受每项目上限保护，默认 `10`），不开放 `remove_worktree`；远端 `RemotePolicyGuard` 仅放行 `listWorktrees`（`readOnly`），增删归 `hostWrites`** | 远端 `controlled` 权限同步允许 `createWorktree`（仍禁 `removeWorktree`） | `P10.2` / `P10.5`；A 与现仓 `deleteSession` / `relocateProject` / `createProject` 均归 `hostWrites` 的最小权限原则一致 |

---

## 三、SQLite Schema 最小增量迁移（按 `G-P10-02` 选项 A）

复用 `src/core/db/Database.ts` 既有的幂等列迁移范式（参照 `migrateSessionsLineageColumns()`）：

- **不修改既有列约束、不重建表、不新增表、不动 `RESTORE_TABLE_INSERT_ORDER` / `RESTORE_TABLE_CLEAR_ORDER`**。
- 在 `PatchbayDatabase.migrate()` 中追加 `this.migrateSessionsWorktreeColumns()`：

```sql
-- 仅在 PRAGMA table_info(sessions) 缺失对应列时执行（幂等）
ALTER TABLE sessions ADD COLUMN worktree_path TEXT NULL;
ALTER TABLE sessions ADD COLUMN worktree_branch TEXT NULL;
ALTER TABLE sessions ADD COLUMN worktree_base_ref TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_sessions_worktree_path
  ON sessions(project_id, worktree_path)
  WHERE worktree_path IS NOT NULL;
```

- **语义与兼容性**：
  - `worktree_path`：`NULL` 表示绑定主仓（`project.rootPath`）；非空时存储 `path.resolve(...)` 后的绝对路径（若项目本身位于 Git 仓库子目录，`worktree_path` 仍记录 **Worktree 根目录**，运行时拼接 `subdirPrefix`）。
  - `worktree_branch` / `worktree_base_ref`：记录创建/绑定时的分支名与基线 ref，用于 UI 快速渲染、目录外部删除后的回溯提示与合入检测参考。
  - **向后兼容**：老 `v0.1.0` 备份经 `restoreFromFile()` 导入时，`commonCols` 自动取交集，新列默认 `NULL`；`usage_records`、`diff_baselines` 均按 `session_id` / `rel_path` 关联，完全无需迁移。
  - **若 `G-P10-02` 最终选 B**：在 `P10.1` 改为新增 `project_worktrees(id, project_id, path UNIQUE, branch, base_ref, managed, created_at)` 与 `sessions.worktree_id TEXT NULL REFERENCES project_worktrees(id) ON DELETE SET NULL`，并同步更新 `RESTORE_TABLE_*`（位于 `projects` 之后、`sessions` 之前）。

---

## 四、Worktree 生命周期与 `effectiveCwd` 透传清单

### 4.1 生命周期状态机与护栏

1. **命名与路径约定**：
   - 自动分支名（用户未填写时）：`wt/<slug>-<4位随机hex>`（如 `wt/fix-auth-a3f1`）。
   - `<slug>` 清洗规则：转小写 ASCII、非法字符替换为 `-`、折叠连续 `-`、去除首尾 `-`/`.`、截断至 `36` 字符；拦截 Windows 保留设备名（`CON`、`PRN`、`AUX`、`NUL`、`COM1`–`COM9`、`LPT1`–`LPT9`）。
   - 完整路径长度校验（Windows）：创建前检查 `targetPath.length <= 180`（为仓库内部深层文件与 `node_modules` 预留 `MAX_PATH` 缓冲），超限时自动缩短 `<slug>` 或提示用户配置更短的 `settings.worktreeRootDir`。
2. **创建（`createWorktree`）**：
   - 校验项目 `vcsType === 'git'` 且 `isGitRepo(project.rootPath)`；校验 `git rev-parse --verify HEAD` 非 unborn HEAD（无提交时拒绝并提示）。
   - 校验 `branch` 未被 `git worktree list` 中任何已有 worktree 检出；默认执行 `git worktree add -b <branch> <targetPath> <baseRef>`（复用已有分支时 `git worktree add <targetPath> <branch>`）。
   - 若为 MCP 调用，额外校验当前项目托管 worktree 数量 `< maxManagedWorktreesPerProject`（默认 `10`）。
3. **Fork 会话绑定（`forkSessionFromMessage`）**：
   - 若 `input.worktree.mode === 'create'`，先建 Worktree 再建会话；**若后续 DB 写入或 handoff 失败，立即回滚移除新建 Worktree 与新分支**。
   - **跨 `cwd` 原生 Fork 边界**：实测 `AgyAcpAdapter.forkExternalSession`（`src/core/adapters/agy/AgyAcpAdapter.ts:L950`）与 `CodexAppServerAdapter.forkExternalSession`（`src/core/adapters/codex/CodexAppServerAdapter.ts:L999`）均已透传 `params.cwd`，但复用运行中的 `sourceRuntime` 可能受限于原进程沙箱根目录。当 `targetCwd !== sourceCwd` 时**跳过 `sourceRuntime` 复用**，走临时客户端或自动降级 `HandoffPackService.forkSessionFromMessage`（并在生成的 Markdown handoff 头部显式注明新 Worktree 路径与分支）。
   - 若源工作区存在未提交改动，弹窗展示非阻塞提示「新 Worktree 基于 `<baseRef>` 创建，不包含当前未提交修改」，**绝不静默执行 `git stash` / `git commit`**。
4. **状态检测与合入提示（`listWorktrees`）**：
   - 复用 `GitProvider.ts` 既有的 `GIT_COMMON_ARGS`（`core.quotepath=false`、`i18n.logOutputEncoding=utf-8`、`maintenance.auto=0`、`gc.auto=0`）与 `GIT_NON_INTERACTIVE_ENV`。
   - 对每个非缺失 Worktree 并行（有界并发）读取：`dirtyCount`（`git status --porcelain=v1 -z`）、`ahead`/`behind`（`git rev-list --left-right --count <base>...HEAD`）、`isMerged`：
     - `ancestor`：`git merge-base --is-ancestor HEAD <base>` 退出码 `0`；
     - `patch-equivalent`：上述非 0 但 `git cherry <base> HEAD` 所有输出行均以 `-` 开头（覆盖 rebase / cherry-pick 合入）；
     - `unmerged`：存在未合入提交（UI 注明：若通过 Squash Merge 合入请人工确认）；
     - `unknown`：缺少可比对基线分支或仓库异常。
5. **清理与防误删（`removeWorktree`）**：
   - **严禁删除主仓（`isMain === true`）**。
   - **运行中会话硬拦截**：复用 `SessionLifecycleService.relocateProject`（`L713-721`）判定，凡绑定会话处于 `running` / `waiting-approval` / `waiting-input` / `isSessionBusy` / `switchingEngine` / 存在待审批，一律拒绝并列出前 2 个会话标题。
   - **清理顺序**：
     1. 关闭绑定到该 Worktree 的空闲 adapter 会话并吊销其 Host MCP endpoint；
     2. 关闭 `cwd` 位于该 Worktree 内的 Patchbay PTY 终端；
     3. 清理 `diffCoordinator` 缓存并调用 `WorkspaceFileLock.evictRootKey(worktreePath)`；
     4. 执行 `git worktree remove [--force] <path>`（遇 Windows `EBUSY` / `Permission denied` 最多重试 3 次，间隔 `300ms`；仍失败则明确提示外部进程占用，**绝不擅自对脏目录执行 `rm -rf`**）；
     5. 成功后清空 SQLite 中对应会话的 `worktree_*` 绑定列（**保留会话记录、消息历史与 `usage_records` 账本**）；
     6. 若用户勾选删除本地分支，默认执行 `git branch -d <branch>`（仅当用户二次确认强制删除未合入分支时用 `-D`）。
   - **删除会话（`deleteSession`）**：默认**仅删会话记录、不删磁盘 Worktree**（避免误删用户尚未合入的代码或其它绑定会话）。

### 4.2 Windows 边界与非 Git 降级矩阵

| 边界场景 | 处理策略 |
|---|---|
| 中文 / 空格 / 特殊字符路径 | 全部 Git 命令带 `GIT_COMMON_ARGS`（`core.quotepath=false`、`i18n.logOutputEncoding=utf-8`）并通过 `execFile`/argv 传参（禁 shell 拼接） |
| 盘符大小写与 8.3 短路径（`RUNNER~1`） | 路径比对统一经 `path.resolve` + `fs.realpathSync.native`（目录缺失时回退 `win32` `toLowerCase()`） |
| Windows 文件锁（`EBUSY` / Defender / 外部 IDE） | 先关内部 adapter 与 PTY 终端，再重试 `git worktree remove` 3 次；失败保留现场并给出明确排查文案 |
| Symlink / Junction 安全 | 复用 `FileTreeService.resolveSafeProjectPath` 既有 `realpath` 逃逸拦截；Worktree 删除走 Git 原生命令，不递归跟随外部 Junction |
| 子目录项目（`--show-prefix` 非空） | `worktree_path` 存 Worktree 根目录，解析 `effectiveRoot` 时自动拼接 `subdirPrefix`；`isGitRepo` 兼容 Worktree `.git` 文件 |
| 外部手动删除目录 | `listWorktrees` 标记 `missing / prunable`，左栏会话与管理弹窗展示警告；提供显式「清理失效记录（`git worktree prune`）」按钮 |
| 非 Git 项目（`svn` / `none`） | UI 隐藏/禁用 Worktree 入口；Core 抛 `WORKTREE_UNSUPPORTED_VCS`；MCP `create_session` 带 `worktree` 参数时直接拒绝且不建孤儿会话 |

### 4.3 `effectiveCwd` 透传清单（基于真实源码核查）

统一新增 `resolveSessionWorkRoot(session, project)` 与 `resolveValidatedProjectWorkRoot(project, worktreePath?)`（严格校验入参 `worktreePath` 必须等于 `project.rootPath` 或属于该项目已注册 Worktree，拒绝任意路径注入）：

- `src/core/services/TurnExecutionService.ts`：`L514`（resume `cwd`）、`L1010`（审批上下文）、`L1191`（sendPrompt `cwd`）、`L1769`（`listSessionDiffsAsync`）、`turnBaselines.begin` 与 `createAdapterCallbacks`（传 `{ ...project, rootPath: effectiveRoot }` 浅拷贝，不改原 `Project`）。
- `src/core/services/SessionDiffCoordinator.ts`：会话级 Diff（`listSessionDiffs*`、`getFileDiff`、`captureBaseline`、`accept*`、`revert*`、`undo*`）走 `effectiveRoot`；项目级 VCS 方法追加可选 `worktreePath?: string | null`。
- `src/core/services/SessionLifecycleService.ts`：`createSession`、`forkSessionFromMessage`（`L1264`）、`deleteProject`、`relocateProject`（`L713-721` 复用 busy 判定）、`resetWorkspaceAfterBackupRestore`（`L1337` 允许仍有效的 Worktree 终端，关闭失效终端）。
- `src/core/handoff/HandoffPackService.ts`：`L194-217`、`L326`（读取目标 `effectiveRoot` 并在 handoff 注明 Worktree），`createNativeForkedSession` / `forkSessionFromMessage` / `createSwitchedSession` 持久化 Worktree 列。
- `src/core/services/ApprovalPolicyService.ts`：`L373`、`L531`、`L541`（规则按 `projectId` 索引，路径校验按 `effectiveRoot`）。
- `src/core/services/SessionReferenceService.ts`（`L701`）、`src/core/export/MarkdownExportService.ts`（`L76`）。
- `src/core/services/PatchbayCore.ts`：`L842`（`getComposerCatalog`）、`L1145-1167`（文件树/读取/搜索/链接解析）、`L1320`（`terminals.create` 已有独立 `cwd` 参数）、`L1571`（`externalIde.open`）。

---

## 五、5 个垂直切片详细施工清单（`P10.1`–`P10.5`）

### P10.1 SQLite 最小增量迁移与 `GitWorktreeService` 底层引擎

- **目标文件**：
  - `src/shared/types.ts`、`src/core/config/SettingsStore.ts`
  - `src/core/db/Database.ts`、`src/core/db/repositories.ts`
  - `src/core/vcs/GitWorktreeService.ts`（新增）、`src/core/utils/WorkspaceFileLock.ts`
- **具体任务**：
  1. 在 `src/shared/types.ts` 定义 `Session` 可选/可空字段（`worktreePath: string | null`、`worktreeBranch: string | null`、`worktreeBaseRef: string | null`）、`WorktreeInfo`、`WorktreeMergeStatus`、`CreateWorktreeInput`、`RemoveWorktreeInput`、`RemoveWorktreeResult`、`PruneWorktreesResult`、`SessionWorktreeBindingInput` 及 `PatchbaySettings` 可选字段（`worktreeRootDir?: string | null`、`maxManagedWorktreesPerProject?: number`）。
  2. 在 `Database.ts` 实现幂等 `migrateSessionsWorktreeColumns()` 并创建部分索引 `idx_sessions_worktree_path`；在 `repositories.ts` 更新 `SessionRow`、`mapSession`、`createSession`、`updateSession`，新增 `listSessionsByWorktreePath(projectId, worktreePath)` 与 `clearWorktreeBinding(projectId, worktreePath)`（Windows 下做规范化路径比对）。
  3. 新增 `GitWorktreeService.ts`：复用 `GIT_COMMON_ARGS` / `GIT_NON_INTERACTIVE_ENV` / `resolveTrustedExecutableAsync` / `runBoundedVcsCommand`，实现 `list`、`create`、`remove`、`prune`、`resolveValidatedWorkRoot`、`buildSlugAndPath`（含保留名/长度/同盘符容器目录/unborn HEAD/分支冲突/子目录前缀/`merge-base --is-ancestor` + `git cherry` 检测/Windows `EBUSY` 3 次重试）。
  4. 在 `WorkspaceFileLock.ts` 增加 `evictRootKey(projectRoot: string)`，供删除 Worktree 时清理 `realRootCache`。
- **定向单测**：`tests/p10-worktree-db-and-service.test.ts`（基于真实临时 Git 仓覆盖创建/列表/中文空格路径/unborn HEAD/重复分支/dirty 与 `ahead-behind`/常规 merge 与 rebase-cherry-pick 检测/删除与可选删分支/外部删除后 prune/非 Git 降级/老库导入兼容/路径越界拒绝）。
- **验收**：`npm run typecheck && npm run test:run -- tests/p10-worktree-db-and-service.test.ts tests/db-and-settings.test.ts tests/vcs-and-links.test.ts`

---

### P10.2 `[CHECKPOINT]` `effectiveCwd` 全链路透传、Fork 回滚与 Transport/IPC 契约

- **目标文件**：
  - `src/shared/types.ts`、`src/shared/ipc.ts`、`src/shared/transport.ts`、`src/shared/events.ts`（按需）
  - `src/core/services/TurnExecutionService.ts`、`src/core/services/SessionDiffCoordinator.ts`、`src/core/services/SessionLifecycleService.ts`、`src/core/services/ApprovalPolicyService.ts`、`src/core/services/SessionReferenceService.ts`、`src/core/services/PatchbayCore.ts`
  - `src/core/handoff/HandoffPackService.ts`、`src/core/export/MarkdownExportService.ts`
  - `src/core/adapters/agy/AgyAcpAdapter.ts`、`src/core/adapters/codex/CodexAppServerAdapter.ts`
  - `src/core/gateway/RemotePolicyGuard.ts`、`src/main/ipc/registerIpc.ts`、`src/preload/index.ts`、`src/preload/index.d.ts`
  - `src/renderer/transport/ElectronIpcTransport.ts`、`src/renderer/transport/WebSocketTransport.ts`
  - `protocol/v1/*`（经 `npm run export:gateway-contract` 自动刷新）
- **具体任务**：
  1. 落实 §4.3 全部 `effectiveCwd` 透传点（**严禁修改 `DiffService.ts`**），并统一使用 `resolveValidatedProjectWorkRoot` 防止任意路径注入。
  2. 在 `PatchbayCore` 暴露 `listWorktrees`、`createWorktree`、`removeWorktree`（含运行中会话硬拦截、关闭空闲 adapter 与受影响终端、清缓存、解绑保留历史与账本）、`pruneWorktrees`。
  3. 扩展 `CreateSessionInput` 与 `ForkSessionInput` 支持可选 `worktree` 参数；实现「先建 Worktree → 再建会话 → 失败回滚清理」原子流；双 Adapter `forkExternalSession` 在 `params.cwd` 跨目录时跳过 `sourceRuntime` 复用，失败自动回退 `HandoffPackService`（在 handoff 中注明 Worktree 信息）。
  4. 打通 `IPatchbayTransport` / IPC / Preload / `WebSocketTransport`；`RemotePolicyGuard` 将 `listWorktrees` 归 `readOnly`，`createWorktree`/`removeWorktree`/`pruneWorktrees` 归 `hostWrites`，并限制远端 `createSession`/`forkSessionFromMessage` 透传 `worktree`。
  5. 运行 `npm run export:gateway-contract` 刷新契约清单与夹具。
- **定向单测**：`tests/p10-worktree-lifecycle-and-cwd.test.ts`（覆盖 `effectiveCwd` 隔离、Diff/VCS 校验、Fork 创建失败回滚、跨 `cwd` 跳过旧进程复用、删 Worktree 拦截运行中会话/关闭终端/保留会话与 `usage_records`、`deleteSession` 不删目录、`resetWorkspaceAfterBackupRestore` 与 `RemotePolicyGuard` 门禁）。
- **验收**：`npm run typecheck && npm run check:gateway-contract && npm run test:run -- tests/p10-worktree-lifecycle-and-cwd.test.ts tests/core-architecture.test.ts tests/core-boundary-coverage.test.ts tests/g4-core-lifecycle-and-diff-services.test.ts`

---

### P10.3 左栏 Worktree 徽标、创建/Fork 弹窗与管理界面（单层分组）

- **目标文件**：
  - `src/renderer/stores/workspaceStore.ts`
  - `src/renderer/components/WorktreeManagerModal.tsx`（新增）、`src/renderer/components/CreateWorktreeDialog.tsx`（新增，或复用轻量弹窗）
  - `src/renderer/components/sidebar/ProjectNode.tsx`、`src/renderer/components/sidebar/SessionRow.tsx`、`src/renderer/components/sidebar/useSidebarContextMenu.ts`、`src/renderer/components/LeftSidebar.tsx`
  - `src/renderer/components/chat/useChatMessageActions.ts`、`src/renderer/styles/02-left-sidebar.css`、`src/renderer/styles/10-modals-settings.css`
- **具体任务**：
  1. 在 `workspaceStore` 维护 `worktreesByProject` 状态与刷新/增删动作（仅对 `vcsType === 'git'` 项目按需拉取）。
  2. `SessionRow` 渲染紧凑 `⎇ <branch>` 徽标（目录缺失时显示警告色与 tooltip）；`ProjectNode` 在存在 linked worktree 时渲染 `WT N` 徽标，点击打开 `WorktreeManagerModal`（**不新增嵌套树层级**）。
  3. 实现 `WorktreeManagerModal`（复用 `ModalShell`、`modalEscapeStack`、`ConfirmDialogHost`）：展示主仓与全部 linked worktree 状态（dirty、ahead/behind、`isMerged` 标签、绑定/运行中会话数）、新建表单、一键复制 `git merge` / `git rebase` 命令、在外部 IDE / 终端打开、失效记录 Prune、安全清理二次确认（运行中硬禁用、dirty 时需勾选强制删除、可选删分支默认不勾选 `-d`/`-D`、远端模式只读禁用写操作）。
  4. 在项目右键菜单新增「管理 Worktree…」「在新 Worktree 中新建会话…」，在会话右键与消息操作菜单新增「Fork 到新 Worktree…」（源仓有未提交改动时展示非阻塞提示；非 Git 项目隐藏/禁用）。
- **定向单测**：`tests/p10-worktree-sidebar-and-modals.test.ts`（覆盖单层分组不变、徽标与缺失态渲染、非 Git 项目隐藏、删除二次确认各种状态门禁、Fork 未提交改动提示与远端只读态）。
- **验收**：`npm run typecheck && npm run test:run -- tests/p10-worktree-sidebar-and-modals.test.ts tests/g2-left-sidebar-split.test.ts && npm run build`

---

### P10.4 右栏独立 Worktree 作用域切换、中栏提示与 Windows 边界联动

- **目标文件**：
  - `src/renderer/stores/workbenchStore.ts`
  - `src/renderer/components/RightWorkbench.tsx`、`src/renderer/components/VcsPanel.tsx`、`src/renderer/components/TerminalPanel.tsx`、`src/renderer/components/workbench/useWorkbenchSync.ts`、`src/renderer/components/workbench/workbenchFileMenu.ts`
  - `src/renderer/components/chat/ChatHeaderBar.tsx`、`src/renderer/components/settings/WorkbenchSettingsTab.tsx`、`src/renderer/styles/06-workbench-hub-activity.css`、`src/renderer/styles/08-vcs-terminal.css`
- **具体任务**：
  1. 在 `workbenchStore` 新增 `selectedWorktreeByProject: Record<string, string | null>`（`null` 表示主仓）。
  2. 在 `RightWorkbench` 顶栏（仅当选中项目存在 `>= 1` 个 linked worktree 时）渲染紧凑 Worktree 切换器：无活跃会话时仍可独立切换（严守不变量 #2）；点击绑定 Worktree 的会话时自动同步作用域，用户亦可手动切回主仓或其它 Worktree。
  3. 切换作用域后，文件树、只读预览、VCS（状态/分支/日志/Blame/Discard/Commit）、新建终端与外部 IDE 打开均透传当前 `worktreePath`；终端 Tab tooltip 标注所在 Worktree 分支；若当前选中的 Worktree 被删除，自动平滑回退主仓并清理对应失效 Tab。
  4. 在 `ChatHeaderBar` 为绑定 Worktree 的会话显示 `⎇ branch` 胶囊（悬停显示完整路径，点击复制路径或打开 `WorktreeManagerModal`）。
  5. 在设置页工作台/通用分区（如已配置 `worktreeRootDir`）补充可选默认 Worktree 根目录路径输入与每项目上限配置（远端只读禁用）。
- **定向单测**：`tests/p10-worktree-workbench-and-windows.test.ts`（覆盖无会话独立切换、会话切换自动跟随与手动覆盖、删除后回退主仓、终端与外部 IDE `worktreePath` 透传、Windows 中文/长路径/大小写归一化边界）。
- **验收**：`npm run typecheck && npm run test:run -- tests/p10-worktree-workbench-and-windows.test.ts tests/g2-right-workbench-split.test.ts tests/windows-boundary-hardening.test.ts && npm run build`

---

### P10.5 `[CHECKPOINT]` 宿主 MCP 编排接入、收口文档与全量回归

- **目标文件**：
  - `src/core/mcp/PatchbayHostMcpServer.ts`、`src/core/services/PatchbayCore.ts`
  - `src/core/gateway/LocalGatewayServer.ts`（仅当远端只读文件接口需透传 `worktreePath` 时做最小补丁，否则不改动）
  - `AGENTS.md`（路由表补 `15-P10` 入口）、`docs/roadmap/02-人工实机核验清单.md`（登记 `M-P10.1`）、`docs/handoff/P10.5-git-worktree-closure.md`（新增）
- **具体任务**：
  1. 在 `PatchbayHostMcpServer` 新增只读工具 `list_worktrees`（归入 `PATCHBAY_HOST_MCP_READ_ONLY_TOOLS`），返回项目下 Worktree 列表与绑定会话 ID。
  2. 扩展 `create_session` 可选 `worktree` 参数（`{ mode: 'create', branch?, baseRef? } | { mode: 'existing', worktreePath }`）；复用 `read-only` 禁止与 `CREATE_RATE_LIMIT`，校验每项目最大托管 Worktree 数上限，创建失败自动回滚不留孤儿；`formatSessionSummary` 在非空时附带 `worktreePath`/`worktreeBranch`/`worktreeBaseRef`；在 `PATCHBAY_HOST_SYSTEM_INSTRUCTION` 中补充简短说明；**不暴露 `remove_worktree`**。
  3. 登记人工实机核验项 `M-P10.1`（Windows 中文路径新建/并发双会话/Fork 到新 Worktree/外部 IDE 打开与占用锁提示/rebase 合入后二次确认清理）。
  4. 执行全量回归与契约校验，产出 `docs/handoff/P10.5-git-worktree-closure.md` 并停机于 `[CHECKPOINT]`。
- **定向单测**：`tests/p10-worktree-mcp-and-remote.test.ts`（覆盖 `list_worktrees`、`create_session` 创建/复用/失败回滚/`read-only` 拒绝/上限拦截/非 Git 拒绝/确认无 `remove_worktree` 暴露）。
- **验收**：`npm run typecheck && npm run check:gateway-contract && npm run test:run && npm run build`

---

## 六、人工实机核验预登记（不进入自动队列）

- **`M-P10.1`**（`P10.5` 收口后由人工在 Windows 实机抽检，不写入 `- [ ] **ID**` 自动行）：
  1. 含中文/空格路径的 Git 仓新建 Worktree 并并行启动 2 个会话（主仓 vs Worktree），确认文件互不覆盖且各自 Diff 独立；
  2. 从中栏消息「Fork 到新 Worktree」（主仓保留 1 个未提交文件），确认非阻塞提示与新会话正常承接上下文；
  3. 切右栏切换器（无活跃会话态）确认文件树、VCS、终端与「在 VS Code 中打开」均指向目标 Worktree；
  4. 用外部 PowerShell 占用 Worktree 目录后尝试删除，确认提示占用且不误删；关闭占用后完成 rebase 合入检测与二次确认清理（验证会话历史与 Token 账本保留）。

---

> **2026-12-19 监控台签认**：受用户授权，G-P10-01 ~ G-P10-05 全部批准按选项 A（推荐）执行，解锁 P10.1–P10.2 编码（零新表、3 可空列幂等迁移、不改 DiffService.ts）。
