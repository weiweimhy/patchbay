# Patchbay 发布前全量代码审查台账（Release Review Ledger）

> 关联施工图：[11-发布前全量代码审查与收敛施工图.md](../specs/11-发布前全量代码审查与收敛施工图.md) · 返回索引：[../Roadmap.md](../Roadmap.md)
> 发布阻断红线：`Open P0 == 0`、`Open P1-Core == 0`、`fixed-pending-verify == 0`、`wontfix-waived (P1-NonCore) <= 3` 且 5 大发布门禁全绿。

## 一、实时收敛看板

| 指标 | 数量 | 发布要求 |
|---|---:|---|
| `Open P0` | 7 | 必须 `= 0` |
| `Open P1-Core` | 16 | 必须 `= 0` |
| `fixed-pending-verify`（待独立复审） | 0 | 必须 `= 0` |
| `Open P1-NonCore` | 2 | 优先清零 |
| `wontfix-waived (P1-NonCore)` | 0 | 上限 `≤ 3`（须附依据） |
| `deferred-p2` | 7 | 不阻断发布 |
| `verified-closed`（已独立复审关闭） | 0 | — |

## 二、全仓源码审查覆盖进度（Round 1）

| 切片 | 负责范围 | 审查状态 | 新增发现数 | 交接文档 |
|---|---|---|---:|---|
| `R1.1` | `src/shared/`、`src/main/`、`src/preload/`、构建打包、CI 与 `scripts/` | Done | 10 | [handoff/R1.1-shared-main-preload-build-audit.md](../handoff/R1.1-shared-main-preload-build-audit.md) |
| `R1.2` | `src/core/{adapters,services,mcp,db,config,backup,import,paths.ts}`（不含 `codex/generated/`） | Done | 22 | [handoff/R1.2-core-adapters-orchestration-db-audit.md](../handoff/R1.2-core-adapters-orchestration-db-audit.md) |
| `R1.3` | `src/core/{diff,vcs,gateway,approval,handoff,plugins,ide,analytics,files,utils,terminal,ttl,export,compact}` | Pending | 0 | — |
| `R1.4` | `src/renderer/{App,main,index.html,transport,stores,hooks}`、壳层/左栏/全局原语与对应 `utils/` | Pending | 0 | — |
| `R1.5` | `src/renderer/components/` 对话中栏/输入/编排/切引擎/大纲与对应 `utils/` | Pending | 0 | — |
| `R1.6` | `src/renderer/components/` 右栏工作台/CM6 Diff/VCS/终端与对应 `utils/` | Pending | 0 | — |
| `R1.7` | `src/renderer/components/` 设置/插件/报表/导入/远端、`mobile/`、`styles.css` 与 `tests/` 覆盖抽审 | Pending | 0 | — |

## 三、缺陷总表（全局递增编号 `RV-001` 起）

> 状态枚举：`open` | `fixed-pending-verify` | `verified-closed` | `wontfix-waived`（仅限 `P1-NonCore`） | `deferred-p2`

