# Patchbay

**Patchbay** 是一个面向多项目重度开发者的开源**跨 Agent 编排与审阅桌面工作台**（Windows x64 优先，MIT 开源协议）。

它不试图重造全功能 IDE / LSP / 调试器，而是把本机已有的 CLI Coding Agent（Google Antigravity `agy`、OpenAI `codex`）插在同一块“跳线盘”上，补齐官方客户端在**多项目并发总控、全文内联逐块 Diff、Git/SVN 双版本控制与历史追溯、Token/Context 精准观测与常驻插件栏**上的核心短板。

> 当前版本：**`v0.1.0`**（P0–P3 工程闭环与打包治理已就绪；路线图见 [docs/Roadmap.md](docs/Roadmap.md)）。

## 核心特性

- **跨 Agent 统一驱动、编排与切引擎交接**：通过原生结构化协议同时驱动 `agy acp` 与 `codex app-server` / `codex exec --json`，支持固定引擎会话、声明式跨 Agent 流水线（如 `agy` 实现 → `codex` 只读独立复核）、双向切引擎自动生成交接包，以及 CLI 崩溃检测与一键 `resume` 续接。
- **全文内联逐块 Diff 与 Baseline 快照引擎**：基于 CodeMirror 6 `unifiedMergeView`，每改动文件独立 Tab、全文展示且改动内联在原行下方，支持在「本会话 Agent 改动（Session Baseline）」与「VCS `HEAD`/`BASE`」间切换、**整文件或逐块（Hunk）接受 / 回撤**与 Undo 撤销栈。
- **Git & SVN 双版本控制与历史追溯**：统一抽象支持 Git（强制关闭中文路径八进制转义）与 SVN（全程 `--xml` UTF-8 解析，支持自定义 `svn.exe` 路径与缺失优雅降级），内置改动列表、二次确认安全 Discard（先备份至私有 `trash/`）、Commit Log、单文件 History 与 Blame。
- **四区并行信息架构与零污染隔离**：
  - **左栏**：单层项目分组 + 单层对话分组（固定自定义拖拽排序不跳动），顶部跨项目活跃/Pinned 看板强制携带 **`[项目徽标]` + 引擎图标 + 状态灯**，支持标签筛选与批量整理；
  - **中栏**：实时 Context 进度条、三档权限/只读模式锁（核心层纵深拦截）、中文路径 Markdown 链接站内精准定位与一键导出干净 GFM Markdown；
  - **右栏**：与会话彻底解耦（无会话时亦可独立使用文件树、只读预览、Diff Tabs、VCS 与持久化 PowerShell 终端）；
  - **最右栏（Global Plugin Dock）**：跨项目永久常驻的硬沙箱 `<webview>` 插件栏（支持拖拽排序与自动休眠）；
  - **零业务仓污染**：所有快照、交接包、软删回收区与 SQLite 账本统一隔离在 `%APPDATA%\patchbay\`。
- **Token 账本、双阈值自动压缩与外部 IDE 定位**：`usage_records` 永久落库 SQLite 并提供多维可视化报表与 CSV/JSON 导出；支持绝对 Token 上限（默认 `512k`）+ 上下文窗口比例（默认 `70%`）双阈值自动压缩为 Markdown Checkpoint 及分级 TTL 缓存清理；全工作台右键一键直达 VS Code / Antigravity IDE / Rider / 自定义 IDE 的 `file:line:col`。
- **轻量性能治理**：长对话流、文件树与 Commit Log 采用零依赖虚拟滚动，CM6 Diff Tab 懒挂载 LRU 回收，退出时经 Windows 进程树清理兜底杜绝孤儿进程。

## 四区界面架构

```text
+--------------------+------------------------------------------+------------------------------------+----+
| [跨项目活跃/Pin看板] | [引擎:AGY|模型|思考档] [Context 15.8k/1M] | [Diff:a.ts][Diff:b.cs][VCS][终端]  | 固 |
| ● [游戏客户端] 修UI  | [Token: ↑15k ↓38 | 缓存62%] [导出MD]     | ---------------------------------- | 定 |
| ⏳ [后端API] 审PR   | ---------------------------------------- | a.ts  [✓全部接受] [↩全部回撤] [Undo]| 插 |
| ------------------ |           对话与编排主画布                |  41   const x = 1;                 | 件 |
| [项目树-单层固定序]  |   (中文路径Markdown链接拦截 → 右侧打开)   |  42 - const y = oldCall();         | 栏 |
| ▾ [工作业务]         |                                          |  42 + const y = newCall(); [✓][↩]  |    |
|   ▸ 游戏客户端 [SVN] | ---------------------------------------- |                                    | [P1]|
|   ▸ 后端API [Git]   | [🔒只读 | ✋审批 | ⚡自动] [编排模板 ▾]     |  (无会话时亦可独立浏览文件/VCS/终端) | [P2]|
+--------------------+------------------------------------------+------------------------------------+----+
```

## 前置依赖（Windows）

| 工具 | 必须性 | 说明 |
|---|---|---|
| **Antigravity CLI (`agy`)** | 推荐（与 `codex` 至少安装其一） | 需完成登录并加入 `PATH`；已实测 `agy 1.5.21+`（`agy acp`） |
| **OpenAI Codex CLI (`codex`)** | 推荐（与 `agy` 至少安装其一） | 需完成认证并加入 `PATH`；已实测 `codex-cli 0.172.0+`（`codex app-server` / `exec --json`） |
| **Git (`git`)** | 可选 | 用于 Git 仓库状态、Log、History 与 Blame |
| **Subversion (`svn.exe`)** | 可选 | Windows 默认不在 `PATH`，可在首启向导或设置页指定路径（如 TortoiseSVN CLI），未安装时自动降级 |

首次启动应用时将弹出**环境首启向导**，自动探测以上工具就绪状态并引导完成默认引擎、SVN 路径与外部 IDE 快捷配置。

## 安装与校验（Release 产物）

从 GitHub Releases 下载 Windows x64 产物：

- **安装包（NSIS）**：`Patchbay-0.1.0-win-x64-setup.exe`（支持自定义安装路径，卸载默认保留 `%APPDATA%\patchbay\` 下的历史配置与 Token 账本）
- **免安装便携版（Portable）**：`Patchbay-0.1.0-win-x64-portable.exe`（数据同样隔离在 `%APPDATA%\patchbay\`，不污染业务目录）

下载后建议核对 `SHA256SUMS.txt`：

```powershell
Get-FileHash -Algorithm SHA256 .\Patchbay-0.1.0-win-x64-setup.exe
Get-Content .\SHA256SUMS.txt
```

> **Windows SmartScreen 说明**：`v0.1.0` 开源首版尚未配备商业代码签名证书。首次运行安装程序或便携版时，Windows SmartScreen 可能会提示「Windows 已保护你的电脑」；核对 `SHA256SUMS.txt` 一致后点击「更多信息 → 仍要运行」即可。

## 源码开发与本地打包

需要 **Node.js 24+**（匹配 Electron 45 运行时 ABI）与 npm：

```powershell
# 1. 安装依赖
npm install

