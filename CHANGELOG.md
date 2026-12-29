# Changelog

本文件遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [0.4.0] - 2026-12-29

正式迈入三引擎时代：新增 **WorkBuddy** 第三引擎全链路接入与官方国内版/海外版/企业专有域登录协议、右侧文件视图划词/整文件一键引用至主对话与侧边聊天、远程接入体验收敛与分层自检及登录自启静默托盘，并完成多任务内存驻留治理、前后端统一 Token 速率统计、三引擎中止/驱逐竞态根治及发布前 P0/P1 全量缺陷清零（Windows x64 正式发布包）：

### Added

- **WorkBuddy 第三引擎全链路接入与官方认证协议**：
  - 完整接入 **WorkBuddy** ACP 引擎适配器、工具输出与 `mcp__patchbay__*` 宿主 MCP 归一化解析、引擎认证热重载（`EngineReloadService`）、用量对账与中止可靠性增强；
  - 接入 WorkBuddy 官方认证协议，支持设置中心直接选择**国内版 / 海外版 / 企业专有域**一键登录与状态同步。
- **右侧文件视图上下文引用闭环**：
  - 右侧文件只读预览、富文件预览、图片预览与 Diff 视图新增划词/文件级「添加到对话」与「侧边聊天提问」快捷工具条，自动携带轻量文件路径/选区行号上下文进入主输入框或侧聊抽屉。
- **远程接入体验收敛、分层连接自检与登录自启静默托盘**：
  - 新增 `RemoteDiagnosticsService` 分层连接自检面板、隧道接入向导（含 SSH 端口转发助手卡片与双端配置模板）及进阶部署指南；
  - 新增 `LoginItemService` 与系统托盘静默启动选项，支持 Windows 开机自动隐藏驻留托盘随时响应远端连接。
- **VCS 分支/未提交状态与 Worktree 标识全局实时同步**：
  - 修复并统一项目树、标题栏与 Worktree 管理视图的当前分支、未提交变更数与 Worktree 徽标实时同步刷新。

### Changed & Performance

- **前后端统一 Token 速率统计模型与回合吞吐持久化**：
  - 统一主进程与渲染层 Token/s 速率计算口径并持久化回合吞吐指标；异步化本地用量扫描并补齐 Codex 7d 分叉记录去重，消除主线程卡顿与统计重算。
- **多任务并行与回合后内存驻留治理**：
  - 治理多会话并发及回合结束后的核心事件缓冲、适配器实例与渲染层状态内存驻留，显著降低长程高并发使用下的内存占用。
- **二进制预览与 UI 模块化改进**：
  - 新增 `BinaryPreviewFallbackCard` 友好承接不可编辑二进制文件预览；拆分 `ChatErrorCard` 并刷新 `protocol/v1` 网关契约清单。

### Fixed & Hardening

- **三引擎中止、驱逐与生命周期竞态根治**：
  - 根治三引擎中止与 LRU 驱逐竞态、加固事件环形缓冲重放与发送隔离；完善 WorkBuddy `forceApproval` 模式上限、`compactSession` 拒权、`setMode` 互斥锁与 `stopReason=error` 失败判定。
- **发布前全面审查 P0/P1 缺陷清零**：
  - 集中修复发布前审查检出的崩溃隐患、权限锁边界、热备份还原竞态、Quick Edit 生命周期同步、应用更新语义版本对比与 Windows 更新启动器挂起、渲染层 Hooks 依赖与远程诊断/模板安全边界等问题，并补齐完整回归测试。

