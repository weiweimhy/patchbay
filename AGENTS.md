# AGENTS.md — Patchbay 项目基座

## 1. 项目定位与技术栈锚点

- **定位**：跨 Agent 编排与审阅桌面工作台（**只做编排、全文内联 Diff 审阅、Git/SVN 视图与 Token/Context 观测；绝不做全能代码编辑器 / LSP / 调试器 / 内置重型浏览器**）。
- **已定稿技术栈（待 P0 初始化）**：Electron + TypeScript + React 19 + Vite + Zustand + CodeMirror 6（`@codemirror/merge` `unifiedMergeView`）+ `better-sqlite3` + `node-pty`。
- **底层 CLI 实测基线**：Windows 环境，立项基线为 `agy 1.5.21`（本机现已升级至 `agy 1.6.1`，`agy acp` / `agy usage --json`）与 `codex-cli 0.172.0`（本机现已升级至 `0.179.0`，`codex app-server` / `codex exec --json`）。

## 2. 命令与契约脚本（已实测）

| 用途 | 命令（已实测） | 说明 |
|---|---|---|
| 同步 Codex 协议类型 | `.\scripts\sync-codex-types.ps1`（或 `npm run sync:codex-types`） | 运行 `codex app-server generate-ts --out src/core/adapters/codex/generated` 并跑类型检查（自动探测 `pnpm` / 降级 `npm`） |
| 类型检查 | `npm run typecheck`（安装 `pnpm` 后亦可 `pnpm typecheck`） | 同时校验 `tsconfig.node.json` 与 `tsconfig.web.json` |
| 单元测试（非 watch） | `npm run test:run`（或 `npm test -- --run`） | Vitest 非 watch 模式；设置 `$env:PATCHBAY_LIVE_CLI_SMOKE='1'` 可加跑真实 `agy` / `codex` 只读冒烟 |
| Electron 生产构建 | `npm run build` | `electron-vite build`，输出 `out/main`、`out/preload`、`out/renderer` |
| Electron 开发启动 | `npm run dev` | `electron-vite dev`（Electron 45 + Node 24 ABI，已实测 `better-sqlite3` 与 `@lydell/node-pty` 预编译加载） |
| Codex 健康探针（已实测） | `codex app-server --print-startup-config` | 秒级返回版本号与配置要求 JSON，可用于启动期兼容校验 |

> **生成产物只读边界**：`src/core/adapters/codex/generated/` 由 `codex app-server generate-ts` 生成，**严禁手改**；升级 Codex CLI 后通过同步脚本重新生成。

## 3. 隐形地雷与系统不变量（Gotchas & Invariants）

