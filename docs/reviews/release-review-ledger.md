# Patchbay 发布前全量代码审查台账（Release Review Ledger）

> 关联施工图：[11-发布前全量代码审查与收敛施工图.md](../specs/11-发布前全量代码审查与收敛施工图.md) · 返回索引：[../Roadmap.md](../Roadmap.md)
> 发布阻断红线：`Open P0 == 0`、`Open P1-Core == 0`、`fixed-pending-verify == 0`、`wontfix-waived (P1-NonCore) <= 3` 且 5 大发布门禁全绿。

## 一、实时收敛看板

| 指标 | 数量 | 发布要求 |
|---|---:|---|
| `Open P0` | 3 | 必须 `= 0` |
| `Open P1-Core` | 3 | 必须 `= 0` |
| `fixed-pending-verify`（待独立复审） | 0 | 必须 `= 0` |
| `Open P1-NonCore` | 1 | 优先清零 |
| `wontfix-waived (P1-NonCore)` | 0 | 上限 `≤ 3`（须附依据） |
| `deferred-p2` | 3 | 不阻断发布 |
| `verified-closed`（已独立复审关闭） | 0 | — |

## 二、全仓源码审查覆盖进度（Round 1）

| 切片 | 负责范围 | 审查状态 | 新增发现数 | 交接文档 |
|---|---|---|---:|---|
| `R1.1` | `src/shared/`、`src/main/`、`src/preload/`、构建打包、CI 与 `scripts/` | Done | 10 | [handoff/R1.1-shared-main-preload-build-audit.md](../handoff/R1.1-shared-main-preload-build-audit.md) |
| `R1.2` | `src/core/{adapters,services,db,config,backup,import,paths.ts}`（不含 `codex/generated/`） | Pending | 0 | — |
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