完整提交对比：[v0.3.2...v0.4.0](https://github.com/weiweimhy/patchbay/compare/v0.3.2...v0.4.0)

## [0.3.2] - 2026-12-28

基于 `v0.3.1` 的 Windows 应用内一键自动更新修复补丁版本（Windows x64 正式发布包）：

### Fixed

- **根治 Windows 应用内一键更新“退出后未安装替换新版”缺陷**：
  - 修复 `AppUpdateLauncher` 在 Windows 上直接以 `detached: true` 启动 `powershell.exe` 触发 libuv `DETACHED_PROCESS` 导致 PowerShell 在 ~48ms 内以退出码 `0` 静默早退、一行更新脚本都未执行的根因；改由 `cmd.exe /d /s /c` 脱离父进程托管隐藏 `powershell.exe`，并通过环境变量与 UTF-8 JSON 配置文件（`apply-update-<ts>-<pid>.json`）传递路径，完整兼容空格、中文及 `&` / `^` / `%` / `()` / `$` 等特殊字符。
  - **加固 NSIS 与 Portable 更新闭环**：NSIS 静默升级增加安装目录残留 Electron 子进程等待、补充 `--updated` 参数与升级后版本号/`Patchbay.exe`/`app.asar` 实证核验（如静默安装未实际更新文件则保留安装包并自动回退交互式向导）；Portable 模式文件锁等待放宽至 30s；全流程输出 `%APPDATA%\patchbay\logs\updater.log` 诊断日志并补齐过期 `.json` 清理与真实 Windows 进程端到端测试。
- **升级提示**：由于 `v0.2.5`–`v0.3.1` 内置的是旧版更新启动器，首次从旧版升级至 `v0.3.2` 请手动运行一次安装包；升级完成后，后续所有版本的应用内一键更新即可自动生效。

完整提交对比：[v0.3.1...v0.3.2](https://github.com/weiweimhy/patchbay/compare/v0.3.1...v0.3.2)

## [0.3.1] - 2026-12-27

基于 `v0.3.0` 的 Windows 高负载进程树回收稳定性补丁版本（包含 `v0.3.0` 全部编排拓扑台、本地 Runbook 引擎、会话内关键词高亮与 17 工具宿主 MCP 能力，Windows x64 正式发布包）：

### Fixed

- **放宽 Windows 孤儿进程清扫器超时上限**：将 `sweepWindowsOrphanDescendants` 在 `processTree.ts` 与 `runBoundedCommand.ts` 中的超时上限从 `2.2s–2.5s` 调整至 `8s`（正常完成后仍立即返回、不增加无谓等待），避免高负载环境或云端共享构建机上 PowerShell `Add-Type` 首次编译未完成即被提前终止，确保逃逸的孤儿孙进程稳定回收并消除目录清理 `EPERM`。

完整提交对比：[v0.3.0...v0.3.1](https://github.com/weiweimhy/patchbay/compare/v0.3.0...v0.3.1)（相对上一正式包：[v0.2.7...v0.3.1](https://github.com/weiweimhy/patchbay/compare/v0.2.7...v0.3.1)）

## [0.3.0] - 2026-12-27

推出多会话自主编排可观测拓扑与聚合审阅台、本地结构化 Runbook 编排引擎与模板工作台、会话内关键词级高亮跳转，并将宿主 MCP 扩展至 17 个工具（新增受控 `create_project` 与 `relocate_project`），同时完成 Phase 0 架构瘦身、FTS5 WAL 回收治理与多轮安全边界加固（Windows x64）：

### Added

- **多会话自主编排可观测拓扑与聚合审阅台**：
  - 扩展会话私有 `meta.json` 派发溯源元数据（零 SQLite Schema 变更），自动记录宿主 MCP `create_session`/`fork_session`、引擎切换分叉与 Runbook 步骤的父子编排树谱系；
  - 新增 `OrchestrationTopologyService` 与顶部标题栏懒加载「编排拓扑台（`OrchestrationTopologyModal`）」，支持多会话编排树状态/Worktree/Token 占比观测、跨会话聚合 Diff 一键跳转右侧 CM6 内联审阅、跨会话聚合审批队列与二次确认子树级联止损；
  - 宿主 MCP `get_session_review` 追加紧凑 `orchestration` 拓扑摘要。
- **本地结构化 Runbook 编排引擎与模板工作台**：
  - 新增 `RunbookService` 与顶部标题栏懒加载「Runbook 工作台（`RunbookCenterModal`）」，私有隔离持久化于 `%APPDATA%\patchbay\workflows\` 与 `runbook-runs.json`（严禁污染业务仓），支持冷启动自动将异常遗留运行恢复为 `interrupted`；
  - 内置 3 套不可删除模板（「隔离 Worktree 深度审计与加固」「双引擎变更交叉审阅」「构建与测试健康巡检」），支持自定义模板新建/克隆/编辑/删除、已有隔离 Worktree 复用选单、跨步自动经 `HandoffStore` 传递交接文档、白名单确定性后置检查预设（`typecheck` / `lint` / `test-run` / `gateway-contract`）及 `maxDurationMs` / `maxTotalTokens` 双重预算熔断；
  - Runbook 步骤全链路接入编排拓扑台，支持一键「在拓扑台查看」与紧急中止。
- **会话内关键词级高亮跳转**：
  - 升级对话内搜索栏支持正文与代码块内关键词精确高亮、上下条精准滚动定位与折叠区块自动展开边界修复。
- **宿主 MCP 扩展至 17 个受控工具**：
  - 新增受控的 `create_project`（注册现有本机目录为项目，支持分组与默认配置校验）与 `relocate_project`（安全迁移项目根路径，自动校检活跃 Runbook/任务与路径合法性），并同步补齐 `agy` 工具调用摘要文案映射。

### Changed

- **Phase 0 架构模块化与 FTS5 WAL 回收治理**：
  - 将 `PatchbayHostMcpServer` 按职责拆分为 `sessionTools`、`workspaceGroupTools`、`reviewAndStatusTools` 与 `mcpHandlerContext` 四个高内聚模块，同步抽取 `patchbayCoreHelpers` 保持 `PatchbayCore` 薄门面规模受控；
  - `SessionFtsIndexService` 新增周期性非阻塞 `PRAGMA wal_checkpoint(PASSIVE)` 回收机制，防止长程运行 `search-index.db-wal` 持续膨胀。

### Fixed

- **双引擎与移动端核心交互缺陷修复**：修复双引擎回合竞态、Worktree 契约边界、QuickEdit 回滚边界与移动端 PWA 提问交互闭环；
- **Windows 子进程树回收与 Runbook 生命周期稳定性**：补齐 Windows Node.js 官方间接启动器解析使 `npm` 后置门禁以 `shell: false` 稳定运行；根治 Windows 进程树取消时的 `EPERM` 句柄竞态与孤儿孙进程逃逸，修复 Runbook 外部止损同步、时长看门狗熔断、根会话删除回退及 `PatchbayCore.dispose()` / 备份还原期间的活跃 Runbook 竞态；
- **编排与 Runbook 弹窗交互一致性**：分离前台刷新与静默轮询状态避免锁死加载态，同步 Worktree Diff 跳转上下文，补齐中止中触发器禁用与双主题样式表令牌对齐。

### Security & Hardening

- **全链路远程脱敏与防越权加固**：修复远程敏感路径越权访问，统一远端编排拓扑与列表视图的敏感路径计数脱敏，严格执行 Runbook 远端策略分级（L0 只读 / L1 止损 / L3 主机独占拒绝）；
- **Runbook 硬安全护栏与运行期权限上限**：强制注入 `forbidRemoteGitWrite: true`、永禁 `turbo` 模式、`main-read-only` 下钳制全部步骤只读并禁用项目脚本门禁、为隔离门禁子进程注入脱敏白名单环境变量，并在 `TurnExecutionService` 中锁定运行期步骤权限上限防止越权提权；
- **Windows 进程树防 PID 复用误杀**：孤儿清扫改为基于 128-bit 随机标记（`PATCHBAY_CMD_TREE_ID`）与 `(ProcessId, CreationDate)` 精确匹配存活进程 PEB，彻底消除已退出 PID 复用误杀风险。

完整提交对比：[v0.2.7...v0.3.0](https://github.com/weiweimhy/patchbay/compare/v0.2.7...v0.3.0)

## [0.2.7] - 2026-12-25

扩展宿主 MCP 服务至 15 个工具，新增项目/会话单层分组整理、跨会话 FTS5 全文检索、多会话派单/分叉编排与会话审阅谱系查询，并全面加固权限边界与远端安全护栏（Windows x64）：

### Added

- **宿主 MCP 项目与会话分组整理**：
  - 新增 `manage_project_groups`、`update_project`（含批量项目分组分配与排序归一化）与 `manage_session_groups`，支持 Agent 通过宿主 MCP 安全整理单层项目分组与会话分组，保持数据库一致性并实时刷新 UI；
  - `list_projects` 与 `list_sessions` 同步返回分组目录，禁止通过 MCP 执行任何破坏性删除操作。
- **跨会话检索、审阅谱系与引擎状态观测**：
  - 新增 `search_sessions`（基于 SQLite FTS5 的跨会话/跨项目全文检索，恒排除内部侧聊会话）、`get_session_review`（查看会话文件 Diff 摘要、交接文档列表/有界读取及父子谱系）与 `get_engine_status`（查询引擎模型列表、额度快照与会话 Token 统计）；
  - 新增 `HandoffStore.readBoundedAsync` 支持按字节上限截断读取大型交接文档，并补齐 `agy` 工具调用摘要文案映射。
- **多会话编排能力（派单 / 补充指令 / 分叉）**：
  - 新增 `send_session_prompt`（向空闲会话发送后续指令，或通过 `steer: true` 向运行中会话补充指令）与 `fork_session`（支持从指定消息、切换引擎或绑定独立 Git Worktree 分叉会话并立即派发首轮指令）；
  - 抽离 `hostMcpSchemas`、`hostMcpTypes`、`hostMcpHelpers` 与 `hostMcpBridge`，保持 `PatchbayCore` 薄门面行数与核心模块架构门禁稳定。

### Security & Hardening

- **全链路权限防提权与只读隔离**：严格拦截 `read-only` 会话调用任何写类 MCP 工具；禁止 `send_session_prompt` 对只读目标会话提权；校验活跃回合实际权限高水位线防止降级后越权 `steer`；阻止经 `update_project` 清空 `defaultMode` 触发全局高权限间接提权及持久化未解析的模型档位别名；
- **远端策略对齐与主机级限流**：远端触发会话严格禁止调用 `update_project`，并在 `steer` 与隐式 Worktree 分叉路径保持与 `forceApprovalForRemote` / `allowRemoteWorktree` 一致；在读取历史消息前即执行主机级派发速率限制，降低滥用与大文档读取风险。

完整提交对比：[v0.2.6...v0.2.7](https://github.com/weiweimhy/patchbay/compare/v0.2.6...v0.2.7)

## [0.2.6] - 2026-12-25

新增远程网关额外浏览器来源白名单与 Caddy / EasyTier 隧道探测，并补齐常驻客户端周期与窗口聚焦自动检查更新及冷却退避机制（Windows x64）：

### Added

- **远程网关额外浏览器来源白名单（`extraAllowedOrigins`）**：
  - 在 `RemoteGatewayConfig` 与设置中心「远程访问」面板新增可选额外允许来源配置（支持换行/逗号/分号分隔，最多 8 条精确根路径 `Origin`），支持放行本地端口转发回环地址或备用 HTTPS 入口；
  - 同步接入 `SettingsStore` 持久化净化、`DataBackupService` 脱敏导出、`DiagnosticBundleService` 诊断摘要与 `protocol/v1` 网关契约清单。
- **Caddy 与 EasyTier 隧道探测**：
  - `TunnelProbeService` 新增 `caddy`（`self-hosted-https`，适合 IPv6 直连 + DNS-01 反代场景）与 `easytier`（`private-p2p`，自动解析 `easytier-cli peer` 的 JSON/表格输出识别本机虚拟 IP 与直连/中继节点数）探测支持，并在远程网关面板提供对应状态卡片与推荐命令。

### Fixed

- **常驻客户端周期与聚焦自动检查更新及冷却退避加固**：
  - 将 `AppUpdateService` 自动检查冷却从 24 小时调整为 2 小时，新增 10 分钟失败重试退避冷却，并在静默检查失败时保留既有已发现的新版本快照避免界面状态回退；
  - 新增 `appUpdateUiHelpers` 调度常驻桌面端定时检查、窗口恢复聚焦及网络重新联机时的自动检查更新，避免长期不重启应用漏报新版。

### Security & Hardening

- `validateGatewayExtraAllowedOrigins` 与 `LocalGatewayServer` 严格拒绝通配符 `*`、非根路径/查询参数、内嵌凭证及非安全协议来源，且 LAN TLS 通道继续全量拒绝浏览器 `Origin` 请求头，确保额外来源配置不扩大跨域攻击面。

完整提交对比：[v0.2.5...v0.2.6](https://github.com/weiweimhy/patchbay/compare/v0.2.5...v0.2.6)

## [0.2.5] - 2026-12-24

新增应用内安装包下载、SHA-256 强制校验与 Windows 一键更新重启，并优化设置中心「常规与外观」页面排版布局（Windows x64）：

### Added

- **应用内下载校验与 Windows 一键更新重启**：
  - 新增 `AppUpdateInstallerService`、`ElectronUpdateFetch` 与 `AppUpdateLauncher`，自动识别 Windows NSIS 安装版与 Portable 便携版运行环境，支持在应用内通过 GitHub Releases 官方域名白名单流式下载对应二进制与 `SHA256SUMS.txt`、执行重定向限制/体积上限/停滞超时保护与实时进度推送，并强制比对 SHA-256 校验和；
  - 支持下载完成后的 Windows 一键更新重启（NSIS 静默原地升级并回退 GUI 向导，Portable 带 `%APPDATA%\patchbay\updates\rollback` 回滚备份原地替换并自动重启），自动识别活跃任务并在重启前提供安全确认；
  - 新增 `AppUpdateModal` 独立更新弹窗与 `AppUpdateActionBar` 操作条，状态栏更新徽标与设置中心「版本与更新」面板均支持实时下载进度、取消下载、重试与一键安装重启。

### Changed

- **设置中心「常规与外观」排版优化**：重构 `GeneralSettingsTab` 与 `AppUpdateSettingsSection` 布局结构与样式层次，提升常规设置、外观与版本更新区块的可读性与操作效率。

### Security & Hardening

- `RemotePolicyGuard` 将 `getAppUpdateDownloadState`、`downloadAppUpdate`、`cancelAppUpdateDownload` 与 `installDownloadedAppUpdate` 全部纳入 `hostOnly`（远端 L3 恒拒绝），防止远端客户端触发主机更新下载或重启；
- 更新下载严格限定官方 GitHub Releases 域名、最多 5 次重定向与 512 MiB 上限，Windows PowerShell 更新辅助脚本全 ASCII 生成并通过 `-File` 传参，安全处理含空格、中文与特殊字符的安装路径。

完整提交对比：[v0.2.4...v0.2.5](https://github.com/weiweimhy/patchbay/compare/v0.2.4...v0.2.5)

## [0.2.4] - 2026-12-24

新增状态栏远程主机快捷切换、细粒度远端权限矩阵、富文件预览与远程流式下载、移动端 PWA 文件/终端视图与行内代码链接智能解析，并重构会话变更追踪为按协议精确归因（Windows x64）：

### Added

- **状态栏左下角快捷切换本机与远程主机**：支持在主窗口状态栏直接查看连接态并在本机与已配对远程主机间快速切换；
- **细粒度远端权限矩阵与设置中心重构**：
  - 新增 `allowRemoteTurbo`、`allowRemoteMobileTerminal`、`allowRemoteQuickEdit`、`allowRemoteWorktree` 独立权限开关（受 `forceApprovalForRemote` 兜底钳制），同步接入 `RemotePolicyGuard`、宿主 MCP、备份脱敏与诊断摘要，并同步更新 `protocol/v1` 网关契约夹具；
  - 重构 `RemoteGatewaySettings` 面板，提供按设备类型（移动端 / 远端桌面端）的实时生效能力徽标预览与统一草稿脏状态追踪；
- **富文件预览与远程文件流式传输**：
  - 新增 `RichFilePreviewService` 与 `RichFilePreview`，支持 PDF、音视频、Office OOXML（`.docx` / `.xlsx` / `.pptx`，内置 Zip-bomb 解压比与字节数护栏）、ZIP 压缩包目录及未知二进制 Hex + ASCII 内联预览；
  - 新增 `createFileTransferTicket` 短时票据与 `remoteFileTransfer`，支持远程主机安全文件流式播放与下载；
- **移动端 PWA 文件与终端视图**：新增 `MobileFilesTab`（浏览/搜索/富预览/远程下载）与 `MobileTerminalTab`（受主机 `allowRemoteMobileTerminal` 策略管控的移动端终端交互）；
- **工作区文件发现与行内代码链接解析**：新增 `WorkspaceFileDiscovery`，点击或右键 Markdown 行内代码文件名时自动在工作区检索同名候选并弹出精准跳转菜单，同时引导宿主系统提示优先输出规范相对路径链接。

### Fixed

- **会话变更精确追踪（移除全仓扩散扫描）**：将 `TurnBaselineTracker` 与工具变更分类重构为按 Codex（`turn/diff/updated` / `fileChange`）与 Antigravity 协议显式文件路径精确追踪，避免纯 Shell 命令或无关预存脏文件被误归因到当前会话 Review Diff。

### Security & Hardening

- 生产态 CSP 仅补充 `frame-src 'self' blob:` 以支持本地 Blob PDF 预览，继续禁止远程第三方 iframe；
- `RemotePolicyGuard` 为 `resolveWorkspaceLink` 与 `createFileTransferTicket` 增加参数白名单、长度/控制字符校验与速率限制，并在宿主 MCP 与审批服务中严格校验远端 `allowRemoteTurbo` / `allowRemoteWorktree` 权限边界。

完整提交对比：[v0.2.3...v0.2.4](https://github.com/weiweimhy/patchbay/compare/v0.2.3...v0.2.4)

## [0.2.3] - 2026-12-23

新增右侧文件浏览轻量文本快速编辑（Quick Edit，不做 IDE），并增强侧聊抽屉体验、资源管理器入口与 Antigravity 异常收口/只读告警（Windows x64）：

### Added

- **P14 文件浏览轻量文本快速编辑（Quick Edit）**：
  - 支持在右侧只读文件预览中点击「编辑」显式原地切换至 CodeMirror 6 可写态（零新增第三方依赖、零 SQLite Schema 变更、零业务仓临时文件），支持 `Ctrl/Cmd+S` 保存、未保存圆点 `●`、草稿态 `Ctrl+F` 查找及 `Ctrl+Z` 与 Diff Undo 隔离；
  - 支持 Markdown / CSV / SVG 临时源码编辑与退出后自动恢复重渲染（不覆盖 Markdown 长期视图偏好）；
  - 新增 `QuickEditCodec` 与 `QuickEditService`，严格无损保真 `UTF-8` / `UTF-8 BOM`、`LF` / `CRLF` 与无末尾换行，强制拦截敏感凭证/VCS 目录/符号链接/硬链接/二进制/截断/混合行尾与超 1 MiB 文件，采用共享 `WorkspaceFileLock` + 完整磁盘字节 `expectedSha256` 乐观锁与 `r+` 受控原地覆写，外部冲突一律拒写并保留草稿（支持复制草稿与二次确认重载）；
  - 实现 Worktree 预览作用域隔离、内存草稿防丢稿生命周期闭环（单关/批量关 Tab/`Ctrl+W`/删项目/删 Worktree 三态确认、系统托盘保活、主进程 `RendererCloseCoordinator` 两阶段关闭守卫）及保存后观察视图自动联动（VCS 轻量刷新、父目录局部刷新、工作区/Session Diff 刷新、Detached 副窗只读跨窗广播刷新，严禁污染活跃 Agent Turn 基线）。
- **统一「在资源管理器中打开」入口**：左侧项目右键菜单与右侧文件树目录/文件右键菜单统一接入 Windows 资源管理器定位能力。

### Changed

- **侧聊抽屉交互增强**：优化侧聊抽屉问答卡片布局、错误重试动作与流式渲染稳定性。

### Fixed

- **Antigravity（`agy acp`）异常收口与只读拦截提示**：新增空回答与异常提前结束检测，补充只读模式拦截告警展示，避免静默无反馈收口。

### Security & Hardening

- `writeProjectFile` 在 `RemotePolicyGuard` 中固定归入 `hostOnly`（L3 恒拒绝），Detached 独立审阅窗与远端客户端保持只读；跨窗口广播 `project.file-saved` 仅传轻量元数据，严禁传输文件正文或未保存草稿。

完整提交对比：[v0.2.2...v0.2.3](https://github.com/weiweimhy/patchbay/compare/v0.2.2...v0.2.3)

## [0.2.2] - 2026-12-20

针对 Antigravity（`agy acp`）长程子 Agent / 蜂群会话稳定性的热修复版本（Windows x64）：

### Fixed

- 修复复用的旧 `acp-front` 进程在内部 worker 异常退出后返回 `-32002`（`Session not found`）时被直接误判为会话丢失并清空 `externalSessionId` 的问题：当底层支持 `loadSession` 时，自动回收失效壳进程、保留原 `externalSessionId` 重启新进程并执行一次 `session/load` 无缝续接原会话上下文；仅当全新进程再次确认 `-32002` 时才清空外部会话 ID；
- 修复底层工作进程异常退出或蜂群静默被伪装成正常 `end_turn` 时前端无任何提示的问题：新增 `swarm_wait` / `invoke_subagent` / `send_message` 后的异常提前收口检测，命中时在 `turn.completed` 之前发出持久化告警并在消息卡片醒目展示，同时确保正常返回后输出最终结论的回合零误报。

## [0.2.1] - 2026-12-20

基于 `v0.2.0` 增量代码审查与云端发布门禁复核的收口版本（Windows x64 正式发布包）：

### Fixed

- 修复「常规与外观」修改应用更新开关时误亮「缓存与备份」未保存红点的问题；
- 修复关闭「包含预发布版本」通道后，`AppUpdateService` 旧预发布缓存未立即失效的问题；
- 修复空会话「Fork 到新 Worktree」切换引擎时沿用旧引擎 `model` 的问题；
- 修复 Windows 含空格用户名路径（无尾随反斜杠）在诊断脱敏中残留后半段用户名的问题；
- 为共享 CI 虚机下的 FTS5 冷重开性能回归补齐环境感知阈值，并在 `.github/workflows/release.yml` 补齐 `npm run check:gateway-contract` 发布前契约门禁；
- 在中英 README「外部通信透明说明」中明确披露默认启动检查 GitHub Releases API 与手动探测 `codex` CLI 新版请求。

## [0.2.0] - 2026-12-20

Patchbay 首个主推功能大版本（Windows x64），新增 Git Worktree 托管、SQLite FTS5 全文搜索与脱敏诊断 ZIP、待发截图 Canvas 轻标注弹窗、GitHub Releases 应用检查更新与 CLI 兼容基线治理，并补齐多层前端/远端安全加固。

### Added

- **P10 Git Worktree 托管与「Fork 会话到新 Worktree」**：
  - 新增 `GitWorktreeService` 与 SQLite 增量迁移，支持在含中文/空格路径的 Git 仓库中创建、切换与二次确认清理独立 Worktree；
  - 打通 `effectiveCwd` 全链路透传（Core / IPC / Transport / 宿主 MCP / 远端策略门禁），支持左栏 Worktree 徽标、管理弹窗、右栏独立作用域切换与中栏「Fork 到新 Worktree」并行隔离开发。
- **P11 SQLite FTS5 持久化全文索引与脱敏诊断 ZIP 导出**：
  - 新增 `SessionFtsIndexService` 独立索引库（`search-index.db`），支持中英文/短词快速全局检索与损坏自动降级内存搜索，设置页提供索引状态卡与一键重建；
  - 新增零依赖 `ZeroDepZipWriter`、`DiagnosticRedactor` 四重脱敏引擎与 `DiagnosticBundleService`，在 Patchbay Doctor 支持一键导出不含用户名路径、密钥凭据或对话正文的诊断 ZIP。
- **P12 待发截图应用内 Canvas 轻标注弹窗**：
  - 新增纯前端零依赖 Canvas 2D 矢量标注引擎（高 DPI 映射、防 OOM 校验、Undo/Redo、箭头/矩形/画笔/编号圆点/IME 安全文字/确定性马赛克）与懒加载 `ImageAnnotatorModal`，支持 Composer 附件原地无损替换与一键「还原原图」。
- **P13 GitHub Releases 应用检查更新与 CLI 兼容基线治理**：
  - 新增零依赖 `VersionUtils` 与 `AppUpdateService`（GitHub Releases API、`ETag`/304 缓存、24h 冷却、严格下载域名白名单与预发布通道切换），桌面端启动延迟 15s 静默检查并在状态栏展示更新徽标；
  - 设置页新增「版本与更新」面板（Release Notes 预览、NSIS/Portable/SHA256SUMS 资产清单、外链下载与跳过版本）以及 `agy`/`codex` CLI 最低兼容基线校验、手动只读新版探测与活跃会话防呆升级引导。

### Security & Hardening

- 加固 Mermaid 渲染器 DOM 树级清洗（防御 CSS 换行断串绕过与 `<style>` mXSS 逃逸）、远端上下文压缩与并发模式 TOCTOU 钳制、以及 Electron 默认会话剪贴板 Origin 鉴权与生产态 CSP 防线。
- 远端安全门禁将 `getAppUpdateStatus` 设为 `L1` 只读、`checkAppUpdates` / `checkCliUpdates` 严控为 `L3` 主机独占。

## [0.1.0] - 2026-12-20

Patchbay 首个开源版本（Windows x64 优先），完成从双引擎底座到审阅批注、运行守护、远程协同（Beta）、两轮全仓发布审查与架构治理的完整闭环。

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
  - 实现 `CodexExecAdapter`、`WorkflowTemplateLoader` 与 `WorkflowOrchestrator` 状态机，内置跨 Agent 模板（如 `agy` 实现 → `codex` 只读 Review）及中栏 `WorkflowCanvas` + 交接文档抽屉。
  - 支持会话引擎锁定、双向切引擎生成交接包续接（`HandoffPackService` + `SwitchEngineModal`）与父子会话溯源。
  - 新增最右侧永久常驻 `GlobalPluginDock` 与主进程 `PluginSecurityGuard` 硬沙箱隔离（支持拖拽排序、缩放与自动休眠）。
  - 新增多维 Token 账本聚合分析（`UsageAnalyticsService` + `UsageReportModal`）、配额快照与 CSV/JSON 导出。
  - 新增 `ExternalIdeService`（VS Code / Antigravity IDE / JetBrains Rider / 自定义 IDE 预设与无 Shell 安全参数数组唤起）并接入全工作台右键菜单。
- **P3 性能治理、Windows 硬化与开源打包底座**：
  - 长对话流、文件树与 Commit Log 接入零依赖虚拟滚动，CM6 Diff Tab 支持激活态懒挂载与 LRU 回收，输出流与终端缓冲实施裁剪上限。
  - 新增 Agent CLI 崩溃检测、一键 `resume` 续接与 Windows 退出进程树防孤儿清理（`ShutdownCoordinator` + `taskkill /T /F /PID`）。
  - 全面硬化 Windows 边界：中文空格/长路径/跨盘符/盘符相对路径防护、CRLF/LF 与 UTF-8 BOM 保真、SVN 缺失降级、PowerShell 无 BOM UTF-8 初始化与核心层只读模式纵深防御。
  - 新增 `electron-builder` Windows NSIS 安装包与 Portable 便携版打包配置、应用图标、首启环境引导向导、GitHub Actions CI/Release 工作流、`SHA256SUMS.txt` 校验脚本与 MIT 开源治理文档。
- **P4 远程访问安全网关与移动端 PWA（Beta）**：
  - 实现本地安全网关、配对码设备认证与吊销、远端策略门禁（`RemotePolicyGuard`）、WebSocket `seq` 断线追帧与多主机切换，配套轻量移动端 PWA 伴侣页与私网隧道指引（注：移动端真机配对与设备吊销尚未完成实机核验，当前不推荐在日常/敏感环境启用）。
- **P5 & P6 全工作台体验精修与状态稳定性治理**：
  - 统一深/浅色 Design Token 与交互原语（键盘快捷键、模态 Esc 栈、右键菜单与防裁切布局）；
  - 强化会话内搜索、流式长代码渲染与回到底部吸底、右栏会话变更总览、文件内搜索/跳行与未改行折叠、窄宽 Blame 与终端查找/字号持久，修复多项跨面板异步竞态。
- **P7 防事故守护、长程运行效率与多窗审阅闭环**：
  - 新增运行中关窗保护弹窗、系统托盘最小化/恢复、窗口失焦 OS 原生通知与免打扰；
  - 新增追问队列、看门狗卡死检测与 Workflow 预算熔断、长会话轮次大纲跳转、项目审批白名单与高危命令/敏感路径硬拦截；
  - 新增 `.patchbay-backup.json.gz` 备份与安全还原、本机 `agy`/`codex` 历史扫描导入（自动清洗系统标签）、右键新窗口打开项目与独立弹出审阅窗。
- **P8 双引擎协议深化、兼容加固与底层防坑**：
  - 对齐 `codex-cli 0.175.0` 与 `agy 1.5.26` 协议能力：服务端权限/问答/网络审批、`serverRequest/resolved` 清理、免会话双引擎配额查询与 `≤ 20%` 低水位预警、原生 `session/fork` & `thread/fork`、Guardian 审批与速度档/思考档对齐；
  - 强化 Steer 分段与压缩期排队、冷启动 24h 中断会话恢复横幅、过程折叠保 `Ctrl+F` 展开、终端 OSC 实时标题、设置页 `Ctrl+F`、只读 CSV 500 行分页、GB18030 解码、防 `git gc` 锁仓与 200 行变更分页容错。
- **P9 审阅批注闭环、跨会话检索与效率守护**：
  - 新增 CM6 Diff 行内审阅批注闭环（含独立审阅窗跨窗同步回发）、5MB 有界图片与 SVG 双态 Diff 对比、变更列表隐藏测试文件筛选；
  - 新增零 Schema 内存 LRU 跨会话全文搜索（`Ctrl+Shift+F` 直跳轮次）、左栏分组置顶、会话 Snooze 自动唤醒与 `Ctrl+Shift+Enter` Send & Move On；
  - 新增 Prompt 暂存箱 Stash、追问队列单条切模型/保附件/斜杠分流、一键「压缩并发送」、侧聊整段回引、Always-on Skill 常驻模式、Context 单轮/累计拆解浮层、远程防休眠守护（`PowerAwakeGuard`）、远端新设备安全告警与 Force Stop，以及零凭证 **Patchbay Doctor** 一键自检面板。
- **阶段 G 架构治理、首屏优化与工作台精修**：
  - 拆分 6 个超大核心模块（`RightWorkbench`、`SettingsModal`、`LeftSidebar`、`PromptComposer`、`ChatPane`、`PatchbayCore`），移除 19 个冗余生产依赖，落地 `React.lazy` 按需懒加载、SQLite 高频查询索引与热路径文件 IO 异步化；
  - 新增右侧只读图片预览、安全 Mermaid 流程图渲染与 Markdown 外链默认浏览器打开，精简底部输入工具栏并将上下文遥测上移至顶栏；
  - 重做桌面通知提示音为清脆多泛音合成音效，补齐 `agy` Worker 异常退出识别、中断保留部分流式输出、压缩期流式隔离、Windows 8.3 短路径兼容及双包校验/第三方许可门禁。

### Security & Hardening

- 完成发布前两轮全仓源码审计与独立对抗复审（阶段 `R`），清零全部 80 项阻断/高影响缺陷（`12 P0`、`57 P1-Core`、`11 P1-NonCore`）：涵盖主/辅窗 `sandbox: true` 与生产态 CSP、插件 `<webview>` 重定向与分区权限隔离、审批硬拦截防绕过、宿主 MCP 只读锁防提权、远端模式高水位校验、暂存还原 WAL 回滚防护、Stdio 有界读取与登出存储全清等。