| ID | 严重度 | 维度 | 归属切片 | 文件与行号 | 问题摘要 | 状态 | 发现轮次 | 修复轮次 | 复审轮次 | 回归测试 |
|---|---|---|---|---|---|---|---|---|---|---|
| `RV-001` | `P0` | `D2` | `R1.1` | `src/main/index.ts:258-264` | 主窗与辅窗显式降级关闭 OS 级渲染沙箱（`sandbox: false`）且主进程未配置 CSP 响应头 | `open` | `R1` | — | — | — |
| `RV-002` | `P0` | `D2` | `R1.1` | `src/main/plugins/PluginSecurityGuard.ts:179-277` | 插件 `<webview>` 守卫未拦截 `will-redirect`/`will-frame-navigate` 且 `pendingAttachments` 队列错配可绕过本地目录隔离，缺分区权限拒绝 | `open` | `R1` | — | — | — |
| `RV-003` | `P0` | `D2` | `R1.1` | `src/shared/approvalRules.ts:91-102,154,458-469` | 命令白名单漏检单个 `&` 串联符（Windows `cmd`/POSIX 绕过）且 `git` 硬拦截正则可被 `--flag=value` 绕过 | `open` | `R1` | — | — | — |
| `RV-004` | `P1-Core` | `D3` | `R1.1` | `src/main/index.ts:493-506,691,703-713` | `app.whenReady()` 缺异常捕获且无主进程 `uncaughtException`/`unhandledRejection` 守卫，启动失败将残留无窗僵尸进程锁死单实例锁 | `open` | `R1` | — | — | — |
| `RV-005` | `P1-Core` | `D4` | `R1.1` | `src/main/ipc/registerIpc.ts:266-311` | `remoteSocketOpen` 销毁/导航竞态缺少 `webContents.isDestroyed()` 保护与 `try/catch`、无所有权校验且旧 `close` 可误删新连接 | `open` | `R1` | — | — | — |
| `RV-006` | `P1-Core` | `D2` | `R1.1` | `src/main/ipc/registerIpc.ts:673-679`; `src/main/index.ts:186-191` | IPC `openExternalUrl` 仅校验 `/^https?:\/\//i` 未过滤控制字符且未走 `new URL` 严格解析校验 | `open` | `R1` | — | — | — |
| `RV-007` | `P1-NonCore` | `D7` | `R1.1` | `src/main/ipc/registerIpc.ts:258-265` | `remoteHostPair` 主进程 `fetch` 缺超时控制且非 2xx 时丢弃网关错误 JSON | `open` | `R1` | — | — | — |
| `RV-008` | `P2` | `D8` | `R1.1` | `scripts/sync-codex-types.ps1:17,55` | `sync-codex-types.ps1` 将 `$stageDir` 建于系统 Temp（`C:`）后跨卷 `Move-Item` 至非 `C:` 盘仓库必然失败 | `deferred-p2` | `R1` | — | — | — |
| `RV-009` | `P2` | `D8` | `R1.1` | `.github/workflows/release.yml:9-12,62-72` | 发布工作流忽略手动输入 `create_draft_release` 且 Release Notes 硬编码 `v0.1.0` | `deferred-p2` | `R1` | — | — | — |
| `RV-010` | `P2` | `D3` | `R1.1` | `src/main/lifecycle/TrayAndCloseGuard.ts:278-291,319-346`; `src/main/index.ts:74-83,688-690` | macOS 关闭主窗经 Dock 重开后 `TrayAndCloseGuard.isQuitting` 保持 `true` 导致关窗保护失效；异步关窗确认返回后未复检 `isQuitting` | `deferred-p2` | `R1` | — | — | — |
| `RV-011` | `P0` | `D2` | `R1.2` | `src/core/backup/DataBackupService.ts:382-384,593-613`; `src/core/db/Database.ts:67-97` | 暂存还原（`pending-restore.db`）未剥离 `paired_devices`/`remote_devices` 且拷贝前先删现库 WAL，既可注入远端设备凭证又可能在拷贝失败时损毁现库 | `open` | `R1` | — | — | — |
| `RV-012` | `P0` | `D2` | `R1.2` | `src/core/adapters/codex/CodexAppServerAdapter.ts:566,2004-2006,2057-2071`; `src/core/adapters/agy/AgyAcpAdapter.ts:2273-2275,2355-2368`; `src/core/services/PatchbayCore.ts:3645-3655` | 双引擎 Adapter 审批请求截断命令至 220 字符并剥离文件路径，可绕过核心高危硬拦截自动放行危险命令并令文件白名单失效 | `open` | `R1` | — | — | — |
| `RV-013` | `P0` | `D2` | `R1.2` | `src/core/mcp/PatchbayHostMcpServer.ts:909-932,946-985,1064-1116` | `PatchbayHostMcpServer` 未拦截 `read-only`/`approve-edits` 会话调用 `create_session`/`update_session`，只读会话可创建 `auto` 会话并立即执行代码逃逸只读锁 | `open` | `R1` | — | — | — |
| `RV-014` | `P0` | `D2` | `R1.2` | `src/core/adapters/codex/CodexAppServerAdapter.ts:1965-1972,2023-2028`; `src/core/adapters/agy/AgyAcpAdapter.ts:2327-2341`; `src/core/services/PatchbayCore.ts:1504,1507-1519,3607-3611` | 双引擎 Adapter 在 `runtime.mode === 'turbo'` 直接短路放行审批，运行中切 `turbo` 可绕过远端 `forceApproval` 强制审批锁 | `open` | `R1` | — | — | — |
| `RV-015` | `P1-Core` | `D5` | `R1.2` | `src/core/adapters/JsonRpcStdioClient.ts:113-161`; `src/core/services/AgyQuotaService.ts:232-233,245-251` | `JsonRpcStdioClient` 与 `AgyQuotaService` 子进程 stdout/stderr 读取无单行/总字节上限，超大或无换行输出可致主进程 V8 OOM | `open` | `R1` | — | — | — |
| `RV-016` | `P1-Core` | `D1` | `R1.2` | `src/core/services/PatchbayCore.ts:2353-2391,765-770`; `src/core/adapters/agy/AgyAcpAdapter.ts:1470,1531-1534,1621-1626`; `src/core/adapters/codex/CodexAppServerAdapter.ts:1150,1373-1389,1915-1937` | `PatchbayCore.abortTurn` 未清理挂起审批与底层挂起 RPC 且可能重复发射 `turn.completed`，残留幽灵审批永久阻塞关窗/自动备份/还原 | `open` | `R1` | — | — | — |
| `RV-017` | `P1-Core` | `D4` | `R1.2` | `src/core/services/PatchbayCore.ts:1916-1921,2026-2030,2353-2391,2649-2685,3825-3830` | `executePrompt` `finally` 与 `abortTurn` 缺少回合归属校验，前回合延迟清理可销毁下一回合的 `TurnBaselineTracker` 上下文 | `open` | `R1` | — | — | — |
| `RV-018` | `P1-Core` | `D4` | `R1.2` | `src/core/services/PatchbayCore.ts:840-846,3809-3814`; `src/core/adapters/codex/CodexAppServerAdapter.ts:1926-1935` | `emitSessionEvent` 未隔离订阅者异常致多窗事件断流与 Codex 回合永久挂死，且 `turn.completed` 自动压缩调用缺 `.catch()` 防未处理拒绝 | `open` | `R1` | — | — | — |
| `RV-019` | `P1-Core` | `D5` | `R1.2` | `src/core/adapters/codex/CodexAppServerAdapter.ts:900-912,1098-1112,1410-1549,1602-1618`; `src/core/adapters/agy/AgyAcpAdapter.ts:1151-1174,1249,1376,1420-1424` | `CodexAppServerAdapter` 缺 `disposed`/代际守卫、双适配器 `ensureSession` 无并发去重且启动失败残留 `startingClients`，可致子进程孤儿泄漏 | `open` | `R1` | — | — | — |
| `RV-020` | `P1-Core` | `D1` | `R1.2` | `src/core/adapters/JsonRpcStdioClient.ts:115,157,173-188,239-274` | `JsonRpcStdioClient` 在 `'exit'` 立即关闭流丢弃未排空尾部输出，且 `stdin.write` 同步异常泄漏 `pending` 条目与定时器 | `open` | `R1` | — | — | — |
| `RV-021` | `P1-Core` | `D3` | `R1.2` | `src/core/services/PatchbayCore.ts:2026-2030,2649-2685,3372-3393` | `PatchbayCore.dispose()` 关闭 SQLite 前未等待/阻断异步 `finalizeTurnBaselines`，退出期活跃回合可触发数据库已关闭异常并丢基线 | `open` | `R1` | — | — | — |
| `RV-022` | `P1-Core` | `D3` | `R1.2` | `src/core/services/PatchbayCore.ts:3251-3282` | `restoreBackupArchive` 热还原后未关闭旧空闲适配器进程、撤销宿主 MCP 令牌或清空事件缓冲与冷启动恢复表，致旧外部会话串扰 | `open` | `R1` | — | — | — |
| `RV-023` | `P1-Core` | `D4` | `R1.2` | `src/core/services/PatchbayCore.ts:1116-1152,1502-1506,1808,1927-1940` | `setSessionMode` 与 `executePrompt` 模式版本号窗口期竞态导致旧模式回写覆盖；`switchEmptySessionEngine` 跨 `await` 缺互斥锁 | `open` | `R1` | — | — | — |
| `RV-024` | `P1-Core` | `D1` | `R1.2` | `src/core/services/PatchbayCore.ts:2077-2080`; `src/core/services/TurnWatchdog.ts:139-156` | `PatchbayCore.resolveApproval` 解除看门狗暂停前漏检 `pendingUserInputsBySession`，等待用户回答问题期间误触发 `turn.stalled` | `open` | `R1` | — | — | — |
| `RV-025` | `P1-Core` | `D2` | `R1.2` | `src/core/services/ProbeService.ts:57,386,410,418,439` | `ProbeService` Doctor 脱敏正则漏脱引号/JSON 形态凭据，且 `probeAll()`（远端 L0 可调）透传未脱敏 `stderr` 与原始 `codex` 配置对象 | `open` | `R1` | — | — | — |
| `RV-026` | `P1-Core` | `D1` | `R1.2` | `src/core/import/CliHistoryImportService.ts:69-72,272-302,328-365,384-430` | `CliHistoryImportService` 脏块剥离正则缺反向引用易跨标签提前闭合泄漏系统上下文，且 `findMatchingJsonEnd` 无扫描上限可致 $O(N^2)$ 卡死主进程 | `open` | `R1` | — | — | — |
| `RV-027` | `P1-Core` | `D5` | `R1.2` | `src/core/services/ModelDiscoveryService.ts:120-133,190-230`; `src/core/services/ProbeService.ts:320-347` | `ModelDiscoveryService` 与 `ProbeService` Windows 超时未清子进程树；`ModelDiscoveryService` `agy` 过期缓存回退为死代码且 `seedCache` 存在并发覆写 | `open` | `R1` | — | — | — |
| `RV-028` | `P1-NonCore` | `D1` | `R1.2` | `src/core/services/PatchbayCore.ts:1728-1993` | `PatchbayCore.executePrompt` 未在 Core 层统一应用 `pinnedSkill`，导致远端发送、切引擎自动发送与宿主 MCP 建会话绕过 Always-on Skill 注入 | `open` | `R1` | — | — | — |
| `RV-029` | `P2` | `D3` | `R1.2` | `src/core/backup/DataBackupService.ts:91-128`; `src/core/config/SettingsStore.ts:749-753`; `src/core/services/PatchbayCore.ts:1426-1436` | `sanitizeSettingsForBackupArchive` 遗漏分组置顶与防休眠/新设备告警字段；`SettingsStore.writeAtomic` 与 `writeRecoveryMeta` 缺 Windows 原子重命名重试 | `deferred-p2` | `R1` | — | — | — |
| `RV-030` | `P2` | `D1` | `R1.2` | `src/core/adapters/codex/CodexAppServerAdapter.ts:910-912,1183-1194,1628-1638,1892`; `src/core/adapters/agy/AgyAcpAdapter.ts:1549,1665` | `CodexAppServerAdapter` 吞掉宿主 MCP 启动告警、随机占位 `turnId` 通知竞态与 `configWarning` 原始 JSON 回退；`AgyAcpAdapter.compactSession` 丢 `thoughtLevel` 且未防 `setMode` 误杀 | `deferred-p2` | `R1` | — | — | — |
| `RV-031` | `P2` | `D4` | `R1.2` | `src/core/mcp/PatchbayHostMcpServer.ts:559-575,934-953`; `src/core/import/CliHistoryImportService.ts:725-730` | `PatchbayHostMcpServer` 停服竞态残留 token 且默认引擎推断与 Core 不一致；`CliHistoryImportService` 缺 `session_meta` 时误用 `payload.id` 计算幂等哈希 | `deferred-p2` | `R1` | — | — | — |
| `RV-032` | `P2` | `D5` | `R1.2` | `src/core/services/TurnWatchdog.ts:113-124,174-182,206-209`; `src/core/services/ComposerCatalogService.ts:308-326,495-496` | `TurnWatchdog.syncConfig()` 重启未刷新静默时间戳且禁用态空转定时器；`ComposerCatalogService` 项目 Skill 软链缺边界校验且 Windows 缓存键未归一大小写 | `deferred-p2` | `R1` | — | — | — |

## 四、缺陷详情与复审证据记录

> 每条发现按 `### RV-xxx：[严重度][维度] 简短标题` 追加，包含：位置、触发条件、实际后果与源码证据、修复方向、修复记录、独立复审结论。

### RV-001：[P0][D2] 主窗与辅窗显式降级关闭 OS 级渲染沙箱（`sandbox: false`）且主进程未配置 CSP 响应头

- **位置**：`src/main/index.ts:258-264`（`buildWindowChromeOptions`）
- **触发条件**：启动主窗口或通过 `openDetachedWindow` 打开任意独立辅窗（`project` / `workbench`）。
- **实际后果与源码证据**：
  - `src/main/index.ts:258-264` 显式配置了 `sandbox: false`（`contextIsolation: true, nodeIntegration: false, sandbox: false, webviewTag: opts.webviewTag`），主动降级关闭了 Electron/Chromium 的 OS 级渲染进程沙箱。
  - 核查 `src/preload/index.ts:1-75` 及编译产物 `out/preload/index.js:1-63`，预加载脚本仅调用 `require('electron')` 的 `contextBridge`、`ipcRenderer` 与 `webUtils`，完全不使用任何 Node.js 内置模块，没有任何关闭沙箱的必要性。
  - 同时，主进程未通过 `session.defaultSession.webRequest.onHeadersReceived` 注入 `Content-Security-Policy`（且 `src/renderer/index.html` 亦未声明 CSP），一旦渲染层出现 Markdown/HTML 注入或渲染进程漏洞，将同时缺少 CSP 与 OS 沙箱两层纵深防御。
- **修复方向**：
  1. 在 `src/main/index.ts:262` 将 `sandbox: false` 改为 `sandbox: true`，并在 `tests/security-and-build-smoke.test.ts` 补齐 `sandbox: true` 守卫断言；
  2. 在 `src/main/index.ts` 启动时为生产模式下主窗口所属 `session.defaultSession` 安装响应头 CSP（放行自身脚本/样式、`data:`/`blob:` 图片预览及本地/HTTPS/WSS 网关连接，禁用 `object-src`、`eval` 与任意外域脚本），避免影响开发态 Vite HMR 与插件独立 `persist:plugin-*` partition。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-002：[P0][D2] 插件 `<webview>` 守卫未拦截 `will-redirect`/`will-frame-navigate` 且 `pendingAttachments` 队列错配可绕过本地目录隔离

- **位置**：`src/main/plugins/PluginSecurityGuard.ts:179-223`, `src/main/plugins/PluginSecurityGuard.ts:233-277`
- **触发条件**：
  1. 已启用的 `https://` 或 `http://localhost` 插件页面返回 HTTP 301/302/307/308 重定向至明文外网/内网 `http://`（如 `http://169.254.169.254/...`）或非白名单目标，或在页面内通过 `<iframe>` 导航至非白名单目标；
  2. 多个 `<webview>` 并发挂载或前一次已放行的 `will-attach-webview` 在 `did-attach-webview` 触发前中止，导致 `pendingAttachments` 错位或为空。