# 2. 启动 Electron 开发模式
npm run dev

# 3. 类型检查、单元测试与生产构建
npm run typecheck
npm run test:run
npm run build

# 4. 生成 Windows 解压态冒烟目录 / NSIS + Portable 安装包与校验和
npm run pack:dir
npm run dist:win
npm run checksums:win
```

常用维护脚本：

| 命令 | 说明 |
|---|---|
| `npm run sync:codex-types` | 调用本机 `codex app-server generate-ts` 同步 `src/core/adapters/codex/generated/` 并跑类型检查 |
| `$env:PATCHBAY_LIVE_CLI_SMOKE='1'; npm run test:run` | 启用真实 `agy` / `codex` CLI 只读冒烟测试 |
| `npm run dist:win:nsis` / `npm run dist:win:portable` | 单独构建 Windows NSIS 安装包或 Portable 便携版 |

## 技术栈

- **桌面壳与核心层**：Electron 45 + TypeScript + Node.js（`src/core/` 严守零 `electron` 依赖，面向未来远程传输解耦）
- **渲染层与 Diff**：React 19 + Vite + Zustand + CodeMirror 6 (`@codemirror/merge` `unifiedMergeView`) + xterm.js
- **存储与终端**：`better-sqlite3`（N-API 预编译）+ `@lydell/node-pty`（ConPTY）

## 文档导航

| 文档 | 说明 |
|---|---|
| [CONTRIBUTING.md](CONTRIBUTING.md) | 贡献指南、开发规范、提交格式与核心架构红线 |
| [SECURITY.md](SECURITY.md) | 安全边界、沙箱策略与漏洞上报流程 |
| [CHANGELOG.md](CHANGELOG.md) | 版本变更记录 |
| [AGENTS.md](AGENTS.md) | 面向 AI 协作的项目基座、系统不变量与实测避坑指南 |
| [docs/Roadmap.md](docs/Roadmap.md) | 统筹薄索引与活跃阶段推进队列（归档/实机核验/痛点对照/远期 Backlog 细分于 `docs/roadmap/`） |
| [docs/architecture.md](docs/architecture.md) | 全局架构契约（四区布局、Adapter、Diff 状态机、VCS、缓存/TTL、SQLite Schema） |
| [docs/specs/](docs/specs/01-背景与需求边界.md) | 立项需求边界、CLI 协议 PoC 与各阶段施工图 |

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
