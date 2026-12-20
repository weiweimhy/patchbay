# 安全策略（Security Policy）

> **English Summary**: Patchbay `0.2.x` receives security fixes. Key boundaries include defense-in-depth `read-only` locks (Adapter + Core), hardened `<webview>` isolation (`PluginSecurityGuard` with `sandbox: true`, `contextIsolation: true`, no `preload`), strict IPC sender/frame validation, zero temporary files written to user repositories (all state stays in `%APPDATA%\patchbay\`), and zero built-in telemetry. **Never disclose unpatched vulnerabilities in public issues**—please report privately via [GitHub Security Advisories](https://github.com/weiweimhy/patchbay/security/advisories/new).

## 1. 支持版本

| 版本 | 安全修复支持 |
|---|---|
| `0.2.x` | 支持 |
| `< 0.2.0` | 不再支持（建议升级至 `0.2.x`） |

## 2. 安全边界与纵深防御设计

Patchbay 作为本地运行并调度外部 CLI Agent 的桌面工作台，内置以下安全隔离机制：

1. **三档权限与只读模式锁（Read-Only Mode Lock）**：
   - 在 `read-only` 模式下，`AgyAcpAdapter` 固定映射至 `plan`、`CodexAppServerAdapter` / `CodexExecAdapter` 固定映射至只读沙箱，同时 `PatchbayCore` 在核心层直接拦截并拒绝任何来自子进程的写文件/执行命令审批请求。
2. **Global Plugin Dock 硬沙箱隔离**：
   - 所有固定插件均通过 Electron 主进程 `PluginSecurityGuard`（`will-attach-webview` / `did-attach-webview`）强制执行：`nodeIntegration: false`、`contextIsolation: true`、`sandbox: true`、`webviewTag: false`，剥离任何 `preload` 脚本，按插件 ID 分配独立 `persist:patchbay-plugin-*` 分区，禁止嵌套 `<webview>`、禁止远程 UNC `file://` 与越界目录导航。
3. **主进程与渲染层 IPC 边界**：
   - 主窗口启用 `contextIsolation: true`、`nodeIntegration: false`，IPC 桥接层严格校验 `evt.sender === mainWindow.webContents` 与 `mainFrame`，仅放行显式白名单方法，阻断非同源 `will-navigate` 与非法弹窗协议。
4. **Markdown 与工作区路径穿越防护**：
   - 渲染器剥离原生危险 HTML 标签与实体/百分号编码的 `javascript:` / `vbscript:` / `data:` / `blob:` / `chrome:` / UNC 外链；文件树与链接跳转严格阻断 `..` 路径穿越、空字节、跨盘符与盘符相对路径逃逸。
5. **外部 IDE 安全唤起**：
   - 外部 IDE 一键定位全部通过 `child_process.spawn(..., { shell: false })` 与显式参数数组传递，严禁命令字符串拼接与 Shell 注入。
6. **私有数据隔离与零遥测**：
   - Patchbay 不向业务仓库写入任何临时文件，不收集用户源码、对话或 Token 数据，无内置云端遥测上传；所有历史记录与快照仅保留在本机 `%APPDATA%\patchbay\` 目录。
7. **二进制完整性说明**：
   - 当前开源版本暂未配备商业代码签名证书，请始终从官方 GitHub Releases 下载并核对 `SHA256SUMS.txt`。

## 3. 报告安全漏洞

如你发现安全漏洞（例如路径穿越、命令注入、`<webview>` 沙箱逃逸、只读模式绕过或 IPC 越权）：

- **请勿**直接在公开 Issue 中披露未修复的利用细节。
- 请通过仓库的 **GitHub Security Advisories（Private Vulnerability Reporting）** 私密提交漏洞报告，并在报告中尽量包含：
  1. 受影响的 Patchbay 版本号与操作系统环境；
  2. 最小复现步骤或概念验证（PoC）；
  3. 影响范围评估与建议修复思路（可选）。

维护者将在收到私密报告后尽快确认并协同安排修复与安全通告。