1. **禁止往用户业务仓库写入任何临时文件**：会话 Diff 基线、自动压缩 Checkpoint、跨 Agent 交接文档、软删回收区必须全部隔离在 `%APPDATA%\patchbay\sessions\<session-id>\`，否则会污染用户的 Git/SVN 工作区。
2. **右侧工作台必须与会话彻底解耦**：右侧栏（文件树、Diff Tabs、VCS/Log、持久化终端）绑定「当前选中项目」而非「活跃会话」；无会话时也必须可独立打开使用。
3. **`agy` 主通道固定走 `agy acp --sandbox --process-per-session`**：不要用 `agy -p` 拼主会话——实测 `-p` 必须带值 `-p="..."` 且搭配 `--disable-slash-commands` 会导致 `--mode plan` 静默失效。
4. **`codex app-server` 握手固定 `capabilities: { experimentalApi: false }`**：只消费稳定协议子集，且必须在单文件 Adapter 内翻译为内部 `UnifiedEvent`，禁止把 Codex 原始 JSON 透传给 UI 或业务层。
5. **`codex exec --json` 必须经 stdin 传 Prompt 并关闭 EOF**：在 Windows 非 TTY 子进程中把 Prompt 当位置参数且不关闭 stdin 会挂死在 `Reading additional input from stdin...`；需传 `-` 从 stdin 写入后立即结束流。
6. **Codex `configWarning` / 非致命 `error` item 不可判为任务失败**：用户本机 `~/.codex/config.toml` 可能存在废弃键告警，Adapter 需将其归类为 `warning` 事件继续执行。
7. **Windows 中文路径与 VCS 编码铁律**：
   - Git 命令强制带 `-c core.quotepath=false -c i18n.logOutputEncoding=utf-8`（防止中文路径八进制转义）；
   - SVN 状态/日志/Blame 一律用 `--xml` 输出并按 UTF-8 解析（彻底绕开 Windows GBK 乱码），且支持在设置页手动配置 `svn.exe` 路径（本机默认不在 `PATH`）；
   - Markdown 链接拦截器必须做 UTF-8 解码与反斜杠规范化，禁止直接丢给系统默认浏览器。
8. **破坏性操作硬护栏**：所有 Discard / Revert All 必须经 UI 二次确认，并先将文件备份至 `sessions/<id>/trash/` 支撑 Undo。
9. **Token 账本永久保留**：TTL 清理仅清理临时缓存与过期基线；`Pinned` 会话免清理，SQLite 中的 `usage_records` 永不随缓存 GC 删除。
10. **Core 零 Electron 依赖与传输解耦（P4 远程预留）**：核心业务逻辑（DAO、配置、Adapter、VCS、Diff、编排）统一放在 `src/core/` 且严禁 `import` 任何 `electron` 模块；`src/main/ipc/` 只做薄转发；Renderer 统一经 `IPatchbayTransport` 通信，事件流统一包裹带单调递增 `seq` 的 `EventEnvelope`。
11. **左栏单层分组边界**：项目分组与项目内对话分组均限定为单层（不支持多层嵌套），删除分组必须走 `ON DELETE SET NULL` 退回未分组，严禁连带删项目或对话。

## 4. 自主与确认边界

- **Always（放手直接做）**：按既定契约与单阶段施工图实现功能、补定向单测、跑类型检查与构建、完成阶段收口后勾选 `docs/Roadmap.md` 并更新交接指针（Roadmap 勾选与交接落盘仅由主脑执行）。
- **Ask First（先确认再做）**：修改 `IAgentAdapter` / `IVcsProvider` 公开契约、变更 SQLite 持久化 Schema、新增第三方重型依赖、调整四大区域核心布局或引入外部写操作（推远程 Git 等）。
- **Never（硬红线）**：手改 `src/core/adapters/codex/generated/`、在 `src/core/` 中引入 `electron` 模块、往用户业务仓落盘临时缓存、读取/打印任何凭证密钥或环境变量、将未运行的测试/检查报为已通过。

## 5. 多模型协作分工

| 角色 | 引擎与推荐档位 | 权限模式 | 适用范围 |
|---|---|---|---|
| **全栈主力（默认）** | `agy` · Gemini 4 Neon（按复杂度用 `medium`/`high`） | 读写 | 架构与 `docs/specs/` 施工图、`src/shared/` 契约、`src/core/` 核心实现与批量单测、`src/renderer/` UI 与 CM6 视图、`src/main/` Electron 壳层、最终验收及 `docs/handoff/` + `docs/Roadmap.md` 收口 |
| **只读顾问（按需）** | `codex`（Plus 配额，默认 `medium`；仅高危安全/协议复核按需用 `high`） | `read-only` | 仅交互主会话显式触发的高危 Review、重大契约第二意见与两轮止损盲测二诊；**不再默认外派写代码、批量单测或机械重构**（自动推进态遇未授权契约/Schema 变更或两轮止损直报 `blocked`） |

- **主力直推原则**：默认以 `agy` 为主控并遵循全局直推策略，仓内 `src/core/` / `src/renderer/` / `src/main/` 实现、重构与批量单测均由 `agy`（含原生子 Agent）直接闭环，仅在高危变更复核或两轮止损时按需调用 Codex 只读协助；若直接以 Codex 启动交互会话，日常轻量修复由 Codex 直做，成块实现、大批量单测与长文按全局 `codex.md` 卸载给 `agy`。
- **调用约定（仅按需触发时）**：若本机已安装 `cross-agent-invoke` 技能脚本，可经 `pwsh -NoProfile -File "$env:USERPROFILE\.agents\skills\cross-agent-invoke\scripts\Invoke-CrossAgent.ps1"` 显式传入 `-Target codex -Caller antigravity -WorkingDir . -Mode read-only -Effort medium -TimeoutSeconds 600 -PromptFile "$env:TEMP\patchbay-<stage>-codex.md" -AsJson`（高危安全/协议复核可按需切 `-Effort high`）；长任务单经 UTF-8 无 BOM 临时文件传入，收回后删除，严禁落盘至项目仓库。
- **隔离与收口留痕**：跨 Agent 调用严禁触碰 `.env*`、`src/core/adapters/codex/generated/`、`docs/Roadmap.md` 与 `docs/handoff/`；外部不可用/限流/超时时直接由主脑兜底，禁重试或因此标 `blocked`。**仅当阶段实际触发跨 Agent 委派时**，在 `docs/handoff/<stage>.md` 的「实证验证记录」中追加 `- 协同执行记录：` 留痕。

## 6. 按需单跳路由表

| 任务场景 | 先读 |
|---|---|
| 查看当前阶段进度与活跃自动推进队列 | [docs/Roadmap.md](docs/Roadmap.md) |
| 查看已完成阶段归档、人工实机核验清单、痛点对照与远期 Backlog | [docs/roadmap/01-已完成阶段归档.md](docs/roadmap/01-已完成阶段归档.md) · [02-人工实机核验清单.md](docs/roadmap/02-人工实机核验清单.md) · [03-核心痛点与任务对照.md](docs/roadmap/03-核心痛点与任务对照.md) · [04-远期扩展Backlog.md](docs/roadmap/04-远期扩展Backlog.md) |
| 了解全局架构、Diff 状态机、Adapter/VCS/DB 契约 | [docs/architecture.md](docs/architecture.md) |
| 核对需求背景、痛点清单与 Non-Goals | [docs/specs/01-背景与需求边界.md](docs/specs/01-背景与需求边界.md) |
| 编写或调试 `agy` / `codex` 协议适配层 | [docs/specs/02-CLI协议PoC实测基线.md](docs/specs/02-CLI协议PoC实测基线.md) |
| 执行 P0 阶段底座开发与验收 | [docs/specs/03-P0底座施工图.md](docs/specs/03-P0底座施工图.md) |
| 执行 P1 工作台、Diff 与双 VCS 开发与验收 | [docs/specs/04-P1工作台与Diff施工图.md](docs/specs/04-P1工作台与Diff施工图.md) |
| 规划或执行 P2 跨 Agent 编排、插件与报表 | [docs/specs/05-P2编排与插件施工图.md](docs/specs/05-P2编排与插件施工图.md) |
| 规划或执行 P3 性能治理、加固与开源发布 | [docs/specs/06-P3打磨与开源发布施工图.md](docs/specs/06-P3打磨与开源发布施工图.md) |
| 规划或执行 P4 远程访问与多端协同 | [docs/specs/07-P4远程访问与多端施工图.md](docs/specs/07-P4远程访问与多端施工图.md) |
| 规划或执行 P5 全工作台面板体验精修 | [docs/specs/08-P5全工作台面板体验精修施工图.md](docs/specs/08-P5全工作台面板体验精修施工图.md) |
| 规划或执行 P6 深度体验升级与状态稳定性治理 | [docs/specs/09-P6深度体验升级与状态稳定性施工图.md](docs/specs/09-P6深度体验升级与状态稳定性施工图.md) |
| 规划或执行 P7 防事故守护、长程运行效率与多窗审阅闭环 | [docs/specs/10-P7防事故守护与长程运行效率施工图.md](docs/specs/10-P7防事故守护与长程运行效率施工图.md) |
| 规划或执行 P8 双引擎协议深化、兼容加固与底层防坑 | [docs/specs/12-P8-双引擎协议深化与工作台微调施工图.md](docs/specs/12-P8-双引擎协议深化与工作台微调施工图.md) |
| 规划或执行 P9 审阅批注闭环、跨会话检索与效率守护 | [docs/specs/13-P9-审阅批注闭环与工作台效率升级施工图.md](docs/specs/13-P9-审阅批注闭环与工作台效率升级施工图.md) |
| 执行发布前全量代码审查、台账修复与收敛闭环（阶段 R） | [docs/specs/11-发布前全量代码审查与收敛施工图.md](docs/specs/11-发布前全量代码审查与收敛施工图.md) |
| 规划或执行阶段 G 全仓架构治理、性能优化与上帝文件拆分 | [docs/specs/14-G-架构治理与性能重构施工图.md](docs/specs/14-G-架构治理与性能重构施工图.md) · [代码体检与优化清单](docs/reviews/代码体检与优化清单.md) · [上帝文件分析与拆分方案](docs/reviews/上帝文件分析与拆分方案.md) |
| 规划或执行 P10 Git Worktree 托管与「Fork 会话到新 Worktree」 | [docs/specs/15-P10-GitWorktree托管施工图.md](docs/specs/15-P10-GitWorktree托管施工图.md) |
| 规划或执行 P11 SQLite FTS5 持久化全文索引与脱敏诊断 ZIP 导出 | [docs/specs/16-P11-FTS5全文索引与脱敏诊断ZIP施工图.md](docs/specs/16-P11-FTS5全文索引与脱敏诊断ZIP施工图.md) |
| 规划或执行 P12 待发截图应用内 Canvas 轻标注弹窗 | [docs/specs/17-P12-待发截图Canvas轻标注施工图.md](docs/specs/17-P12-待发截图Canvas轻标注施工图.md) |
| 规划或执行 P13 GitHub Releases 应用检查更新与 CLI 兼容基线治理 | [docs/specs/18-P13-应用更新检查与CLI兼容治理施工图.md](docs/specs/18-P13-应用更新检查与CLI兼容治理施工图.md) |
| 规划或执行 P14 文件浏览轻量文本快速编辑（Quick Edit，不做 IDE） | [docs/specs/19-P14-文件浏览轻量文本编辑施工图.md](docs/specs/19-P14-文件浏览轻量文本编辑施工图.md) |
| 规划或执行远程接入体验收敛与诊断增强（`R1.1`–`R1.4`） | [docs/specs/21-远程接入体验收敛与诊断增强施工图.md](docs/specs/21-远程接入体验收敛与诊断增强施工图.md) · [docs/guides/远程访问进阶部署参考.md](docs/guides/远程访问进阶部署参考.md) |
| 查看当前发布审查缺陷台账与收敛进度 | [docs/reviews/release-review-ledger.md](docs/reviews/release-review-ledger.md) |
| 查看最近一次跨会话交接背景 | [docs/handoff/P14.6-quick-edit-sync-and-closure.md](docs/handoff/P14.6-quick-edit-sync-and-closure.md) |