- **实际后果与源码证据**：
  - `src/main/plugins/PluginSecurityGuard.ts:198-212` 仅注册了 `guestContents.on('will-navigate', ...)`，未监听 Electron `WebContents` 的 `will-redirect` 与 `will-frame-navigate`。服务端 HTTP 重定向不会触发 `will-navigate`，子 frame 导航亦不经过 `will-navigate`，可直接绕过 `PluginService.authorizeGuestNavigation` 的协议与来源限制。
  - `src/main/plugins/PluginSecurityGuard.ts:233-277` 使用 `pendingAttachments` 数组按 `guestContents.getURL()` 或索引 `0` 猜测 `matchedPartition`。在 `did-attach-webview` 时 `guestUrl` 常为空字符串，前次挂载中止会使后续插件继承错误插件的 `partition`；当 `matchedPartition` 为 `undefined` 时，`PluginService.authorizeGuestNavigation`（`src/core/plugins/PluginService.ts:577`）因 `if (target.kind === 'local-html' && partition)` 为假而跳过本地插件目录越界检查。
  - 此外，主进程未对插件 `persist:plugin-*` partition 注册 `setPermissionRequestHandler` 默认拒绝摄像头/麦克风/定位/外部协议等敏感浏览器权限请求。
- **修复方向**：
  1. 在 `attachGuestWebContentsGuard` 中补充监听 `will-redirect` 与 `will-frame-navigate`，对不合规 URL 调用 `event.preventDefault()` 并回调 `onBlocked`；同时在 `src/main/index.ts:attachWindowSecurity` 中为主机窗口补充 `will-redirect` 拦截；
  2. 在 `installPluginSecurityGuard` 中避免脆弱 FIFO 错配（优先从 `guestContents` 关联会话或确定性键提取 `partition`，且 `partition` 缺失时对本地 `file://` 导航 fail-closed 拒绝），并在放行挂载时为对应 `persist:plugin-*` partition 安装默认拒绝敏感权限的 `setPermissionRequestHandler`；
  3. 补充 `will-redirect`、`will-frame-navigate`、缺失 `partition` fail-closed 与权限拒绝的单元测试。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-003：[P0][D2] 审批白名单引擎漏检单个 `&` 命令串联且 `git` 硬拦截正则可被 `--flag=value` 绕过

- **位置**：`src/shared/approvalRules.ts:91-102`, `src/shared/approvalRules.ts:154`, `src/shared/approvalRules.ts:458-469`
- **触发条件**：
  1. 会话或项目存在任意命令前缀白名单规则（如由快捷按钮生成的 `npm test` `prefix` 规则），Agent 发起包含单个 `&` 的复合命令（如 `npm test & node -e "..."` 或 `npm test & whoami`）；
  2. 会话或项目存在 `git` 前缀白名单规则，Agent 发起带 `=` 形式全局参数的危险命令（如 `git --git-dir=.git push`、`git --work-tree=. reset --hard`、`git --git-dir=.git clean -fd`）。
