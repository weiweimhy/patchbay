# Patchbay

简体中文 | [English](README.en.md)

**Patchbay** 是一个面向多项目开发者的开源**跨 Agent 编排与审阅桌面工作台**（Windows x64 优先，MIT License）。

它不试图重造全功能 IDE / LSP / 调试器，而是把本机已有的 CLI Coding Agent（Google Antigravity `agy`、OpenAI `codex`、WorkBuddy，**只需安装并登录其一即可使用**）插在同一块“跳线盘”上，补齐官方客户端在**多项目并发总控、全文内联逐块 Diff 与批注闭环、Git/SVN 双版本控制与历史追溯、Token/Context 与配额精准观测、长程运行守护及常驻插件栏**上的核心短板。

> **发布状态**：**`v0.4.0` 已于 `2026-12-29` 正式发布**（目标平台 **Windows 10/11 x64**）。当前已完成 `P0`–`P14`、`R` 两轮审查、`G` 全仓治理及 `v0.3.0`–`v0.4.0` 编排与三引擎演进（含 **WorkBuddy 第三引擎与官方国内/海外/企业专有域认证接入**、右侧文件/Diff 划词一键引用至主对话与侧边聊天、远程接入分层自检与开机静默托盘、多任务内存驻留治理与前后端统一 Token 速率统计、VCS 分支/Worktree 标识全局实时同步、多会话编排拓扑台、本地 Runbook 引擎、宿主 MCP 17 工具、Git Worktree 托管、FTS5 全文索引、应用内 SHA-256 校验一键更新及文件浏览 Quick Edit），可在 [GitHub Releases](https://github.com/weiweimhy/patchbay/releases) 下载 NSIS 安装包与 Portable 便携版（附 `SHA256SUMS.txt`）。进度与核验边界见 [docs/Roadmap.md](docs/Roadmap.md) 与 [docs/roadmap/02-人工实机核验清单.md](docs/roadmap/02-人工实机核验清单.md)。

## 三步上手（仅需一个 CLI，首轮建议只读）

你**无需**同时配置 `agy` 与 `codex`；仅安装并登录其中任意一个 CLI 即可跑通完整审阅流程（Git 与 SVN 均为可选）。

1. **准备单一 CLI 并启动**：确认本机已安装并登录 `agy` 或 `codex`（任选其一且已加入 `PATH`）。首次启动 Patchbay 时会弹出**环境首启向导**，自动检测本机 CLI、Git/SVN 与外部 IDE 就绪状态（后续可随时在设置页运行 **Patchbay Doctor** 脱敏自检）。
2. **添加项目，主动切换到只读**：在左侧添加项目并新建会话。出厂默认是审批模式（`approve-edits`），请在发送第一条消息前选择「只读」（`read-only`）。会话权限不限制你在独立终端里手动执行的命令。
3. **首轮对话与右侧审阅**：先发送一条代码阅读或问题排查指令，在右侧独立工作台浏览文件树、只读预览、Git/SVN 改动或终端；熟悉交互后再按需切至 **`✋ 审批（Approval）`** 模式执行受控改动与全文内联逐块 Diff 审阅。

## 安装渠道、可信来源与校验（Windows x64）

- **官方可信来源**：请**仅**通过官方仓库获取源码或后续发布的预编译产物，切勿从第三方镜像或搬运站下载未校验文件：
  - 官方仓库：[https://github.com/weiweimhy/patchbay](https://github.com/weiweimhy/patchbay)
  - 官方发布页：[https://github.com/weiweimhy/patchbay/releases](https://github.com/weiweimhy/patchbay/releases)
- **Windows x64 双包产物（`v0.4.0`）**：
  - **安装包（NSIS）**：`Patchbay-0.4.0-win-x64-setup.exe`（支持自定义安装路径，卸载默认保留 `%APPDATA%\patchbay\` 下的历史配置与 Token 账本）
  - **免安装便携版（Portable）**：`Patchbay-0.4.0-win-x64-portable.exe`（数据同样隔离在 `%APPDATA%\patchbay\`，不污染业务目录）
- **双包 SHA-256 校验**：下载产物后请务必将所下载的 NSIS 安装包与/或 Portable 便携版与同版本官方 `SHA256SUMS.txt` 逐字符核对一致：

```powershell
# 核对 NSIS 安装包与 Portable 便携版的 SHA-256（如仅下载其一，仅保留对应文件名即可）
Get-FileHash -Algorithm SHA256 .\Patchbay-0.4.0-win-x64-setup.exe, .\Patchbay-0.4.0-win-x64-portable.exe
Get-Content .\SHA256SUMS.txt
```

- **未签名二进制风险与 Windows SmartScreen 说明**：
  - 当前开源版本（`v0.4.0`）尚未配备商业代码签名证书，操作系统无法通过商业发布者证书链验证二进制身份，首次运行时 **Windows SmartScreen** 或安全软件可能发出未签名拦截警告。
  - **请勿盲目忽略或绕过系统安全警告**。除坚持仅从官方 GitHub Releases 下载并核对 `SHA256SUMS.txt` 外，如果你的安全策略或使用环境不接受未签名可执行文件，请直接审查本仓库源码并在本地自行构建（`npm ci` 后执行 `npm run dev` 或 `npm run dist:win`）。

## 数据流与隐私边界

- **本地数据隔离与零业务仓污染**：会话历史、Diff 基线快照、跨 Agent 交接包、软删回收区（`trash/`）与 SQLite 账本（`usage_records`）全部隔离在本机 `%APPDATA%\patchbay\`，**不向用户业务代码仓库写入任何临时文件**。
- **零内置遥测**：Patchbay 自身不收集用户源码、对话或 Token 数据，无内置云端统计与遥测上传；**Patchbay Doctor** 诊断输出经过脱敏，分享前仍请检查输出。
- **外部通信透明说明**：
  - **模型对话与上下文**：由你本机已登录的外部 CLI（`agy` / `codex`）按其各自的本机账号配置与上游服务商（Google / OpenAI）隐私条款发送至对应服务端；
  - **更新与 CLI 版本检查**：桌面端默认启动后及运行期间按周期/窗口聚焦静默只读请求 GitHub Releases API（2h 冷却，失败 10 分钟退避，可在「设置 → 常规与外观 → 版本与更新」随时关闭）；仅在你手动点击「检查 CLI 新版」时只读查询 npm registry / GitHub Releases API；
  - **插件栏（Global Plugin Dock）**：仅在你主动固定第三方网页插件时，由硬沙箱独立分区的 `<webview>` 与对应网页服务方通信；
  - **远端安全网关**：默认关闭，仅在你显式启用并自行配置私网或隧道时监听访问。
- 完整安全边界、只读锁纵深防御与漏洞私密上报方式见 [SECURITY.md](SECURITY.md)。

## 移动端与远程访问状态（Beta — 当前不推荐启用）

> **实验性警告**：远端安全网关、移动端 PWA 与原生 Android 伴侣客户端（独立仓库 `patchbay-android`）目前仍为 **Beta** 状态。截至当前，**移动端 PWA（`M-P4.3b` / `M-P5.2` / `M-P6.2`）与原生 Android 真机联调（`M-AND.1`）尚未完成实机核验**（详见 [docs/roadmap/02-人工实机核验清单.md](docs/roadmap/02-人工实机核验清单.md)）。
>
> **当前不推荐在日常工作或含敏感代码的环境中启用该功能**，且切勿直接暴露至公网；仅建议开发者在受控本地/私网测试环境中按需试验。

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

## 核心特性

- **双引擎原生协议深度驱动、编排与切引擎交接**：
  - 同时驱动 `agy acp` 与 `codex app-server` / `codex exec --json`，支持固定引擎会话、声明式跨 Agent 流水线（如 `agy` 实现 → `codex` 只读独立复核）、双向切引擎自动生成交接包、原生异步会话分叉（`fork`）与父子溯源；
  - 支持运行中 `steer` 追问分段、追问队列（单条可切模型/保附件/斜杠分流）、Prompt 暂存箱（Stash）、侧聊整段回引、Always-on Skill 常驻模式、一键「压缩并发送」与 CLI 崩溃后 `resume` 续接。
- **全文内联逐块 Diff、批注闭环与多窗独立审阅**：
  - 基于 CodeMirror 6 `unifiedMergeView`，每改动文件独立 Tab、全文展示且改动内联在原行下方，支持在「本会话 Agent 改动（Session Baseline）」与「VCS `HEAD`/`BASE`」间切换、**整文件或逐块（Hunk）接受 / 回撤**与 Undo 撤销栈；
  - 支持 Diff 行内审阅批注并聚合回发 Agent（含独立弹出审阅窗跨窗同步）、5MB 有界图片与 SVG 双态 Diff 对比、变更列表隐藏测试文件筛选与 200 行分页容错。
- **Git & SVN 双版本控制与历史追溯**：
  - 统一抽象支持 Git（强制关闭中文路径八进制转义、防 `gc` 锁仓与大小写改名回撤护栏）与 SVN（全程 `--xml` UTF-8 解析，支持自定义 `svn.exe` 路径与缺失优雅降级）；
  - 内置改动列表、二次确认安全 Discard（先备份至私有 `trash/`）、Commit Log、单文件 History、Blame 及图片/Mermaid/GB18030/CSV/Markdown 只读预览。
- **四区并行信息架构与零业务仓污染**：
  - **左栏**：单层项目分组（支持置顶）+ 单层对话分组（固定自定义拖拽排序不跳动）、顶部跨项目活跃/Pinned 看板（强制携带 **`[项目徽标]` + 引擎图标 + 状态灯**）、会话 Snooze 自动唤醒、`Ctrl+Shift+Enter` Send & Move On、Tag 筛选与 `Ctrl+Shift+F` 跨会话全局全文搜索；
  - **中栏**：实时 Context 进度条与单轮/累计拆解浮层、三档权限/只读模式锁（核心层纵深拦截 + 项目审批白名单与高危命令硬护栏）、中文路径 Markdown 链接站内精准定位与一键导出干净 GFM Markdown；
  - **右栏**：与会话彻底解耦（无会话时亦可独立使用文件树、只读预览、Diff Tabs、VCS 与持久化 PowerShell 终端，支持多窗口打开项目或独立审阅窗）；
  - **最右栏（Global Plugin Dock）**：跨项目永久常驻的硬沙箱 `<webview>` 插件栏（支持拖拽排序与自动休眠）；
  - **零业务仓污染**：所有快照、交接包、软删回收区与 SQLite 账本统一隔离在 `%APPDATA%\patchbay\`。
- **长程运行守护、配额观测与数据维护**：
  - 支持运行中关窗保护与系统托盘最小化、失焦 OS 原生通知、看门狗卡死检测、Workflow 预算熔断、免会话双引擎配额查询与 `≤ 20%` 低水位预警；
  - `usage_records` 永久落库 SQLite 并提供多维可视化报表与 CSV/JSON 导出，配套双阈值自动上下文压缩、分级 TTL 清理、`.patchbay-backup.json.gz` 备份/安全还原、本机 CLI 历史扫描导入、零凭证 Patchbay Doctor 一键脱敏诊断 ZIP 导出、SQLite FTS5 全文搜索、Git Worktree 托管与「Fork 到新 Worktree」、待发截图 Canvas 轻标注弹窗、GitHub Releases 应用检查更新与 CLI 兼容基线治理，以及全工作台外部 IDE（VS Code / Antigravity IDE / Rider / 自定义）`file:line:col` 直达。
- **远端安全网关、移动端 PWA 与原生 Android 协议对接（Beta，真机尚未核验，当前不推荐启用）**：
  - 实现本地安全网关、配对码鉴权（`v:1` / `v:2` 一步扫码与 `allowedKind` 约束）、设备吊销、独立 LAN TLS 私网直连（ECDSA P-256 自签证书 + SPKI SHA-256 Pin）、Tailscale Serve 生命周期管控、远端只读/强审批/强杀 Force Stop、防休眠守护（`PowerAwakeGuard`）与轻量移动端 PWA 伴侣页（默认关闭，仅建议受控测试环境通过私网/隧道评估）。
  - 面向独立仓库 `patchbay-android` 提供只读网关契约包 `protocol/v1/`（含 `manifest.json` 与 Golden Fixtures），通过 `npm run export:gateway-contract` 导出、`npm run check:gateway-contract` 校验防漂移（已接入 CI）。

## 前置依赖（Windows）

| 工具 | 必须性 | 说明 |
|---|---|---|
| **Antigravity CLI (`agy`)** | 推荐（与 `codex` 至少安装其一） | 需完成登录并加入 `PATH`；已实测 `agy 1.5.21`–`1.6.1+`（`agy acp`） |
| **OpenAI Codex CLI (`codex`)** | 推荐（与 `agy` 至少安装其一） | 需完成认证并加入 `PATH`；已实测 `codex-cli 0.172.0`–`0.179.0+`（`codex app-server` / `exec --json`） |
| **Git (`git`)** | 可选 | 用于 Git 仓库状态、Log、History 与 Blame |
| **Subversion (`svn.exe`)** | 可选 | Windows 默认不在 `PATH`，可在首启向导或设置页指定路径（如 TortoiseSVN CLI），未安装时自动降级 |

首次启动应用时将弹出**环境首启向导**，自动探测以上工具就绪状态并引导完成默认引擎、SVN 路径与外部 IDE 快捷配置；后续也可在设置页随时打开 **Patchbay Doctor** 执行一键脱敏环境自检。

## 源码开发与本地打包

推荐使用与 CI 一致的 **Node.js 24** 和 npm。Windows 打包与门禁测试需要 PowerShell 7.2+（`pwsh`）。

```powershell
# 1. 安装依赖
npm ci

# 2. 启动 Electron 开发模式
npm run dev

# 3. 类型检查、单元测试与生产构建
npm run lint
npm run typecheck
npm run test:run
npm run build

# 4. 生成 Windows 解压态冒烟目录 / NSIS + Portable 安装包与校验和
npm run pack:dir
npm run dist:win
npm run checksums:win:verify
node scripts/smoke-packaged-win.cjs
```

常用维护脚本：

| 命令 | 说明 |
|---|---|
| `npm run sync:codex-types` | 调用本机 `codex app-server generate-ts` 同步 `src/core/adapters/codex/generated/` 并跑类型检查 |
| `$env:PATCHBAY_LIVE_CLI_SMOKE='1'; npm run test:run` | 启用真实 `agy` / `codex` CLI 只读冒烟测试 |
| `npm run dist:win:nsis` / `npm run dist:win:portable` | 单独构建 Windows NSIS 安装包或 Portable 便携版 |

## 技术栈

- **桌面壳与核心层**：Electron 45 + TypeScript + Node.js（`src/core/` 严守零 `electron` 依赖，面向远程传输解耦）
- **渲染层与 Diff**：React 19 + Vite + Zustand + CodeMirror 6 (`@codemirror/merge` `unifiedMergeView`) + xterm.js
- **存储与终端**：`better-sqlite3`（N-API 预编译）+ `@lydell/node-pty`（ConPTY）

## 文档导航

| 文档 | 说明 |
|---|---|
| [README.en.md](README.en.md) | 英文简洁快速开始（English Quickstart） |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 贡献指南、开发规范、提交格式与核心架构红线 |
| [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) | 社区行为准则（Contributor Covenant v2.1） |
| [SECURITY.md](SECURITY.md) | 安全边界、沙箱策略与漏洞私密上报流程 |
| [CHANGELOG.md](CHANGELOG.md) | 版本变更记录 |
| [AGENTS.md](AGENTS.md) | 面向 AI 协作的项目基座、系统不变量与实测避坑指南 |
| [docs/Roadmap.md](docs/Roadmap.md) | 统筹薄索引与活跃阶段推进队列（归档/实机核验/痛点对照/远期 Backlog 细分于 `docs/roadmap/`） |
| [docs/roadmap/02-人工实机核验清单.md](docs/roadmap/02-人工实机核验清单.md) | 桌面端已签收项与移动端真机待核验清单 |
| [docs/architecture.md](docs/architecture.md) | 全局架构契约（四区布局、Adapter、Diff 状态机、VCS、缓存/TTL、SQLite Schema） |
| [docs/specs/01-背景与需求边界.md](docs/specs/01-背景与需求边界.md) | 立项需求边界、CLI 协议 PoC 与各阶段施工图（`docs/handoff/` 与 `docs/reviews/` 为各阶段开发与全仓审查过程归档） |

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