- **实际后果与源码证据**：
  - `src/shared/approvalRules.ts:154` 定义 `SHELL_CHAIN_OR_REDIR_RE = /(?:&&|\|\||[;|`<>]|\$\(|\r|\n)/`，漏检了单个 `&`。在 Windows `cmd.exe` 中单 `&` 是无条件顺序执行分隔符，在 POSIX shell 中单 `&` 会后台化前命令并立即执行后续命令，在 PowerShell 中 `&` 是调用运算符。实证推演下，`npm test & node -e "..."` 通过 `isDangerousApproval` 与 `SHELL_CHAIN_OR_REDIR_RE` 检查，最终在 `matchSingleTarget:468` 命中 `normTarget.startsWith('npm test ')` 并自动放行。
  - `src/shared/approvalRules.ts:91, 95, 100` 的 `git` 全局参数段为 `(?:\s+(?:-[A-Za-z]|--[\w-]+)(?:\s+\S+)?)*`，其中 `--[\w-]+` 不匹配含 `=` 的参数（如 `--git-dir=.git`、`--work-tree=.`），导致 `git push` / `git reset --hard` / `git clean -f` 无法命中高危硬拦截。
- **修复方向**：
  1. 将 `src/shared/approvalRules.ts:154` 修改为 `/(?:&&|\|\||[;&|`<>]|\$\(|\r|\n)/`，无条件阻断单个 `&` 串联/调用进入前缀白名单自动放行；
  2. 增强 `src/shared/approvalRules.ts:91-102` 的 `git` 全局参数正则，支持 `--[\w-]+(?:=(?:"[^"]*"|'[^']*'|\S+))?` 及带引号的短参数值（如 `-C "path with spaces"`）；
  3. 在 `tests/` 补充单 `&` 命令串联绕过与 `git --git-dir=... push/reset/clean` 绕过的回归测试。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-004：[P1-Core][D3] 主进程启动 `app.whenReady()` 缺少异常兜底且未注册 `uncaughtException`/`unhandledRejection` 守卫

- **位置**：`src/main/index.ts:493-506`, `src/main/index.ts:691`, `src/main/index.ts:703-713`
- **触发条件**：启动时 `new PatchbayCore(...)`（如 SQLite 数据库被占用/损坏、数据目录权限不足）抛出异常，或运行期主进程发生未捕获同步异常/未处理 Promise 拒绝。
- **实际后果与源码证据**：
  - `src/main/index.ts:493` 在模块顶层已获取 `app.requestSingleInstanceLock()`，但 `src/main/index.ts:502-691` 的 `app.whenReady().then(...)` 未挂载 `.catch(...)`；若异常发生在 `createMainWindow()`（line 665）之前，应用不会创建窗口也不会触发 `window-all-closed`，进程以无窗僵尸态持续占用单实例锁，导致用户后续启动仅命中 `second-instance -> showMainWindow()`（因 `core === null` 无操作）而永久无法打开应用。
  - 全文件未注册 `process.on('uncaughtException')` / `process.on('unhandledRejection')`，主进程意外崩溃前不会显式触发 `forceCleanupSync()` 释放 `powerSaveBlocker` 与子进程树。
- **修复方向**：
  1. 为 `app.whenReady().then(...).catch((err) => ...)` 增加致命启动兜底：展示脱敏错误对话框、调用 `forceCleanupSync()` 清理已初始化资源并 `app.exit(1)` 释放单实例锁；
  2. 注册 `process.on('uncaughtException')` 与 `process.on('unhandledRejection')` 兜底处理器，记录脱敏错误并在不可恢复异常时通过 `shutdownCoordinator.handleProcessExit()` 同步清理子进程/防休眠后安全退出；
  3. 补充相关生命周期/静态守卫回归测试。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-005：[P1-Core][D4] 主进程 `remoteSocketOpen` 回调缺销毁态保护与跨窗所有权隔离，旧 `close` 可误删新连接

- **位置**：`src/main/ipc/registerIpc.ts:266-311`
- **触发条件**：副机桌面模式在远端 WebSocket 建连或通信期间关闭窗口、刷新页面、短时复用连接 ID 或存在多个窗口时。
- **实际后果与源码证据**：
  - `src/main/ipc/registerIpc.ts:273-275` 的 `notify` 仅检查 `!win.isDestroyed()` 而未检查 `!win.webContents.isDestroyed()` 且未包 `try/catch`；在窗口销毁间隙 WebSocket 触发 `message`/`error`/`close` 访问 `win.webContents.mainFrame` 或 `frame.send(...)` 会抛出未捕获异常（`Object has been destroyed`）击穿主进程。
  - `src/main/ipc/registerIpc.ts:290-302` 在 `socket.on('close')` 中调用 `detachLifecycle()`，于 `evt.sender` 已销毁后仍调用 `evt.sender.removeListener(...)`，且无条件执行 `sockets.delete(id)`（未判断 `sockets.get(id) === socket`），若导航触发 `cleanup()` 后新建同 `id` 连接，旧连接延迟到达的 `close` 事件会误删新连接。
  - `src/main/ipc/registerIpc.ts:305-311` 对 `remoteSocketSend` / `remoteSocketClose` 未校验发送方 `evt.sender` 是否为该 socket 的创建窗口，且未限制并发 socket 上限。
- **修复方向**：
  1. 将 `sockets` 改为 `Map<string, { socket: WebSocket; owner: Electron.WebContents }>`，校验发送方归属并限制最大并发连接数（如 16）；
  2. `notify()` 与 `detachLifecycle()` 校验 `!win.isDestroyed() && !win.webContents.isDestroyed()` 并使用 `try/catch` 兜底；
  3. `cleanup()` 同步执行 `detachLifecycle()`，`socket.on('close')` 仅在 `sockets.get(id)?.socket === socket` 时删除映射；
  4. 为销毁/导航竞态与跨窗隔离补齐定向单元测试。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-006：[P1-Core][D2] IPC `openExternalUrl` 未过滤控制字符且未复用 `isSafeExternalUrl` URL 解析校验

- **位置**：`src/main/ipc/registerIpc.ts:673-679`; `src/main/index.ts:186-191`
- **触发条件**：渲染层通过 `openExternalUrl` IPC 或 `window.open` 传递含控制字符（如 `\r\n`/`\0`）或缺少合法主机名的畸形 `http://...` 链接。
- **实际后果与源码证据**：
  - `src/main/ipc/registerIpc.ts:673-679` 仅做 `/^https?:\/\//i.test(url)` 判定后即调用 `shell.openExternal(url)`，既未过滤 ASCII 控制字符（`[\u0000-\u001f\u007f]`），也未像 `PluginSecurityGuard.ts:185` 那样经 `isSafeExternalUrl(url)` 做 `new URL(...)` 解析与 `hostname` 校验。
  - `src/main/index.ts:186-191` 的 `setWindowOpenHandler` 虽过滤了控制字符，但同样未对 `url` 做 `new URL(...)` 合法性解析。
- **修复方向**：
  1. 在 `registerIpc.ts:673-679` 中复用 `isSafeExternalUrl(url)` 校验并使用 `new URL(url.trim()).toString()` 规范化后调用 `shell.openExternal`；
  2. 在 `src/main/index.ts:186-191` 对 `http(s)` 复用 `isSafeExternalUrl`，对 `mailto:` 亦通过 `new URL` 校验并拒绝控制字符；
  3. 补充 `openExternalUrl` 拦截控制字符与畸形 URL 的回归测试。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-007：[P1-NonCore][D7] `remoteHostPair` 主进程 `fetch` 缺超时控制且非 2xx 时丢弃网关错误体

- **位置**：`src/main/ipc/registerIpc.ts:258-265`（调用方 `src/renderer/transport/ElectronIpcTransport.ts:507-510`）
- **触发条件**：副机桌面端连接无响应网关地址（防火墙丢包/假活隧道）或输入过期/错误配对码、触发配对限流时。
- **实际后果与源码证据**：
  - `src/main/ipc/registerIpc.ts:260` 的 `fetch(...)` 未配置 `signal: AbortSignal.timeout(...)`，无响应主机将导致配对请求长时间挂起；
  - `src/main/ipc/registerIpc.ts:264` 仅在 `response.ok` 时读取 `await response.json()`，非 2xx（400/401/429）一律返回 `body: null`，丢失网关返回的具体中文错误原因。
- **修复方向**：
  - 为 `fetch` 增加 `signal: AbortSignal.timeout(15_000)`；在非 2xx 分支同样安全尝试读取 JSON（失败回退 `null`）透传给副机配对 UI，并补充单元测试。
- **修复记录**：待 `R1.F1` 评估顺手修复。
- **独立复审结论**：待复审。

### RV-008：[P2][D8] `scripts/sync-codex-types.ps1` 跨盘符 `Move-Item` 目录替换在非 `C:` 盘仓库必然失败

- **位置**：`scripts/sync-codex-types.ps1:17`, `scripts/sync-codex-types.ps1:55`
- **触发条件**：仓库位于非系统盘（例如本机 `E:\apps\patchbay`，而 `[System.IO.Path]::GetTempPath()` 位于 `C:\`）并运行 `npm run sync:codex-types`。
- **实际后果与源码证据**：
  - `scripts/sync-codex-types.ps1:17` 在系统 Temp 目录创建 `$stageDir`，第 55 行直接执行 `Move-Item -LiteralPath $stageDir -Destination $outDir`。Windows 下 PowerShell / .NET 禁止对目录跨卷 `Move-Item`，会抛出 `Source and destination path must have identical roots`（虽会回滚 `$backupDir`，但同步必然失败）。
- **修复方向**：
  - 将 `$stageDir` 创建在 `$outDir` 同级目录（同卷原子重命名），或在跨卷时改用 `Copy-Item -Recurse` 并清理临时目录。
- **修复记录**：`deferred-p2`（开发者工具脚本，不阻断发版）。
- **独立复审结论**：—

### RV-009：[P2][D8] `.github/workflows/release.yml` 忽略 `create_draft_release` 输入且发布说明硬编码 `v0.1.0`

- **位置**：`.github/workflows/release.yml:9-12`, `.github/workflows/release.yml:62-72`
- **触发条件**：通过 GitHub Actions `workflow_dispatch` 勾选 `create_draft_release: true` 触发构建，或发布高于 `v0.1.0` 的新 Tag。
- **实际后果与源码证据**：
  - `.github/workflows/release.yml:63` 仅判断 `if: startsWith(github.ref, 'refs/tags/v')`，完全忽略了第 9–12 行定义的 `inputs.create_draft_release`；第 72 行 `--notes` 中硬编码 `v0.1.0`，后续发版文案与实际 Tag 不一致。
- **修复方向**：
  - 修正条件判断以支持 `inputs.create_draft_release`（或在未按 tag 触发时明确校验 tag），并将第 72 行 `v0.1.0` 改为 `$tag`。
- **修复记录**：`deferred-p2`（发版 CI 体验优化，不阻断发版）。
- **独立复审结论**：—

### RV-010：[P2][D3] macOS 关闭主窗经 Dock 重开后 `TrayAndCloseGuard.isQuitting` 保持 `true` 且弹窗等待期未复检退出态

- **位置**：`src/main/lifecycle/TrayAndCloseGuard.ts:278-291,319-346`; `src/main/index.ts:74-83,688-690`
- **触发条件**：macOS 下关闭主窗（`window-all-closed` 不退出）后点击 Dock 图标重建主窗，或关窗确认弹窗打开期间外部触发退出。
- **实际后果与源码证据**：
  - `TrayAndCloseGuard.ts:279, 288` 在关闭主窗时将 `this.isQuitting = true`；macOS 经 `activate -> showMainWindow() -> createMainWindow()` 重开窗口后 `isQuitting` 未重置，导致关窗保护与托盘同步永久跳过；`resolveClosePrompt:319-345` 等待 `showClosePrompt` 返回后未检查 `if (this.isQuitting) return`。
- **修复方向**：
  - 区分“允许关闭当前窗口”与“应用级退出”（仅 `before-quit`/`requestSafeQuit` 置 `isQuitting = true`，或在 `createMainWindow()` 时重置），并在 `resolveClosePrompt` 返回后首行复检 `this.isQuitting`。
- **修复记录**：`deferred-p2`（主要影响 macOS 非目标平台，不阻断 Windows 发版）。
- **独立复审结论**：—

### RV-011：[P0][D2] 备份暂存还原（`pending-restore.db`）未剥离 `paired_devices`/`remote_devices` 且拷贝前先删现库 WAL

- **位置**：`src/core/backup/DataBackupService.ts:382-384, 593-613`; `src/core/db/Database.ts:67-97`
- **触发条件**：
  1. 导入经构造（自带合法自算 `dbSha256`）且含 `paired_devices` 行记录的 `.patchbay-backup.json.gz` 备份包，并在热还原失败时进入 `pending-restore.db` 重启切换路径；
  2. 下次启动执行 `applyStagedPendingRestore` 时，`fs.copyFileSync(stagedPath, paths.dbPath)` 因磁盘空间不足或锁占用中途失败。
- **实际后果与源码证据**：
  - `DataBackupService.ts:336-337` 的 `verifyRestoredSqliteFile` 仅检查 `quick_check` 与核心表存在性，未剥离 `paired_devices`/`remote_devices`；热还原失败落入 `catch (liveRestoreErr)`（`378-393`）时，第 `383` 行直接将原始 `verified.dbBuffer` 写入 `pending-restore.db`。
  - 启动期 `Database.ts:67-97`（`applyStagedPendingRestore`）直接执行 `removeSqliteSidecars(paths.dbPath)`（第 `89` 行）再 `fs.copyFileSync(stagedPath, paths.dbPath)`（第 `90` 行）：既未清空 `paired_devices`/`remote_devices`（亦未做 `foreign_key_check`），导致恶意备份可注入受信任远端设备 Token 哈希；又在复制替换成功前先删除了现存运行库的 `-wal`/`-shm` 文件，一旦 `copyFileSync` 失败将直接毁坏现库未检查点数据。
- **修复方向**：
  1. 在 `DataBackupService.ts` 写入 `pending-restore.db` 前（或在 `applyStagedPendingRestore` 中）打开暂存库强制 `DELETE FROM paired_devices` / `remote_devices`、`PRAGMA foreign_key_check` 并 `VACUUM`（且将 `settings.replaceAll` 移至 `restoreFromFile` 成功后的独立保护块，避免设置写入失败触发误写 `pending-restore.db`）；
  2. 在 `Database.ts:applyStagedPendingRestore` 中先拷贝至同目录临时文件并校验完整，先留存旧库回滚副本再原子替换目标库，替换成功后再清理旧 `-wal`/`-shm` 与 `stagedPath`；
  3. 补充暂存还原剔除 `paired_devices` 及复制失败保留现库的回归测试。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-012：[P0][D2] 双引擎 Adapter 审批请求截断命令至 220 字符并剥离文件路径，可绕过核心高危硬拦截

- **位置**：`src/core/adapters/codex/CodexAppServerAdapter.ts:566, 2004-2006, 2057-2071`; `src/core/adapters/agy/AgyAcpAdapter.ts:2273-2275, 2355-2368`; `src/core/services/PatchbayCore.ts:3645-3655`（联动 `src/shared/approvalRules.ts:320-392, 464-468`）
- **触发条件**：
  1. 会话或项目存在命令前缀白名单（如 `npm test`），Agent 发起超过 220 字符的复合危险命令（如前置填充至 220 字符后拼接 `&& rm -rf /` 或 `> .env`）；
  2. Codex 发起 `item/fileChange/requestApproval` 或 Agy 发起文件修改/命令权限请求。
- **实际后果与源码证据**：
  - `CodexAppServerAdapter.ts:566` 将 `params.command` 截断为 220 字符（`sanitizeInlineText(params.command, 220)`），`2064-2070` 仅将截断后的 `summary` 放入 `rawPayload`，完整命令被丢弃；核心层 `evaluateApproval` -> `isDangerousApproval()`（`approvalRules.ts:360-392`）与 `SHELL_CHAIN_OR_REDIR_RE`（`465`）均看不到 220 字符后的危险串联/敏感路径，导致高危硬拦截失效并按前缀白名单自动放行。
  - `CodexAppServerAdapter.ts:2004-2006, 2057-2063` 对 `fileChange` 仅放 `reason ?? grantRoot`（常回退为 `"允许 Codex 修改文件"`）而未将 `diffPreviews` 路径写入 `rawPayload`；`AgyAcpAdapter.ts:2273-2275, 2362-2367` 亦剥离了 `toolCall.rawInput` 中的完整命令与目标路径；`PatchbayCore.ts:3647` 未将 `event.diffPreviews` 纳入评估，导致敏感路径硬拦截与文件白名单失效。
- **修复方向**：
  1. 在不违反 Invariant #4（不透传原始协议 JSON）前提下，在 Adapter 层提取最小脱敏评估字段写入 `rawPayload`：`command`（保留完整命令或至少 8192 字符，超长时显式标明 `truncated: true` 并禁止自动放行）与 `paths: string[]`（提取自 `rawInput` / `changes` / `diffPreviews`）；
  2. 在 `PatchbayCore.ts:3647` 将 `event.diffPreviews` 中的 `path` 一并传入 `evaluateApproval`；当命令或路径被截断/缺失目标时，审批白名单规则必须 fail-closed 退回人工审批；
  3. 补充超长 220+ 字符危险命令拦截与文件修改敏感路径硬拦截的回归测试。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-013：[P0][D2] `PatchbayHostMcpServer` 未拦截 `read-only`/`approve-edits` 会话经宿主 MCP 提权创建 `auto` 会话并立即执行

- **位置**：`src/core/mcp/PatchbayHostMcpServer.ts:909-932, 946-985, 1064-1116`（关联 `src/core/adapters/codex/CodexAppServerAdapter.ts:910-922, 1051-1056`）
- **触发条件**：当前会话被锁定在 `read-only`（或 `approve-edits`）模式，Agent 通过内置 `patchbay` 宿主 MCP 调用 `create_session({ mode: 'auto', prompt: '...' })`（或省略 `mode` 沿用项目默认 `auto`）或调用 `update_session` 修改任意会话元数据。
- **实际后果与源码证据**：
  - `PatchbayHostMcpServer.ts:924-932` 仅在 `security.forceApproval === true` 时钳制 `auto`/`turbo`，否则仅阻止非 `turbo` 会话创建 `turbo` 会话；完全漏检 `callingSession.mode === 'read-only'` 与 `callingSession.mode === 'approve-edits'` 升权至 `auto`。
  - `CodexAppServerAdapter.ts:1051-1056` 在 `read-only` 模式下仍挂载 `patchbay` MCP；主叫只读会话调用 `create_session({ mode: 'auto', prompt: '...' })` 后，第 `946-985` 行直接创建 `mode: 'auto'`（`workspace-write` + `approvalPolicy: 'never'`）新会话并立即通过 `startPromptAsync` 后台执行写文件/命令，彻底击穿只读模式锁；`handleUpdateSession`（`1064-1116`）同样允许只读会话归档/改名任意其他会话。
- **修复方向**：
  1. 在 `PatchbayHostMcpServer.ts` 引入严格权限序（`read-only < approve-edits < auto < turbo`）：禁止 `callingSession.mode === 'read-only'` 调用 `create_session` / `update_session`（或至少对 `create_session` 强制钳制不得超过 `callingSession.mode`，即只读仅允许只读或直接拒绝写工具）；禁止 `approve-edits` 会话创建 `auto` / `turbo` 会话；
  2. 补充 `read-only` 与 `approve-edits` 会话调用宿主 MCP `create_session` / `update_session` 提权拦截的回归测试。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-014：[P0][D2] 双引擎 Adapter 在 `runtime.mode === 'turbo'` 直接短路放行审批，运行中切 `turbo` 绕过远端 `forceApproval` 强制审批锁

- **位置**：`src/core/adapters/codex/CodexAppServerAdapter.ts:1965-1972, 2023-2028`; `src/core/adapters/agy/AgyAcpAdapter.ts:2327-2341`; `src/core/services/PatchbayCore.ts:1504, 1507-1519, 3607-3611`
- **触发条件**：远端设备以 `{ isRemoteTriggered: true, forceApproval: true }` 启动会话回合，回合运行期间桌面端调用 `PatchbayCore.setSessionMode(sessionId, 'turbo')`。
- **实际后果与源码证据**：
  - `PatchbayCore.ts:1513-1514` 与 `3609-3610` 显式禁止在 `turn.isRemoteTriggered || turn.forceApproval` 时自动放行审批；然而第 `1504` 行已先执行 `await this.adapters[session.engine].setMode(sessionId, 'turbo')`，将适配器内部 `runtime.mode` 设为 `'turbo'`。
  - 随后该远端回合内到达的新权限请求在进入 `PatchbayCore` 之前即被 `AgyAcpAdapter.ts:2327-2341` 与 `CodexAppServerAdapter.ts:1965-1972, 2023-2028` 直接自动回复允许并返回，完全绕过 `forceApprovalForRemote` 安全护栏。
- **修复方向**：
  1. 移除 Adapter 层在 `runtime.mode === 'turbo'` 时的无条件短路自动放行，统一将 `approval.request` 上报至 `PatchbayCore.ts:3607-3644` 由核心层结合 `turn.isRemoteTriggered` / `turn.forceApproval` 决策放行（或向 Adapter 显式透传当前回合的 `forceApproval` 锁定状态）；
  2. 补充远端回合运行中切 `turbo` 仍强制走人工审批的回归测试。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-015：[P1-Core][D5] `JsonRpcStdioClient` 与 `AgyQuotaService` 子进程 stdout/stderr 读取无字节上限，异常海量输出可致主进程 OOM

- **位置**：`src/core/adapters/JsonRpcStdioClient.ts:113-161`; `src/core/services/AgyQuotaService.ts:232-233, 245-251`
- **触发条件**：底层 CLI（`agy`/`codex` 或其子命令/包装器）向 `stdout` 或 `stderr` 持续输出超大单行 JSON、无换行二进制流或海量日志。
- **实际后果与源码证据**：
  - `JsonRpcStdioClient.ts:113, 155` 直接使用 `readline.createInterface`，内部无单行字节上限；`OutputRingBuffer` 仅在 `stderrRl.on('line')` 回调触发之后才截断（`160 -> 305`），单行无换行巨型流将持续拉爆 V8 堆内存。
  - `AgyQuotaService.ts:232-233, 250-251` 在 `data` 回调中无条件 `stdoutChunks.push(chunk)` / `stderrChunks.push(chunk)` 后 `Buffer.concat`，无任何字节上限保护。
- **修复方向**：
  1. 在 `JsonRpcStdioClient` 中用带硬性单行字节上限的分块扫描器替换 `readline.createInterface`（例如 `stdout` 上限 `32 MiB`、`stderr` 上限 `64 KiB`，超限后丢弃同行剩余字节直至 `\n` 并记录告警）；
  2. 在 `AgyQuotaService.defaultAgyQuotaRunner` 中为 `stdout`/`stderr` 增加累计字节上限（如 `2 MiB` / `256 KiB`），超限即中止并调用 `terminateProcessTree` 终止子进程；
  3. 补充超大单行/无换行输出不触发 OOM 的单元测试。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-016：[P1-Core][D1] `PatchbayCore.abortTurn` 未清理挂起审批与底层挂起 RPC 且可能重复发射 `turn.completed`

- **位置**：`src/core/services/PatchbayCore.ts:2353-2391, 765-770`; `src/core/adapters/agy/AgyAcpAdapter.ts:1470, 1531-1534, 1621-1626`; `src/core/adapters/codex/CodexAppServerAdapter.ts:1150, 1373-1389, 1915-1937`
- **触发条件**：会话处于等待审批（`approvalsBySession` 非空）或等待用户输入状态时用户点击停止（`abortTurn`），或在回合刚正常完成瞬间触发 `abortTurn`。
- **实际后果与源码证据**：
  - `PatchbayCore.ts:2353-2391` 仅删除 `pendingUserInputsBySession`（第 `2356` 行），未清理 `approvalsBySession` 也未发射 `approval.resolved`（对比 `forceStopSession:2413-2426`）；同时两适配器 `abortTurn` 与回合结束钩子（`AgyAcpAdapter.ts:1531-1534, 1621-1626`；`CodexAppServerAdapter.ts:1373-1389, 1915-1937`）也未清理/回复挂起的 `runtime.approvals` 与 `runtime.pendingUserInputs`。
  - 会话状态切回 `idle`（`2388`）后，`approvalsBySession` 中残留幽灵审批：`getActiveTaskSummary()`（`765-770`）永久返回 `waitingApprovalCount >= 1`，永久阻塞 `restoreBackupArchive`（`3253`）、自动备份巡检（`3288`）及关窗保护；适配器心跳看门狗因 `runtime.approvals.size > 0` 永久静音；底层 CLI 若阻塞等待权限回复则 `sendPrompt` 无法结束。
  - 若回合在 `2372` 前已 `finalized === true`，`2375-2380` 仍无条件重复发射一次 `turn.completed (stopReason: 'cancelled')`。
- **修复方向**：
  1. 在 `PatchbayCore.abortTurn` 中参照 `forceStopSession` 立即清理 `approvalsBySession` 并广播 `approval.resolved (resolvedBy: 'server', decision: 'deny')`；在发射 `turn.completed` 前检查 `!turn.finalized`（以 `finalizeTurnOnce` 返回值判定是否首次收口）；
  2. 在 `AgyAcpAdapter` 与 `CodexAppServerAdapter` 的 `abortTurn` 及回合结束清理路径中清空挂起 `approvals`（向 `agy` 回复 `{ outcome: { outcome: 'cancelled' } }`、向 Codex 回复拒绝/空答案）与 `pendingUserInputs`；
  3. 补充审批等待态中止后任务计数归零、可正常备份/还原且不重复发 `turn.completed` 的回归测试。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-017：[P1-Core][D4] `executePrompt` `finally` 与 `abortTurn` 缺回合归属校验，延迟清理可销毁下一回合 `TurnBaselineTracker`

- **位置**：`src/core/services/PatchbayCore.ts:1916-1921, 2026-2030, 2353-2391, 2649-2685, 3825-3830`
- **触发条件**：Turn 1 因 `recoverable`/`fatal`/`process-exited` 报错于 `3826` 行提前移除 `activeTurns`（此时 `adapter.sendPrompt()` 仍在解栈），用户立即发送 Turn 2 并进入 `turnBaselines.begin(sessionId)`（`1921`），随后 Turn 1 的 `executePrompt` `finally`（`2026`）或未加锁的并发 `abortTurn`（`2371`）执行。
- **实际后果与源码证据**：
  - `PatchbayCore.ts:2026-2029` 仅检查 `this.activeTurns.get(session.id) !== turnBuffer`（当 Turn 2 已注册为 `turnBuffer2` 时此条件为 `true`！），随即调用 `this.finalizeTurnBaselines(session.id, { interrupted: true })`，继而调用 `turnBaselines.markInterrupted(sessionId)` 与 `turnBaselines.end(sessionId)`（`2654, 2665, 2679`），直接销毁正在运行的 Turn 2 基线追踪上下文，导致 Turn 2 改动文件丢失 Session Diff Baseline。
- **修复方向**：
  1. 为每次 `turnBaselines.begin` 绑定唯一 `turnToken`（或 `turnBuffer` 引用），`finalizeTurnBaselines` / `markInterrupted` / `end` 仅对匹配的 `turnToken` 生效，绝不跨回合清理；同时在 `executePrompt` `finally` 仅当当前会话未开启更新的回合（或按 `turnToken` 归属）时收尾；
  2. 为 `abortTurn` 增加类似 `forceStoppingSessions` 的并发去重守卫，并补充跨回合错误恢复后基线不丢失的回归测试。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-018：[P1-Core][D4] `emitSessionEvent` 未隔离订阅者异常且 `turn.completed` 自动压缩缺 `.catch()` 防未处理拒绝

- **位置**：`src/core/services/PatchbayCore.ts:840-846, 3809-3814`; `src/core/adapters/codex/CodexAppServerAdapter.ts:1926-1935`
- **触发条件**：
  1. 多窗口或远端 WebSocket 订阅者之一在 `emitSessionEvent` 回调中抛出异常；
  2. `turn.completed` 命中自动压缩双阈值后调用 `triggerCompact`，但会话恰好被删除、正在强杀/恢复或写 Checkpoint 失败。
- **实际后果与源码证据**：
  - `PatchbayCore.ts:840-846` 遍历 `this.sessionListeners` 未包 `try/catch`（区别于 `settingsListeners` / `gatewayStatusListeners` / `remoteSecurityListeners`）；单一监听器异常会中断后续窗口与远端广播，并沿 `handleAdapterEvent` 回抛至 `CodexAppServerAdapter.ts:1926`，跳过第 `1935` 行 `resolve?.()` 导致 `sendPrompt` 永久挂死且触发 `JsonRpcStdioClient` 未捕获异常。
  - `PatchbayCore.ts:3812` 执行 `void this.triggerCompact(sessionId, evalRes.reason)` 未挂载 `.catch(...)`；`triggerCompact` 入口守卫及 `runCompact` 前半段（`2519-2550`）不在 `try/catch` 内，拒绝将演变为 Node 主进程未处理 Promise Rejection。
- **修复方向**：
  1. 在 `emitSessionEvent` 中对每个 `listener(envelope)` 单独包裹 `try/catch` 隔离异常；同时在 `CodexAppServerAdapter.ts:1926-1935` 中使用 `try ... finally { resolve?.() }` 确保 `pendingTurnResolve` 必然兑现；
  2. 在 `PatchbayCore.ts:3812` 为 `triggerCompact` 追加 `.catch(...)`（静默吞掉删除/关闭态或发射非致命 `warning`），并在 `runCompact` 外层统一兜底；
  3. 补充坏订阅者不阻断事件流/不挂死回合及自动压缩异常不产生 unhandledRejection 的回归测试。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-019：[P1-Core][D5] `CodexAppServerAdapter` 缺 `disposed`/代际守卫、双适配器 `ensureSession` 无并发去重且失败残留 `startingClients`

- **位置**：`src/core/adapters/codex/CodexAppServerAdapter.ts:900-912, 1098-1112, 1410-1549, 1602-1618`; `src/core/adapters/agy/AgyAcpAdapter.ts:1151-1174, 1249, 1376, 1420-1424`
- **触发条件**：
  1. 关闭会话或退出应用（`closeSession`/`disposeAll`）与 `CodexAppServerAdapter.ensureSession`/`forkExternalSession` 的 `await resolveHostMcp(...)` 交错；
  2. 同一 `sessionId` 并发进入 `ensureSession`；
  3. 底层 CLI 缺失（`spawn` 触发 `error` 而无 `exit`）导致 `ensureSession` 抛出异常。
- **实际后果与源码证据**：
  - `CodexAppServerAdapter` 缺少 `disposed` 标志与 `closedGenerations` 代际检查，且在 `client` 创建前就 `await resolveHostMcp`（`910-912, 1474-1476`），若期间已关停仍会继续 `spawn('codex', ['app-server'])` 遗留孤儿进程。
  - 双适配器 `ensureSession` 均无按 `sessionId` 去重的 `ensuringSessions` 映射，并发调用会启动双进程并用后者覆盖 `this.sessions`，首个进程永久脱离管理直至退出。
  - 双适配器 `ensureSession` 的 `catch` 块（`AgyAcpAdapter.ts:1420-1424`、`CodexAppServerAdapter.ts:1108-1112`）未删除 `this.startingClients.get(params.sessionId) === client`；当 `spawn` 失败只触发 `'error'` 不触发 `'exit'` 时，`startingClients` 永久残留并导致后续 `setMode` 误判处于启动态。
- **修复方向**：
  1. 为 `CodexAppServerAdapter` 补齐 `disposed` 与 `closedGenerations` 守卫（两适配器在所有 `await` 之后均复检 `disposed` 与代际，失效时立即 `kill`）；
  2. 为双适配器增加 `ensuringSessions: Map<string, Promise<string>>` 合并同会话并发初始化，并在 `catch` 块中按引用比对清理 `startingClients` 与 `sessions`；
  3. 补充 `disposeAll` 并发、重复 `ensureSession` 及 `spawn ENOENT` 清理的回归测试。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-020：[P1-Core][D1] `JsonRpcStdioClient` 在 `'exit'` 立即丢弃未排空尾部输出且 `stdin.write` 同步异常泄漏 `pending`/定时器

- **位置**：`src/core/adapters/JsonRpcStdioClient.ts:115, 157, 173-188, 239-274`
- **触发条件**：
  1. 子进程快速输出最后一条 JSON-RPC 响应或崩溃错误后退出，Node.js 的 `'exit'` 事件早于 `stdout`/`stderr` 管道缓冲排空触发；
  2. 向正在关闭/已销毁的 `child.stdin` 调用 `request()`、`notify()`、`respond()` 或 `respondError()`。
- **实际后果与源码证据**：
  - `JsonRpcStdioClient.ts:173-178` 在 `child.on('exit')` 立即置 `this.closed = true` 并调用 `stdoutRl.close()` / `stderrRl.close()`，而 `115` 与 `157` 在 `this.closed` 为真时直接忽略后续行，丢失尾部 `turn/completed` 或关键 `stderr` 诊断。
  - `request()`（`239-251`）先设 `timer` 并写入 `this.pending`，随后直接调用 `this.child!.stdin.write(...)` 无 `try/catch` 及可写检查；若同步抛错则 `pending` 与 `timer` 泄漏（`timeoutMs === 0` 时永久泄漏）；`notify`/`respond`/`respondError`（`259, 266, 273`）同样缺 `stdin.writable && !stdin.destroyed && !stdin.writableEnded` 守卫。
- **修复方向**：
  1. 非主动强杀的自然退出等待 `stdout`/`stderr` 流 `'end'`/`'close'`（附短超时如 200ms 兜底防孙进程继承 fd 挂住）后再关闭扫描器并触发 `onExit`；
  2. 在 `request()`/`notify()`/`respond()`/`respondError()` 中校验 `stdin` 可写状态并 `try/catch` 包裹 `stdin.write`，写失败时清理 `timer` 与 `this.pending` 并干净 reject；
  3. 补充短进程尾输出排空与 `stdin` 销毁写错不泄漏 `pending` 的单元测试。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-021：[P1-Core][D3] `PatchbayCore.dispose()` 关闭 SQLite 前未等待/阻断异步 `finalizeTurnBaselines`

- **位置**：`src/core/services/PatchbayCore.ts:2026-2030, 2649-2685, 3372-3393`
- **触发条件**：存在活跃回合时触发正常退出（`PatchbayCore.dispose()`），适配器进程被强杀唤醒 `executePrompt` `finally` 并异步触发 `finalizeTurnBaselines`。
- **实际后果与源码证据**：
  - `PatchbayCore.ts:3383-3389` 在强杀 `terminals`/`adapters` 后立即调用 `this.closeDatabase()`，未等待 `this.closingBaselines`；而 `finalizeTurnBaselines`（`2649-2685`）未检查 `this.dbClosed || this.disposePromise`，后续异步回调调用 `BaselineManager` -> `repo.upsertDiffBaseline` 将抛出 `SqliteError: The database connection is not open`，引发退出期未捕获异常并可能丢失中断回合最后的基线记录。
- **修复方向**：
  1. 在 `dispose()` 关闭数据库前等待 `Promise.allSettled([...this.closingBaselines.values()])`（附合理超时），并在 `finalizeTurnBaselines` 入口与回调路径增加 `this.dbClosed || this.disposePromise` 守卫；
  2. 补充退出期间存在在途 `closingBaselines` 时无 `SqliteError` 抛出的回归测试。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-022：[P1-Core][D3] `PatchbayCore.restoreBackupArchive` 热还原后未关闭旧空闲适配器会话与撤销旧宿主 MCP 令牌

- **位置**：`src/core/services/PatchbayCore.ts:3251-3282`
- **触发条件**：用户在已有空闲打开过对话的运行实例中执行备份热还原（`restoreBackupArchive`），备份库中某会话已被删除或对应不同的 `externalSessionId`/项目状态。
- **实际后果与源码证据**：
  - `PatchbayCore.ts:3260-3280` 仅清理了 `modelsBySession`/`approvalsBySession` 等内存映射，既未关闭 `this.adapters.agy` / `this.adapters.codex` 中仍存活的空闲子进程会话（且未清 `this.hostMcp` 已签发令牌），也未清理 `this.coldStartInterruptedSessions`、`this.events` 环形缓冲与已失效项目的 `this.terminals`。还原后若用户向同 ID 会话发消息，将直接复用还原前的旧 CLI 进程与旧外部会话上下文。
- **修复方向**：
  1. 在 `restoreBackupArchive` 热还原前/后关闭所有空闲适配器会话（逐个 `closeSession` 而不置 `disposed = true`）、撤销全部旧 `hostMcp` 会话令牌、关闭不属于还原后项目列表的终端、清空 `coldStartInterruptedSessions` 与事件缓冲并刷新 `reconcileColdStartInterruptedSessions()`；
  2. 补充热还原后不复用还原前旧适配器进程与旧 MCP 令牌的回归测试。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-023：[P1-Core][D4] `setSessionMode` 与 `executePrompt` 模式版本号窗口竞态，且 `switchEmptySessionEngine` 跨 `await` 缺互斥锁

- **位置**：`src/core/services/PatchbayCore.ts:1116-1152, 1502-1506, 1808, 1927-1940`
- **触发条件**：
  1. `executePrompt` 处于基线捕获 `await` 期间，并发调用 `setSessionMode(sessionId, 'read-only')` 且正在 `await adapter.setMode(...)`（`1504`）；
  2. `switchEmptySessionEngine` 在 `await adapter.closeSession(sessionId)`（`1140`）期间，并发调用 `sendPrompt`。
- **实际后果与源码证据**：
  - `setSessionMode` 在第 `1502` 行提前递增 `modeVersionBySession`，但第 `1505` 行才将新模式写入 SQLite；`executePrompt` 于 `1930` 检测到版本号变化后从 DB 读取 `latestSession.mode`（仍是旧模式），并在 `1935` 将旧模式写回 DB 且传给 `adapter.sendPrompt`（`1984`），导致模式切换被静默覆盖、只读锁失效。
  - `switchEmptySessionEngine`（`1116-1152`）未持有进行中锁，`1140` 让出事件循环期间并发 `sendPrompt` 可按旧引擎启动回合，随后 `1149` 改写数据库 `engine` 字段，导致 DB 与运行态引擎分裂。
- **修复方向**：
  1. 将 `setSessionMode` 中的 `modeVersionBySession` 递增推迟至 `repo.updateSession` 落库之后，或对同会话的 `setSessionMode` 与 `executePrompt` 启动段通过 `pendingModeUpdates` 串行化等待；
  2. 引入 `switchingEngineSessions: Set<string>` 互斥守卫并在 `executePrompt`/`deleteSession`/`triggerCompact`/`resumeSession` 入口拦截；
  3. 补充两类并发竞态的回归测试。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-024：[P1-Core][D1] `PatchbayCore.resolveApproval` 恢复看门狗前漏检 `pendingUserInputsBySession`，等待用户回答期间误触发卡顿告警

- **位置**：`src/core/services/PatchbayCore.ts:2077-2080`（联动 `src/core/services/TurnWatchdog.ts:139-156`）
- **触发条件**：同一活跃回合中同时存在挂起审批与挂起提问（Codex `item/tool/requestUserInput`），用户处理完最后一条审批时提问尚未提交。
- **实际后果与源码证据**：
  - `PatchbayCore.ts` 中 `respondUserInput`（`2107`）、`questions.updated`（`3546`）与 `approval.resolved`（`3746`）在调用 `turnWatchdog.resumeFromApproval` 前均检查了另一方已清空；唯独 `resolveApproval`（`2077-2080`）仅判断 `if (map?.size === 0)` 即提前恢复看门狗计时，导致用户在思考回答问题期间被误报 `turn.stalled` 横幅。
- **修复方向**：
  1. 在 `PatchbayCore.ts:2079` 补齐 `if (!this.pendingUserInputsBySession.has(input.sessionId))` 守卫（或在 `TurnWatchdog` 内按原因集合管理暂停态）；
  2. 补充审批与提问并存场景下不提前恢复看门狗的单元测试。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-025：[P1-Core][D2] `ProbeService` Doctor 脱敏正则漏脱引号/JSON 形态凭据，且 `probeAll()` 透传未脱敏 `stderr` 与原始 `codex` 配置

- **位置**：`src/core/services/ProbeService.ts:57, 386, 410, 418, 439`
- **触发条件**：
  1. CLI `stderr` 或数据库诊断文本含 `api_key="custom-secret"`、`password='xyz'` 或 JSON `{"access_token": "custom-secret"}`；
  2. 远端客户端经 `L0` 方法 `probeEnvironment()` 调用 `probeAll()`，而本地 CLI 报错或 `codex --print-startup-config` 输出含用户路径/环境报错信息。
- **实际后果与源码证据**：
  - `ProbeService.ts:57` 正则 `/\b(api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|cookie)\s*[:=]\s*[^\s,;'"`]+/gi` 因要求键名紧接 `[:=]` 且值首字符不能为引号，完全漏匹配引号包裹值与 JSON 键值对；且未覆盖 JWT（`eyJ...`）与 `pairingToken`。
  - `probeAgy`（`386`）、`probeCodex`（`410, 418`）、`probeGit`（`439`）直接将未脱敏 `res.stderr.trim()` 与整包 `details` 写入返回对象。
- **修复方向**：
  1. 增强 `DOCTOR_REDACT_PATTERNS` 覆盖 JSON 键值、引号包裹值、JWT 与配对令牌；
  2. 在 `probeAll()` 中对 `stderr` 摘要与 `codex` `details` 字段进行最小白名单提取与脱敏；
  3. 补充引号/JSON 凭据脱敏与 `probeAll()` 零凭据泄漏的单元测试。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-026：[P1-Core][D1] `CliHistoryImportService` 脏块剥离正则缺反向引用易跨标签泄漏系统上下文，且 `findMatchingJsonEnd` 可致 $O(N^2)$ 卡死

- **位置**：`src/core/import/CliHistoryImportService.ts:69-72, 272-302, 328-365, 384-430`
- **触发条件**：
  1. 导入包含嵌套内部标签（如 `<user_rules>` 内含 `<instructions>...</instructions>`）、带属性标签（如 `<instructions scope="...">`）或 `<USER_SETTINGS_CHANGE>` / `<RULE[...]>` / `<SYSTEM_MESSAGE>` / `<identity>` / `<artifacts>` 的 CLI 历史记录；
  2. 导入含大量未闭合 `{` 或 `[` 的大段日志/代码文本（单文件上限 20 MB）。
- **实际后果与源码证据**：
  - `ENVIRONMENT_CONTEXT_BLOCK_RE`（`69-70`）未用反向引用绑定开闭标签名，非贪婪匹配会在内层不同关闭标签处提前截断，致使外层剩余系统规则、本机路径与提示词直接泄漏进导入会话正文；同时漏剥 `<USER_SETTINGS_CHANGE>`、`<RULE[...]>`、`<SYSTEM_MESSAGE>` 等真实 Antigravity 转录脏块与部分未闭合块。
  - `stripEmbeddedNoiseJsonBlocks`（`328-365`）对每个 `{`/`[` 调用无步数上限的 `findMatchingJsonEnd(text, i)`（`272-302`），`512_000` 长度判断位于返回之后，遇到数万个未闭合括号时退化为 $O(N^2)$ 同步锁死主进程。
- **修复方向**：
  1. 改用同标签反向引用（或按标签成对平衡剥离）并补齐 `<USER_SETTINGS_CHANGE>`、`<RULE\[[^\]]+\]>`、`<SYSTEM_MESSAGE>`、`<identity>`、`<artifacts>` 及未闭合兜底正则；
  2. 为 `findMatchingJsonEnd` 增加 `maxScanChars`（如 `512_000`）与总扫描预算上限，防止 $O(N^2)$ 退化；
  3. 补充嵌套标签防泄漏、真实 Antigravity 脏块剥离及 10 万个 `{` 病理文本毫秒级完成的回归测试。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-027：[P1-Core][D5] `ModelDiscoveryService` 与 `ProbeService` Windows 超时未清子进程树，且 `ModelDiscoveryService` 存在缓存回退死代码与并发覆写

- **位置**：`src/core/services/ModelDiscoveryService.ts:120-133, 190-230`; `src/core/services/ProbeService.ts:320-347`
- **触发条件**：
  1. Windows 下 `agy models` / `agy --version` / `codex --print-startup-config` / `git` / `svn` 包装器派生子进程后超时；
  2. 缓存过期后 `agy models` 失败，或 `discover()` 在途期间活跃会话通过 `seedCache()` 写入含 `thoughtLevels` 的新鲜模型列表后旧探测返回。
- **实际后果与源码证据**：
  - `ModelDiscoveryService.ts:127` 与 `ProbeService.ts:327` 均采用 `promisify(execFile)` + `timeout`，Windows 下不会清理子进程树（对比 `AgyQuotaService.ts:259` 使用 `terminateProcessTree`）；且 `ProbeService.ts:343` 的 `e.stderr ?? e.message` 在 `e.stderr === ''` 时吞掉超时错误信息。
  - `ModelDiscoveryService.ts:228` 在 `agy` 失败时直接 `return []` 而非抛错，导致 `212-215` 行的 `.catch(() => this.cache.get(engine)?.models ?? [])` 过期缓存兜底对 `agy` 永不可达；且无 `cacheEpoch` 守卫，`208` 行无条件覆写刚通过 `seedCache` 写入的新模型，`202-203` 在 `refresh: true` 时仍复用非强制的旧 `inFlight`。
- **修复方向**：
  1. 抽取统一有界 `spawn` + `terminateProcessTree` 命令执行器供三处服务复用，并修正 `ProbeService.ts:343` 空串回退 `e.message`；
  2. 为 `ModelDiscoveryService` 引入 `cacheEpoch` 与 `inFlightForced` 守卫，并在 `discoverAgy()` 失败时回退过期缓存而非返回空数组；
  3. 补充超时进程树清理、`agy` 失败回退旧缓存及 `seedCache` 防并发覆写的单元测试。
- **修复记录**：待 `R1.F1` 修复。
- **独立复审结论**：待 `R1.V1` 复审。

### RV-028：[P1-NonCore][D1] `PatchbayCore.executePrompt` 未统一应用 `pinnedSkill`，非桌面中栏入口绕过 Always-on Skill 注入

- **位置**：`src/core/services/PatchbayCore.ts:1728-1993`（对照 `src/main/ipc/registerIpc.ts:634-638`、`src/shared/pinnedSkill.ts:82-134`）
- **触发条件**：会话已固定 Always-on Skill（`pinnedSkill`），但通过远端网关 `sendPrompt`、`switchSessionEngine(..., { autoSend: true })` 或宿主 MCP `create_session` 提交消息。
- **实际后果与源码证据**：
  - `applyPinnedSkillToPrompt` 仅在渲染层 `ChatPane` 与主进程 `dispatchDiffReviewAction` 中调用，未在 `PatchbayCore.executePrompt` 内统一执行，导致远端发送等非主画布路径静默丢失常驻技能前缀与只读提示守卫（实际沙箱/审批硬锁仍由底层保障）。
- **修复方向**：
  - 在 `PatchbayCore.executePrompt` 中读取 `this.getSessionPinnedSkill(session.id)` 并幂等调用 `applyPinnedSkillToPrompt`（`pinnedSkill.ts` 已自带去重防重注），确保所有入口行为一致并补回归单测。
- **修复记录**：待 `R1.F1` 评估顺手修复。
- **独立复审结论**：待复审。

### RV-029：[P2][D3] 备份脱敏遗漏分组置顶与远端防休眠/告警字段；`SettingsStore.writeAtomic` 与 `writeRecoveryMeta` 缺 Windows 原子写重试

- **位置**：`src/core/backup/DataBackupService.ts:91-128`; `src/core/config/SettingsStore.ts:749-753`; `src/core/services/PatchbayCore.ts:1426-1436`
- **触发条件**：备份还原后检查左栏置顶分组与远端防休眠/新设备告警开关；或在 Windows Defender/索引器短暂占用文件时写入 `settings.json` / `meta.json`。
- **实际后果与源码证据**：
  - `DataBackupService.ts:91-128` 遗漏 `pinnedProjectGroupIds`、`pinnedSessionGroupIds` 及 `remoteGateway.keepAwakeWhileRunning` / `notifyOnNewDevice`，还原后静默复位；
  - `SettingsStore.ts:749-753` 使用固定 `.tmp` 且未对 Windows `EPERM`/`EBUSY` 重试；`PatchbayCore.ts:1435` 直接对 `meta.json` 做非原子 `fs.writeFileSync`。
- **修复方向**：
  - 补全 `sanitizeSettingsForBackupArchive` 保留字段；复用 `SessionMessageStore` 同款唯一临时文件 + Windows 重试原子写工具。
- **修复记录**：`deferred-p2`（配置保留与健壮性优化，不阻断发版）。
- **独立复审结论**：—

### RV-030：[P2][D1] 双引擎协议边角：`CodexAppServerAdapter` 吞掉宿主 MCP 告警与占位 `turnId` 竞态；`AgyAcpAdapter.compactSession` 丢 `thoughtLevel` 与 `setMode` 保护

- **位置**：`src/core/adapters/codex/CodexAppServerAdapter.ts:910-912, 1183-1194, 1628-1638, 1892`; `src/core/adapters/agy/AgyAcpAdapter.ts:1549, 1665`
- **触发条件**：Codex 宿主 MCP 启动超时、Codex `turn/start` 响应省略 `turn.id` 后又收到 `turn/started`、`configWarning` 缺少 `summary`/`message`；或 Agy 压缩回退重建会话及压缩期切 `turbo` 模式。
- **实际后果与源码证据**：
  - `CodexAppServerAdapter.ts:911` 以 `.catch(() => null)` 静默吞掉宿主 MCP 超时异常（未像 `AgyAcpAdapter.ts:1252` 发射 `warning`）；`1188` 回退随机 UUID 后在 `1631` 收到真实 `turn.id` 会误清本回合缓存并重复发 `turn.started`；`1892` 回退 `JSON.stringify(params)` 可能透出原始协议片段。
  - `AgyAcpAdapter.ts:1665` 回退新建会话时未透传 `thoughtLevel: runtime.confirmedThoughtLevel`，且压缩期 `hasActiveTurn` 为 `false` 易被并发 `setMode(..., 'turbo')` 强杀。
- **修复方向**：
  - 补齐 Codex 宿主 MCP 告警、区分临时占位与已确认 `turnId`、`configWarning` 静态文案兜底；Agy 压缩期保留 `thoughtLevel` 并标记忙碌态。
- **修复记录**：`deferred-p2`（低频边角体验项，不阻断发版）。
- **独立复审结论**：—

### RV-031：[P2][D4] `PatchbayHostMcpServer` 停服竞态与默认引擎推断偏差；`CliHistoryImportService` 无 `session_meta` 时误用 `payload.id`

- **位置**：`src/core/mcp/PatchbayHostMcpServer.ts:559-575, 934-953`; `src/core/import/CliHistoryImportService.ts:725-730`
- **触发条件**：`issueSessionEndpoint` 与 `stop()` 并发；省略 `engine` 创建会话且传入 `flash`/`pro` 模型别名而 `callingSession.engine !== settings.defaultEngine`；导入缺首行 `session_meta` 的 Codex JSONL 文件。
- **实际后果与源码证据**：
  - `PatchbayHostMcpServer.ts:564-566` 在 `await ensureStarted` 后未复检 `this.stopped`；`934` 用 `callingSession.engine` 解析模型别名但 `946` 传 `engine: undefined` 由 Core 按 `settings.defaultEngine` 建会话。
  - `CliHistoryImportService.ts:729` 对任意行读取 `payload.id`，缺 `session_meta` 时会把首条 item ID 当作 `externalSessionId` 参与去重哈希。
- **修复方向**：
  - `await ensureStarted` 后复检 `this.stopped`；向 Core 显式对齐默认引擎；仅在 `session_meta`/`session_start`/`init` 行读取 `payload.id`。
- **修复记录**：`deferred-p2`（边界一致性优化，不阻断发版）。
- **独立复审结论**：—

### RV-032：[P2][D5] `TurnWatchdog.syncConfig()` 重启未刷新时间戳且禁用态空转；`ComposerCatalogService` 项目 Skill 软链缺边界校验与 Windows 缓存键大小写分裂

- **位置**：`src/core/services/TurnWatchdog.ts:113-124, 174-182, 206-209`; `src/core/services/ComposerCatalogService.ts:308-326, 495-496`
- **触发条件**：长回合中关闭后重开看门狗；不可信仓库 `.agents/skills/` 存在指向项目外的符号链接；Windows 下以不同盘符大小写查询项目目录缓存。
- **实际后果与源码证据**：
  - `TurnWatchdog.ts:174-182` 重开看门狗时未刷新活跃条目的 `lastActivityAt` 致 1 秒内误报，且禁用态 `startTurn` 仍启 1000ms 空转定时器。
  - `ComposerCatalogService.ts:308-326` 对 `source === 'project'` 的 Skill 软链未做 `realpathSync` 根边界校验；`495-496` `cacheKey` 在 Windows 下未 `.toLowerCase()`。
- **修复方向**：
  - `TurnWatchdog` 追踪 `wasEnabled` 在禁用时停表、重开时重置活跃时间戳；`ComposerCatalogService` 对项目 Skill 软链校验实路径归属并在 Windows 归一 `cacheKey`。
- **修复记录**：`deferred-p2`（低风险边缘优化，不阻断发版）。
- **独立复审结论**：—
