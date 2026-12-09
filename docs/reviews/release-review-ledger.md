# Patchbay 发布前全量代码审查台账（Release Review Ledger）

> 关联施工图：[11-发布前全量代码审查与收敛施工图.md](../specs/11-发布前全量代码审查与收敛施工图.md) · 返回索引：[../Roadmap.md](../Roadmap.md)
> 发布阻断红线：`Open P0 == 0`、`Open P1-Core == 0`、`fixed-pending-verify == 0`、`wontfix-waived (P1-NonCore) <= 3` 且 5 大发布门禁全绿。

## 一、实时收敛看板

| 指标 | 数量 | 发布要求 |
|---|---:|---|
| `Open P0` | 0 | 必须 `= 0` |
| `Open P1-Core` | 0 | 必须 `= 0` |
| `fixed-pending-verify`（待独立复审） | 6 | 必须 `= 0` |
| `Open P1-NonCore` | 0 | 优先清零 |
| `wontfix-waived (P1-NonCore)` | 0 | 上限 `≤ 3`（须附依据） |
| `deferred-p2` | 15 | 不阻断发布 |
| `verified-closed`（已独立复审关闭） | 74 | — |

## 二、全仓源码审查覆盖进度（Round 1）

| 切片 | 负责范围 | 审查状态 | 新增发现数 | 交接文档 |
|---|---|---|---:|---|
| `R1.1` | `src/shared/`、`src/main/`、`src/preload/`、构建打包、CI 与 `scripts/` | Done | 10 | [handoff/R1.1-shared-main-preload-build-audit.md](../handoff/R1.1-shared-main-preload-build-audit.md) |
| `R1.2` | `src/core/{adapters,services,mcp,db,config,backup,import,paths.ts}`（不含 `codex/generated/`） | Done | 22 | [handoff/R1.2-core-adapters-orchestration-db-audit.md](../handoff/R1.2-core-adapters-orchestration-db-audit.md) |
| `R1.3` | `src/core/{diff,vcs,gateway,approval,handoff,plugins,ide,analytics,files,utils,terminal,ttl,export,compact}` | Done | 15 | [handoff/R1.3-core-diff-vcs-gateway-plugins-audit.md](../handoff/R1.3-core-diff-vcs-gateway-plugins-audit.md) |
| `R1.4` | `src/renderer/{App,main,index.html,transport,stores,hooks}`、壳层/左栏/全局原语与对应 `utils/` | Done | 10 | [handoff/R1.4-renderer-shell-transport-stores-sidebar-audit.md](../handoff/R1.4-renderer-shell-transport-stores-sidebar-audit.md) |
| `R1.5` | `src/renderer/components/` 对话中栏/输入/编排/切引擎/大纲与对应 `utils/` | Done | 16 | [handoff/R1.5-renderer-chat-composer-streaming-audit.md](../handoff/R1.5-renderer-chat-composer-streaming-audit.md) |
| `R1.6` | `src/renderer/components/` 右栏工作台/CM6 Diff/VCS/终端与对应 `utils/` | Done | 10 | [handoff/R1.6-renderer-workbench-diff-vcs-terminal-audit.md](../handoff/R1.6-renderer-workbench-diff-vcs-terminal-audit.md) |
| `R1.7` | `src/renderer/components/` 设置/插件/报表/导入/远端、`mobile/`、`styles.css` 与 `tests/` 覆盖抽审 | Done | 11 | [handoff/R1.7-renderer-modals-mobile-css-tests-audit.md](../handoff/R1.7-renderer-modals-mobile-css-tests-audit.md) |
| `R1.8` | Round 1 台账去重定级、`npm run pack:dir` 原生模块打包实测与修复批次编排 | Done | 0 | [handoff/R1.8-ledger-triage-pack-dir-and-fix-plan.md](../handoff/R1.8-ledger-triage-pack-dir-and-fix-plan.md) |

### 2.1 R1.8 去重定级、`pack:dir` 打包实测与修复批次编排

- **`npm run pack:dir` 打包与原生模块完整性实测（PASS，新增 P0 = 0）**：
  - `npm run typecheck && npm run build && npm run pack:dir` 退出码 `0`；
  - `release/win-unpacked/resources/app.asar`（`25,904,534` 字节，`2,334` 个文件）完整包含 `out/main/index.js`、`out/preload/index.js`、`out/renderer/*` 及 `resources/icon.{ico,png}`；
  - `release/win-unpacked/resources/app.asar.unpacked` 完整解包 `node_modules/better-sqlite3/prebuilds/win32-x64.node`（`2,021,888` 字节）及 `node_modules/@lydell/node-pty-win32-x64/prebuilds/win32-x64/{conpty.node,conpty_console_list.node,conpty/conpty.dll,conpty/OpenConsole.exe}`，且已正确剔除非 `win32-x64` 平台二进制；主进程 `resolveWindowIconPath()` 对 `.asar` 图标具备自动物化兜底。
- **台账复核、去重归并与定级调整（全量 94 条均具源码实证，零误报剔除；15 条 `P2` 全部确认置 `deferred-p2`）**：
  1. **严重度上调（4 项）**：`RV-085`（`P1-Core` → **`P0`**，键入裸 `%` 即在渲染期 `useMemo` 抛未捕获 `URIError` 致白屏崩溃，命中 `P0.3`）；`RV-007`（`P1-NonCore` → **`P1-Core`**，与 `RV-087` 共同构成桌面副机配对无超时锁死弹窗与丢网关中文错误体）；`RV-028`（`P1-NonCore` → **`P1-Core`**，命中 Spec 1.1 `P1-Core.1` 明文标准：远端/切引擎/宿主 MCP 路径绕过 Always-on Skill 注入）；`RV-045`（`P1-NonCore` → **`P1-Core`**，400ms 超时移除 `error` 监听致延迟 spawn 失败触发主进程 `Unhandled 'error' event` 崩溃）。
  2. **跨切片文件所有权归并（2 项）**：将原 `RV-087` 中 `src/renderer/utils/remoteHostStoreFactory.ts:366-432`（`connectToProfile` 引导失败回滚与 `switchToLocal` 异常捕获）归并入 `RV-050`（`R1.F2` 一次性根治 `remoteHostStoreFactory.ts`），`RV-087` 聚焦 `RemoteHostConnectView.tsx` + `remoteHostHelpers.ts`（`R1.F3b`）；将 `RV-090`（Main/IPC/安全/构建/终端测试守卫）划归 `R1.F1d` 统筹收口，避免跨层改测试。
  3. **跨层协同标注**：`RV-002`↔`RV-035`（均在 `R1.F1`）、`RV-016`↔`RV-058`（前后端中止清审批）、`RV-036`↔`RV-079`（前后端 Undo 对齐 `allowRemoteDiscard`）、`RV-064`↔`RV-077`↔`RV-088`（统一通过 `subscribeDraftClear` 与主机命名空间清理持久化缓存）。
- **Round 1 修复批次队列映射（全部 `12 P0 + 56 P1-Core = 68` 项核心阻断拆为 8 个 ≤10 项高内聚批次）**：

| 批次 | 负责模块域 | 必清核心项（`P0` + `P1-Core`） | 核心数 | 可顺手清零 `P1-NonCore` |
|---|---|---|---:|---|
| `R1.F1` | Main / Shared / Plugin / ExternalIde / Terminal | `RV-001`(P0), `RV-002`(P0), `RV-003`(P0), `RV-035`(P0), `RV-004`, `RV-005`, `RV-006`, `RV-007`, `RV-042`, `RV-045` | 10 | — |
| `R1.F1b` | Core 双引擎适配 / Stdio / MCP / 探测与导入 | `RV-012`(P0), `RV-013`(P0), `RV-014`(P0), `RV-015`, `RV-019`, `RV-020`, `RV-025`, `RV-026`, `RV-027` | 9 | — |
| `R1.F1c` | Core `PatchbayCore` / 看门狗 / 备份还原 / TTL | `RV-011`(P0), `RV-016`, `RV-017`, `RV-018`, `RV-021`, `RV-022`, `RV-023`, `RV-024`, `RV-028`, `RV-043` | 10 | — |
| `R1.F1d` | Core 远端网关 / Diff / VCS / 附件路径 / 安全测试收口 | `RV-033`(P0), `RV-034`(P0), `RV-036`, `RV-037`, `RV-038`, `RV-039`, `RV-040`, `RV-041`, `RV-044`, `RV-090` | 10 | — |
| `R1.F2` | Renderer 壳层 / 传输 / Store / 快捷键（`R1.4`） | `RV-048`(P0), `RV-049`, `RV-050`(含 `remoteHostStoreFactory` 失败回滚), `RV-051`, `RV-052`, `RV-053` | 6 | `RV-054`, `RV-055` |
| `R1.F2b` | Renderer 对话中栏 / 输入编排 / 队列 / 侧聊（`R1.5`） | `RV-058`, `RV-059`, `RV-060`, `RV-061`, `RV-062`, `RV-063`, `RV-064`, `RV-065`, `RV-066`, `RV-067` | 10 | `RV-068`, `RV-069`, `RV-070`, `RV-071` |
| `R1.F3` | Renderer 右侧工作台 / CM6 Diff / VCS / 终端（`R1.6`） | `RV-074`, `RV-075`, `RV-076`, `RV-077`, `RV-078`, `RV-079`, `RV-080` | 7 | `RV-081`, `RV-082` |
| `R1.F3b` | Renderer 弹窗 / 插件 / 远端 / 移动端 / CSS（`R1.7`） | `RV-085`(P0), `RV-084`, `RV-086`, `RV-087`, `RV-088`, `RV-089` | 6 | `RV-091`, `RV-092`, `RV-093` |

## 三、缺陷总表（全局递增编号 `RV-001` 起）

> 状态枚举：`open` | `fixed-pending-verify` | `verified-closed` | `wontfix-waived`（仅限 `P1-NonCore`） | `deferred-p2`

| ID | 严重度 | 维度 | 归属切片 | 文件与行号 | 问题摘要 | 状态 | 发现轮次 | 修复轮次 | 复审轮次 | 回归测试 |
|---|---|---|---|---|---|---|---|---|---|---|
| `RV-001` | `P0` | `D2` | `R1.1` | `src/main/index.ts:258-264` | 主窗与辅窗显式降级关闭 OS 级渲染沙箱（`sandbox: false`）且主进程未配置 CSP 响应头 | `verified-closed` | `R1` | `R1.F1` | `R1` | `tests/security-and-build-smoke.test.ts` + `tests/r1-f1-main-ipc-security.test.ts` |
| `RV-002` | `P0` | `D2` | `R1.1` | `src/main/plugins/PluginSecurityGuard.ts:179-277` | 插件 `<webview>` 守卫未拦截 `will-redirect`/`will-frame-navigate` 且 `pendingAttachments` 队列错配可绕过本地目录隔离，缺分区权限拒绝 | `verified-closed` | `R1` | `R1.F1` | `R1` | `tests/plugin-service-and-guard.test.ts` |
| `RV-003` | `P0` | `D2` | `R1.1` | `src/shared/approvalRules.ts:91-102,154,458-469` | 命令白名单漏检单个 `&` 串联符（Windows `cmd`/POSIX 绕过）且 `git` 硬拦截正则可被 `--flag=value` 绕过 | `verified-closed` | `R1` | `R1.F1` | `R1` | `tests/p7-approval-rules.test.ts` |
| `RV-004` | `P1-Core` | `D3` | `R1.1` | `src/main/index.ts:493-506,691,703-713` | `app.whenReady()` 缺异常捕获且无主进程 `uncaughtException`/`unhandledRejection` 守卫，启动失败将残留无窗僵尸进程锁死单实例锁 | `verified-closed` | `R1` | `R1.F1` | `R1` | `tests/r1-f1-main-ipc-security.test.ts` + `tests/security-and-build-smoke.test.ts` |
| `RV-005` | `P1-Core` | `D4` | `R1.1` | `src/main/ipc/registerIpc.ts:266-311` | `remoteSocketOpen` 销毁/导航竞态缺少 `webContents.isDestroyed()` 保护与 `try/catch`、无所有权校验且旧 `close` 可误删新连接 | `verified-closed` | `R1` | `R1.F1` | `R1` | `tests/r1-f1-main-ipc-security.test.ts` |
| `RV-006` | `P1-Core` | `D2` | `R1.1` | `src/main/ipc/registerIpc.ts:673-679`; `src/main/index.ts:186-191` | IPC `openExternalUrl` 仅校验 `/^https?:\/\//i` 未过滤控制字符且未走 `new URL` 严格解析校验 | `verified-closed` | `R1` | `R1.F1` | `R1` | `tests/r1-f1-main-ipc-security.test.ts` |
| `RV-007` | `P1-Core` | `D7` | `R1.1` | `src/main/ipc/registerIpc.ts:258-265` | `remoteHostPair` 主进程 `fetch` 缺超时控制（联动 `RV-087` 锁死副机配对窗）且非 2xx 时丢弃网关错误 JSON | `verified-closed` | `R1` | `R1.F1` | `R1` | `tests/r1-f1-main-ipc-security.test.ts` |
| `RV-008` | `P2` | `D8` | `R1.1` | `scripts/sync-codex-types.ps1:17,55` | `sync-codex-types.ps1` 将 `$stageDir` 建于系统 Temp（`C:`）后跨卷 `Move-Item` 至非 `C:` 盘仓库必然失败 | `deferred-p2` | `R1` | — | — | — |
| `RV-009` | `P2` | `D8` | `R1.1` | `.github/workflows/release.yml:9-12,62-72` | 发布工作流忽略手动输入 `create_draft_release` 且 Release Notes 硬编码 `v0.1.0` | `deferred-p2` | `R1` | — | — | — |
| `RV-010` | `P2` | `D3` | `R1.1` | `src/main/lifecycle/TrayAndCloseGuard.ts:278-291,319-346`; `src/main/index.ts:74-83,688-690` | macOS 关闭主窗经 Dock 重开后 `TrayAndCloseGuard.isQuitting` 保持 `true` 导致关窗保护失效；异步关窗确认返回后未复检 `isQuitting` | `deferred-p2` | `R1` | — | — | — |
| `RV-011` | `P0` | `D2` | `R1.2` | `src/core/backup/DataBackupService.ts:382-384,593-613`; `src/core/db/Database.ts:67-97` | 暂存还原（`pending-restore.db`）未剥离 `paired_devices`/`remote_devices` 且拷贝前先删现库 WAL，既可注入远端设备凭证又可能在拷贝失败时损毁现库（`R2.F1` 补齐旧 `-wal`/`-shm`/`-journal` 同卷迁出校验与失败回滚） | `fixed-pending-verify` | `R1` | `R1.F1c / R2.F1` | `R1`（打回） | `tests/r1-f1c-core-lifecycle-backup-ttl.test.ts` |
| `RV-012` | `P0` | `D2` | `R1.2` | `src/core/adapters/codex/CodexAppServerAdapter.ts:566,2004-2006,2057-2071`; `src/core/adapters/agy/AgyAcpAdapter.ts:2273-2275,2355-2368`; `src/core/services/PatchbayCore.ts:3645-3655` | 双引擎 Adapter 审批请求截断命令至 220 字符并剥离文件路径，可绕过核心高危硬拦截自动放行危险命令并令文件白名单失效（`R2.F1` 补齐 `AgyAcpAdapter` 缺目标 `targetMissing: true`） | `fixed-pending-verify` | `R1` | `R1.F1b / R2.F1` | `R1`（打回） | `tests/r1-f1b-core-adapters-mcp-probe-import.test.ts` |
| `RV-013` | `P0` | `D2` | `R1.2` | `src/core/mcp/PatchbayHostMcpServer.ts:909-932,946-985,1064-1116` | `PatchbayHostMcpServer` 未拦截 `read-only`/`approve-edits` 会话调用 `create_session`/`update_session`，只读会话可创建 `auto` 会话并立即执行代码逃逸只读锁 | `verified-closed` | `R1` | `R1.F1b` | `R1` | `tests/r1-f1b-core-adapters-mcp-probe-import.test.ts` |
| `RV-014` | `P0` | `D2` | `R1.2` | `src/core/adapters/codex/CodexAppServerAdapter.ts:1965-1972,2023-2028`; `src/core/adapters/agy/AgyAcpAdapter.ts:2327-2341`; `src/core/services/PatchbayCore.ts:1504,1507-1519,3607-3611` | 双引擎 Adapter 在 `runtime.mode === 'turbo'` 直接短路放行审批，运行中切 `turbo` 可绕过远端 `forceApproval` 强制审批锁 | `verified-closed` | `R1` | `R1.F1b` | `R1` | `tests/r1-f1b-core-adapters-mcp-probe-import.test.ts` |
| `RV-015` | `P1-Core` | `D5` | `R1.2` | `src/core/adapters/JsonRpcStdioClient.ts:113-161`; `src/core/services/AgyQuotaService.ts:232-233,245-251` | `JsonRpcStdioClient` 与 `AgyQuotaService` 子进程 stdout/stderr 读取无单行/总字节上限，超大或无换行输出可致主进程 V8 OOM | `verified-closed` | `R1` | `R1.F1b` | `R1` | `tests/r1-f1b-core-adapters-mcp-probe-import.test.ts` |
| `RV-016` | `P1-Core` | `D1` | `R1.2` | `src/core/services/PatchbayCore.ts:2353-2391,765-770`; `src/core/adapters/agy/AgyAcpAdapter.ts:1470,1531-1534,1621-1626`; `src/core/adapters/codex/CodexAppServerAdapter.ts:1150,1373-1389,1915-1937` | `PatchbayCore.abortTurn` 未清理挂起审批与底层挂起 RPC 且可能重复发射 `turn.completed`，残留幽灵审批永久阻塞关窗/自动备份/还原 | `verified-closed` | `R1` | `R1.F1c` | `R1` | `tests/r1-f1c-core-lifecycle-backup-ttl.test.ts` |
| `RV-017` | `P1-Core` | `D4` | `R1.2` | `src/core/services/PatchbayCore.ts:1916-1921,2026-2030,2353-2391,2649-2685,3825-3830` | `executePrompt` `finally` 与 `abortTurn` 缺少回合归属校验，前回合延迟清理可销毁下一回合的 `TurnBaselineTracker` 上下文 | `verified-closed` | `R1` | `R1.F1c` | `R1` | `tests/r1-f1c-core-lifecycle-backup-ttl.test.ts` |
| `RV-018` | `P1-Core` | `D4` | `R1.2` | `src/core/services/PatchbayCore.ts:840-846,3809-3814`; `src/core/adapters/codex/CodexAppServerAdapter.ts:1926-1935` | `emitSessionEvent` 未隔离订阅者异常致多窗事件断流与 Codex 回合永久挂死，且 `turn.completed` 自动压缩调用缺 `.catch()` 防未处理拒绝 | `verified-closed` | `R1` | `R1.F1c` | `R1` | `tests/r1-f1c-core-lifecycle-backup-ttl.test.ts` |
| `RV-019` | `P1-Core` | `D5` | `R1.2` | `src/core/adapters/codex/CodexAppServerAdapter.ts:900-912,1098-1112,1410-1549,1602-1618`; `src/core/adapters/agy/AgyAcpAdapter.ts:1151-1174,1249,1376,1420-1424` | `CodexAppServerAdapter` 缺 `disposed`/代际守卫、双适配器 `ensureSession` 无并发去重且启动失败残留 `startingClients`，可致子进程孤儿泄漏 | `verified-closed` | `R1` | `R1.F1b` | `R1` | `tests/r1-f1b-core-adapters-mcp-probe-import.test.ts` |
| `RV-020` | `P1-Core` | `D1` | `R1.2` | `src/core/adapters/JsonRpcStdioClient.ts:115,157,173-188,239-274` | `JsonRpcStdioClient` 在 `'exit'` 立即关闭流丢弃未排空尾部输出，且 `stdin.write` 同步异常泄漏 `pending` 条目与定时器 | `verified-closed` | `R1` | `R1.F1b` | `R1` | `tests/r1-f1b-core-adapters-mcp-probe-import.test.ts` |
| `RV-021` | `P1-Core` | `D3` | `R1.2` | `src/core/services/PatchbayCore.ts:2026-2030,2649-2685,3372-3393` | `PatchbayCore.dispose()` 关闭 SQLite 前未等待/阻断异步 `finalizeTurnBaselines`，退出期活跃回合可触发数据库已关闭异常并丢基线 | `verified-closed` | `R1` | `R1.F1c` | `R1` | `tests/r1-f1c-core-lifecycle-backup-ttl.test.ts` |
| `RV-022` | `P1-Core` | `D3` | `R1.2` | `src/core/services/PatchbayCore.ts:3251-3282` | `restoreBackupArchive` 热还原后未关闭旧空闲适配器进程、撤销宿主 MCP 令牌或清空事件缓冲与冷启动恢复表，致旧外部会话串扰（`R2.F1` 补齐热还原立即停网关断在线 WS 并作废待兑配对码） | `fixed-pending-verify` | `R1` | `R1.F1c / R2.F1` | `R1`（打回） | `tests/r1-f1c-core-lifecycle-backup-ttl.test.ts` |
| `RV-023` | `P1-Core` | `D4` | `R1.2` | `src/core/services/PatchbayCore.ts:1116-1152,1502-1506,1808,1927-1940` | `setSessionMode` 与 `executePrompt` 模式版本号窗口期竞态导致旧模式回写覆盖；`switchEmptySessionEngine` 跨 `await` 缺互斥锁 | `verified-closed` | `R1` | `R1.F1c` | `R1` | `tests/r1-f1c-core-lifecycle-backup-ttl.test.ts` |
| `RV-024` | `P1-Core` | `D1` | `R1.2` | `src/core/services/PatchbayCore.ts:2077-2080`; `src/core/services/TurnWatchdog.ts:139-156` | `PatchbayCore.resolveApproval` 解除看门狗暂停前漏检 `pendingUserInputsBySession`，等待用户回答问题期间误触发 `turn.stalled` | `verified-closed` | `R1` | `R1.F1c` | `R1` | `tests/r1-f1c-core-lifecycle-backup-ttl.test.ts` |
| `RV-025` | `P1-Core` | `D2` | `R1.2` | `src/core/services/ProbeService.ts:57,386,410,418,439` | `ProbeService` Doctor 脱敏正则漏脱引号/JSON 形态凭据，且 `probeAll()`（远端 L0 可调）透传未脱敏 `stderr` 与原始 `codex` 配置对象 | `verified-closed` | `R1` | `R1.F1b` | `R1` | `tests/r1-f1b-core-adapters-mcp-probe-import.test.ts` |
| `RV-026` | `P1-Core` | `D1` | `R1.2` | `src/core/import/CliHistoryImportService.ts:69-72,272-302,328-365,384-430` | `CliHistoryImportService` 脏块剥离正则缺反向引用易跨标签提前闭合泄漏系统上下文，且 `findMatchingJsonEnd` 无扫描上限可致 $O(N^2)$ 卡死主进程 | `verified-closed` | `R1` | `R1.F1b` | `R1` | `tests/r1-f1b-core-adapters-mcp-probe-import.test.ts` |
| `RV-027` | `P1-Core` | `D5` | `R1.2` | `src/core/services/ModelDiscoveryService.ts:120-133,190-230`; `src/core/services/ProbeService.ts:320-347` | `ModelDiscoveryService` 与 `ProbeService` Windows 超时未清子进程树；`ModelDiscoveryService` `agy` 过期缓存回退为死代码且 `seedCache` 存在并发覆写 | `verified-closed` | `R1` | `R1.F1b` | `R1` | `tests/r1-f1b-core-adapters-mcp-probe-import.test.ts` |
| `RV-028` | `P1-Core` | `D1` | `R1.2` | `src/core/services/PatchbayCore.ts:1728-1993` | `PatchbayCore.executePrompt` 未在 Core 层统一应用 `pinnedSkill`，导致远端发送、切引擎自动发送与宿主 MCP 建会话绕过 Always-on Skill 注入 | `verified-closed` | `R1` | `R1.F1c` | `R1` | `tests/r1-f1c-core-lifecycle-backup-ttl.test.ts` |
| `RV-029` | `P2` | `D3` | `R1.2` | `src/core/backup/DataBackupService.ts:91-128`; `src/core/config/SettingsStore.ts:749-753`; `src/core/services/PatchbayCore.ts:1426-1436` | `sanitizeSettingsForBackupArchive` 遗漏分组置顶与防休眠/新设备告警字段；`SettingsStore.writeAtomic` 与 `writeRecoveryMeta` 缺 Windows 原子重命名重试 | `deferred-p2` | `R1` | — | — | — |
| `RV-030` | `P2` | `D1` | `R1.2` | `src/core/adapters/codex/CodexAppServerAdapter.ts:910-912,1183-1194,1628-1638,1892`; `src/core/adapters/agy/AgyAcpAdapter.ts:1549,1665` | `CodexAppServerAdapter` 吞掉宿主 MCP 启动告警、随机占位 `turnId` 通知竞态与 `configWarning` 原始 JSON 回退；`AgyAcpAdapter.compactSession` 丢 `thoughtLevel` 且未防 `setMode` 误杀 | `deferred-p2` | `R1` | — | — | — |
| `RV-031` | `P2` | `D4` | `R1.2` | `src/core/mcp/PatchbayHostMcpServer.ts:559-575,934-953`; `src/core/import/CliHistoryImportService.ts:725-730` | `PatchbayHostMcpServer` 停服竞态残留 token 且默认引擎推断与 Core 不一致；`CliHistoryImportService` 缺 `session_meta` 时误用 `payload.id` 计算幂等哈希 | `deferred-p2` | `R1` | — | — | — |
| `RV-032` | `P2` | `D5` | `R1.2` | `src/core/services/TurnWatchdog.ts:113-124,174-182,206-209`; `src/core/services/ComposerCatalogService.ts:308-326,495-496` | `TurnWatchdog.syncConfig()` 重启未刷新静默时间戳且禁用态空转定时器；`ComposerCatalogService` 项目 Skill 软链缺边界校验且 Windows 缓存键未归一大小写 | `deferred-p2` | `R1` | — | — | — |
| `RV-033` | `P0` | `D2` | `R1.3` | `src/core/gateway/RemotePolicyGuard.ts:19,247-257`; `src/core/gateway/LocalGatewayServer.ts:342-357,398`; `src/core/services/PatchbayCore.ts:1566-1633` | 远端 `steerSession` 未校验会话与回合模式，绕过 `forceApprovalForRemote` 与禁 `turbo` 策略，可向桌面运行中全自动/免沙箱回合注入任意指令（`R2.F1` 补齐 `runSetSessionMode` 高水位同步 `turn.mode` 及 `RemotePolicyGuard` 双模式校验） | `fixed-pending-verify` | `R1` | `R1.F1d / R2.F1` | `R1`（打回） | `tests/r1-f1d-core-gateway-diff-vcs-fixes.test.ts` |
| `RV-034` | `P0` | `D2` | `R1.3` | `src/core/vcs/VcsService.ts:258-261`; `src/core/diff/BaselineManager.ts:195-218` | `VcsService.restoreFromTrash` 兼容分支放行无 `.meta.json` 的 `BaselineManager` 回收文件，跳过项目/路径归属与外部修改校验，可跨项目静默覆写任意文件 | `verified-closed` | `R1` | `R1.F1d` | `R1` | `tests/r1-f1d-core-gateway-diff-vcs-fixes.test.ts` |
| `RV-035` | `P0` | `D2` | `R1.3` | `src/core/plugins/PluginService.ts:547-607` | `PluginService.authorizeGuestNavigation` 允许网络/本地插件跳转至 `http://127.0.0.1` 本机网关/服务且在缺 `partition` 时 fail-open 放行 `file://` | `verified-closed` | `R1` | `R1.F1` | `R1` | `tests/plugin-service-and-guard.test.ts` |
| `RV-036` | `P1-Core` | `D2` | `R1.3` | `src/core/gateway/RemotePolicyGuard.ts:22`; `src/core/diff/DiffService.ts:858-865` | `RemotePolicyGuard` 将可改写/删除工作区文件的 `undoDiffAction` 误划为 `L1`，绕过 `allowRemoteDiscard`（`L2`）策略门禁 | `verified-closed` | `R1` | `R1.F1d` | `R1` | `tests/gateway-security.test.ts` + `tests/r1-f1d-core-gateway-diff-vcs-fixes.test.ts` |
| `RV-037` | `P1-Core` | `D2` | `R1.3` | `src/core/files/FileTreeService.ts:45-54,597-624`; `src/core/gateway/RemotePolicyGuard.ts:346-351`; `src/core/services/PatchbayCore.ts:2582-2589`; `src/core/paths.ts:38-44` | `stageImageAttachment` 缺会话存在校验与扩展名清洗，且 `assertSafeSegment` 放行 `.`/`_vcs_trash`/控制字符，远端可在伪造/保留目录落盘任意后缀文件 | `verified-closed` | `R1` | `R1.F1d` | `R1` | `tests/gateway-security.test.ts` + `tests/r1-f1d-core-gateway-diff-vcs-fixes.test.ts` |
| `RV-038` | `P1-Core` | `D3` | `R1.3` | `src/core/diff/DiffService.ts:657-667,836,855-857,910-946,971-995,1035-1064,1092-1104,1169` | `DiffService.revertHunk` 修改现有文件前未备份至私有 `trash/`，且 VCS 回撤/Undo 跨子进程 `await` 存在静默覆写外部修改的 TOCTOU 竞态 | `verified-closed` | `R1` | `R1.F1d` | `R1` | `tests/r1-f1d-core-gateway-diff-vcs-fixes.test.ts` |
| `RV-039` | `P1-Core` | `D5` | `R1.3` | `src/core/diff/DiffService.ts:195-197,219-237`; `src/core/diff/BaselineManager.ts:25` | `DiffService` 内存撤销栈与 `BaselineManager.lastSeenDiskHash` 缺总字节上限及删会话/删项目清理，长程审阅持续涨内存 | `verified-closed` | `R1` | `R1.F1d` | `R1` | `tests/r1-f1d-core-gateway-diff-vcs-fixes.test.ts` |
| `RV-040` | `P1-Core` | `D6` | `R1.3` | `src/core/vcs/SvnProvider.ts:24-37,91-92,197-289,315-373` | `SvnProvider` 缺失 `--non-interactive` 与超时/进程树清理可永久挂死；`getCommitDiff`/`getBlame` 缺 GB18030/二进制解码、peg 版本与目录过滤 | `verified-closed` | `R1` | `R1.F1d` | `R1` | `tests/r1-f1d-core-gateway-diff-vcs-fixes.test.ts` |
| `RV-041` | `P1-Core` | `D6` | `R1.3` | `src/core/vcs/GitProvider.ts:45-58,206-216` | `GitProvider.restoreIndex` 在仓库子目录项目下用相对 `cwd` 路径写 `--cacheinfo` 损坏顶层暂存区，且 `defaultGitRunner` 缺非交互环境与超时保护 | `verified-closed` | `R1` | `R1.F1d` | `R1` | `tests/r1-f1d-core-gateway-diff-vcs-fixes.test.ts` |
| `RV-042` | `P1-Core` | `D5` | `R1.3` | `src/core/terminal/TerminalManager.ts:196-246,260-303` | `TerminalManager.emit` 未隔离订阅者异常致 `onExit` 泄漏实例，缺 `disposed` 守卫、`write()` 异常兜底与并发终端上限 | `verified-closed` | `R1` | `R1.F1` | `R1` | `tests/terminal-manager.test.ts` + `tests/crash-recovery-and-process-cleanup.test.ts` |
| `RV-043` | `P1-Core` | `D3` | `R1.3` | `src/core/ttl/TtlCleanupService.ts:151-193,234-268` | `TtlCleanupService` 2GB LRU 遗漏 `_vcs_trash` 与孤儿目录、强清 `tmp/` 误删活跃会话附件，且 Windows 盘符大小写差异致基线表残留孤儿记录 | `verified-closed` | `R1` | `R1.F1c` | `R1` | `tests/compact-ttl-export.test.ts` |
| `RV-044` | `P1-Core` | `D5` | `R1.3` | `src/core/gateway/LocalGatewayServer.ts:238-240,277-286,388-408`; `src/core/gateway/RemotePolicyGuard.ts:387-393`; `src/core/approval/ApprovalRuleEngine.ts:61-68` | `LocalGatewayServer.authError` 缺连接槽位释放与 `terminate` 兜底可耗尽 8 路并发上限；审计日志缺目录确保与轮转容错可致正常 RPC 返回前断链 | `verified-closed` | `R1` | `R1.F1d` | `R1` | `tests/r1-f1d-core-gateway-diff-vcs-fixes.test.ts` + `tests/p7-approval-rules.test.ts` |
| `RV-045` | `P1-Core` | `D7` | `R1.3` | `src/core/ide/ExternalIdeService.ts:584-627` | `ExternalIdeService.spawnDetachedIde` 400ms 超时后移除 `error` 监听器，延迟触发的 spawn 错误将演变为未捕获事件崩溃主进程 | `verified-closed` | `R1` | `R1.F1` | `R1` | `tests/external-ide.test.ts` |
| `RV-046` | `P2` | `D6` | `R1.3` | `src/core/files/FileTreeService.ts:445-459`; `src/core/utils/OutputRingBuffer.ts:35-38`; `src/core/utils/processTree.ts:51,74` | `FileTreeService.readFile` 忽略 `readSync` 实际读长可因尾部零字节误判二进制；`clampBoundedText` 可能劈裂 UTF-16 代理对；`taskkill` 未指定 `System32` 绝对路径 | `deferred-p2` | `R1` | — | — | — |
| `RV-047` | `P2` | `D5` | `R1.3` | `src/core/gateway/TunnelProbeService.ts:10-16`; `src/core/ide/ExternalIdeService.ts:212-237`; `src/core/handoff/HandoffPackService.ts:256-294` | `TunnelProbeService` Windows 超时缺进程树清理；`ExternalIdeService` 同步 `where.exe` 无超时；`createSwitchedSession` 写元数据失败缺回滚 | `deferred-p2` | `R1` | — | — | — |
| `RV-048` | `P0` | `D7` | `R1.4` | `src/renderer/App.tsx:780-831`; `src/renderer/main.tsx:8-12` | `WorkspaceRuntimeView` 在条件提前 `return` 之后调用 `useMemo`/`useCallback` 违反 React Rules of Hooks（切换移动/桌面视图必崩白屏），且全应用缺根级 `ErrorBoundary` 兜底 | `verified-closed` | `R1` | `R1.F2` | `R1` | `tests/r1-f2-renderer-shell-transport-stores-fixes.test.ts` |
| `RV-049` | `P1-Core` | `D4` | `R1.4` | `src/renderer/transport/WebSocketTransport.ts:254-261,347-366,376-426,462-471,626-643,696-792` | `WebSocketTransport` 断线追帧重试覆写丢失 `bufferedLive`、快照后缺口静默丢弃含 `turn.completed` 致永久卡死、心跳超时遇半开连接永不重连、LRU 漏清 `resyncTimers` 且广播/`sendFrame` 无异常隔离 | `verified-closed` | `R1` | `R1.F2` | `R1` | `tests/r1-f2-renderer-shell-transport-stores-fixes.test.ts` |
| `RV-050` | `P1-Core` | `D4` | `R1.4` | `src/renderer/utils/remoteHostStoreFactory.ts:266-432`; `src/renderer/stores/remoteHostStore.ts:28-36`; `src/renderer/utils/pluginDockStoreFactory.ts:76-163` | 切换远程主机/切回本地缺代际并发守卫、`connectToProfile` 引导失败未回滚已销毁 WS 且 `switchToLocal` 缺错捕（归并自 `RV-087`），`PluginDockStore` 缺 `generation`，且切主机未重置 `GlobalSearchStore`/`DialogStore`/`useComposerCatalog` 缓存 | `verified-closed` | `R1` | `R1.F2` | `R1` | `tests/r1-f2-renderer-shell-transport-stores-fixes.test.ts` |
| `RV-051` | `P1-Core` | `D4` | `R1.4` | `src/renderer/stores/workbenchStore.ts:604-615,764-888,988-1032,1083-1134,1399-1508,1809-1828` | `WorkbenchStore` 缺跨主机代际守卫、VCS 刷新 seq 守卫与普通打开 Diff/预览 Tab 竞态守卫（慢返回覆写状态/抢焦点），且 `closeTerminal` 未容错远端已销毁终端致孤儿标签无法关闭 | `verified-closed` | `R1` | `R1.F2` | `R1` | `tests/r1-f2-renderer-shell-transport-stores-fixes.test.ts` |
| `RV-052` | `P1-Core` | `D4` | `R1.4` | `src/renderer/transport/transportRegistry.ts:37-55,75-77,91-95,110-114,129-133`; `src/renderer/transport/ElectronIpcTransport.ts:468-510` | `transportRegistry` 事件广播无异常隔离单监听抛错即断流；`createDesktopGatewaySocket` 存在关闭后延迟 `open` 复活与 `fail()` 漏关主进程 socket；`pairDesktopGateway` 未钳制非法 HTTP status | `verified-closed` | `R1` | `R1.F2` | `R1` | `tests/r1-f2-renderer-shell-transport-stores-fixes.test.ts` |
| `RV-053` | `P1-Core` | `D1` | `R1.4` | `src/renderer/utils/workbenchShortcuts.ts:32,48,63-86` | `resolveWorkbenchSubTabAction` 忽略入参 `targetInWorkbenchOrBody` 且 `tabClose`/`tabIndex` 缺可编辑输入隔离，焦点在主对话区按 `Ctrl+W` 会误关右侧审阅 Diff/预览标签 | `verified-closed` | `R1` | `R1.F2` | `R1` | `tests/r1-f2-renderer-shell-transport-stores-fixes.test.ts` |
| `RV-054` | `P1-NonCore` | `D4` | `R1.4` | `src/renderer/hooks/useComposerCatalog.ts:20-61` | `useComposerCatalog` 切换引擎或项目且新 key 未命中缓存时残留旧引擎/旧项目命令与 Skill 目录，且单次手动 `refresh()` 后 `refreshTick` 不复位致缓存永久失效 | `verified-closed` | `R1` | `R1.F2` | `R1` | `tests/r1-f2-renderer-shell-transport-stores-fixes.test.ts` |
| `RV-055` | `P1-NonCore` | `D7` | `R1.4` | `src/renderer/utils/clipboard.ts:78-88,112-158` | `copyImageToClipboard` / `convertDataUrlToPng` 中 `atob()` 无 `try/catch`，畸形图片 Base64 Data URL 触发未处理 Rejection 而非返回 `false` | `verified-closed` | `R1` | `R1.F2` | `R1` | `tests/r1-f2-renderer-shell-transport-stores-fixes.test.ts` |
| `RV-056` | `P2` | `D7` | `R1.4` | `src/renderer/components/LeftSidebar.tsx:963-1031,2049-2056,4155-4159,4573-4625`; `src/renderer/utils/leftSidebarHelpers.ts:516-556` | 左栏已暂缓会话右键内联编辑无宿主输入框卡住状态；跨项目多选批量移动隐藏/禁用「未分组」入口；置顶/未置顶分组跨区拖拽松手弹回 | `deferred-p2` | `R1` | — | — | — |
| `RV-057` | `P2` | `D7` | `R1.4` | `src/renderer/components/{ContextMenuHost,ConfirmDialogHost,GlobalSessionSearchModal,HomeStage,DetachedWorkbenchShell}.tsx`; `src/renderer/utils/{modalEscapeStack,globalSearchStore,clipboard,workbenchShortcuts}.ts`; `src/renderer/hooks/{markdownLink,useSessionComposer}.ts` | 壳层与交互原语 9 项非阻断边角卫生（子菜单 `ArrowLeft` 焦点跌落、弹窗队列复选框延迟一帧、`modalEscapeStack` 缺 `keyCode===229`、全局搜索防抖期换筛选按 Enter 跳旧结果、`HomeStage` `@` 竞态与拖拽锁、空 `href` 未拦截、实体二次反转义、macOS 工作台便携快捷键等） | `deferred-p2` | `R1` | — | — | — |
| `RV-058` | `P1-Core` | `D4` | `R1.5` | `src/renderer/utils/chatStoreFactory.ts:444-460,570,618-699,985,1023-1068,1132-1261` | `chatStoreFactory` 5 处异步动作缺跨主机 `generation` 守卫，`loadSession` 与 `turn.steered`/回卷并发覆写消息，`applySnapshotSync` 漏检 `workspace===undefined` 且未重置 `compactingBySession`，`abortTurn` 与多处清审批漏清或漏增 `approvalVersions` | `verified-closed` | `R1` | `R1.F2b` | `R1` | `tests/r1-f2b-renderer-chat-composer-fixes.test.ts` |
| `RV-059` | `P1-Core` | `D1` | `R1.5` | `src/renderer/utils/chatStoreFactory.ts:44,966-1000`; `src/renderer/components/ChatPane.tsx:3355-3366,5745,7377-7383` | 非致命 `error` 事件终止回合后残留 `streamingBySession` 致 UI 永久旋转并屏蔽重试卡片，且 `ChatPane` 重试分支硬编码错误乐观前缀 `'__optimistic_user__'` 致 `loadSession` 永不触发 | `verified-closed` | `R1` | `R1.F2b` | `R1` | `tests/r1-f2b-renderer-chat-composer-fixes.test.ts` |
| `RV-060` | `P1-Core` | `D2` | `R1.5` | `src/renderer/utils/safeMarkdown.ts:342-379,828-852` | `safeMarkdown.ts` `isSafeHref` 采用黑名单而非协议白名单，放行非标准危险 URI Scheme、单斜杠 `file:` 与 `/\`/`\/` 网络路径变体（暴露于移动端 PWA 及原生点击/中键导航） | `verified-closed` | `R1` | `R1.F2b` | `R1` | `tests/r1-f2b-renderer-chat-composer-fixes.test.ts` |
| `RV-061` | `P1-Core` | `D1` | `R1.5` | `src/renderer/utils/followUpQueueStore.ts:822-868,919-926,956-970,1003-1065`; `src/renderer/components/ChatPane.tsx:2794-2813` | 追问队列插队中断窗口过早释放且 `waitUntilIdle` 超时静默放行致旧回合 `aborted` 误暂停队列，失败回滚漏检 `hasSession` 复活已删会话，且 `lastSeqBySession` 在主机重启/切主机时永不重置致后续事件全丢 | `verified-closed` | `R1` | `R1.F2b` | `R1` | `tests/r1-f2b-renderer-chat-composer-fixes.test.ts` |
| `RV-062` | `P1-Core` | `D1` | `R1.5` | `src/renderer/components/PromptComposer.tsx:1085-1092,1320-1336,1502-1510,1713-1754,1838-1977`; `src/renderer/components/ChatPane.tsx:5016-5155,5164-5226` | 「压缩并发送」键盘发送路径漏检 `isCompactAndSending` 可双发且切会话串读新会话草稿/协作模式/暂存计数；`@`/`/`/`$` 补全浮层缺修饰键隔离并死锁运行中 `/compact` 入队 | `verified-closed` | `R1` | `R1.F2b` | `R1` | `tests/r1-f2b-renderer-chat-composer-fixes.test.ts` |
| `RV-063` | `P1-Core` | `D1` | `R1.5` | `src/renderer/components/AgentQuestionDock.tsx:67-78,224-256` | `AgentQuestionDock` 受控折叠切换在 `useEffect` 清空全部待确认问题答案与进度，提交返回 `true`/`void` 永锁按钮且静默吞错，自定义输入缺 `keyCode===229` IME 守卫 | `verified-closed` | `R1` | `R1.F2b` | `R1` | `tests/r1-f2b-renderer-chat-composer-fixes.test.ts` |
| `RV-064` | `P1-Core` | `D4` | `R1.5` | `src/renderer/components/SideChatDrawer.tsx:139-140,201-206,263-302,333-446,475-495`; `src/renderer/components/ChatPane.tsx:2825-2830,8116`; `src/renderer/utils/sideChatStore.ts:17,280-306,545-569,577-579` | `SideChatDrawer` 复用实例切主会话污染局部状态、建侧聊缺同步互斥锁与重置代际校验；`sideChatStore.reset()` 漏清 `localStorage` 且未订阅登出清空，4 个输入持久化键无主机命名空间隔离致切主机误删本地队列/暂存箱/侧聊绑定 | `verified-closed` | `R1` | `R1.F2b` | `R1` | `tests/r1-f2b-renderer-chat-composer-fixes.test.ts` |
| `RV-065` | `P1-Core` | `D1` | `R1.5` | `src/renderer/components/ChatPane.tsx:664-666,833,908-924,1114-1144,1453,1597-1617,3788-3856,4160-4276` | `ChatPane` `Ctrl+F` 命中工具输出或 Checkpoint 摘要时目标折叠块仍未挂载；全局搜索跳转在缓存命中时过早消费 nonce 致加载后错位；历史阅读锚点恢复与虚拟列表 8 帧校准冲突弹回偏移 `0` | `verified-closed` | `R1` | `R1.F2b` | `R1` | `tests/r1-f2b-renderer-chat-composer-fixes.test.ts` |
| `RV-066` | `P1-Core` | `D4` | `R1.5` | `src/renderer/components/ChatPane.tsx:2405,2863,2872-2873,4521-4633,5601-5606,5650-5788,7174,7505` | 看门狗「强制中止」`handleAbortTurn` 缺 `try/catch`；审批批量拒绝与看门狗恢复/重试使用全局布尔状态并在切会话清零，导致跨会话提前解锁、重入与通知串会话 | `verified-closed` | `R1` | `R1.F2b` | `R1` | `tests/r1-f2b-renderer-chat-composer-fixes.test.ts` |
| `RV-067` | `P1-Core` | `D5` | `R1.5` | `src/renderer/utils/chatStoreFactory.ts:224-255`; `src/renderer/utils/attachmentPreviewCache.ts:9-13,19-29,72-101` | `chatStoreFactory` 20+ 会话缓存缺删会话清理与 LRU 上限；`attachmentPreviewCache` 缺总字节上限、全仓零清理调用点且无 `cacheEpoch` 防清缓存后在途加载回写污染 | `verified-closed` | `R1` | `R1.F2b` | `R1` | `tests/r1-f2b-renderer-chat-composer-fixes.test.ts` |
| `RV-068` | `P1-NonCore` | `D7` | `R1.5` | `src/renderer/components/ModelPickerPopover.tsx:296-353`; `src/renderer/components/ComposerPlusMenu.tsx:228-255`; `src/renderer/components/PromptComposer.tsx:1115-1144` | `ModelPickerPopover` 根 `Enter` 拦截破坏 Portal 子菜单/档位芯片/工具按钮操作；工具栏 `+`/权限模式弹出层点击输入框不关闭且 `Enter` 发送穿透误触菜单项 | `verified-closed` | `R1` | `R1.F2b` | `R1` | `tests/r1-f2b-renderer-chat-composer-fixes.test.ts` |
| `RV-069` | `P1-NonCore` | `D1` | `R1.5` | `src/renderer/components/PromptComposer.tsx:1903,1935,3250-3258,3508-3546,4396` | 运行中默认 Steer 模式提交工作台斜杠命令未分流至追问队列；队列单条模型选择器未解析 `<model>::<effort>` 致 Codex 思考档下拉消失与切换误清 | `verified-closed` | `R1` | `R1.F2b` | `R1` | `tests/r1-f2b-renderer-chat-composer-fixes.test.ts` |
| `RV-070` | `P1-NonCore` | `D4` | `R1.5` | `src/renderer/components/SwitchEngineModal.tsx:202-245`; `src/renderer/components/ChatPane.tsx:6115-6139,6203-6219,6398-6430` | `SwitchEngineModal` 重新生成确认与提交缺竞态/防重入守卫且关窗后报错不可见；`ChatPane` 分叉与导出缺同步并发锁，分叉异步返回强切当前会话且导出通知串会话 | `verified-closed` | `R1` | `R1.F2b` | `R1` | `tests/r1-f2b-renderer-chat-composer-fixes.test.ts` |
| `RV-071` | `P1-NonCore` | `D5` | `R1.5` | `src/renderer/utils/chatProcessSummary.ts:46-58`; `src/renderer/utils/followUpQueueStore.ts:813-818,951-955,1020-1026` | `extractThinkingPreview` 在流式思考期每 delta 全量分割正则清洗形成 $O(N^2)$ 性能退化；`followUpQueueStore` `observedRunningSessions` 在 `await` 后标记可遗留脏运行态 | `verified-closed` | `R1` | `R1.F2b` | `R1` | `tests/r1-f2b-renderer-chat-composer-fixes.test.ts` |
| `RV-072` | `P2` | `D7` | `R1.5` | `src/renderer/components/{SideChatDrawer,PromptComposer,ChatPane,AgentQuestionDock,TurnMinimapRail,ComposerCompletionPopup}.tsx` | 对话中栏组件次级交互与状态卫生汇总（侧聊模式失败未回滚/转主提前清线程、暂存箱恢复未禁暂存中、代码块双击永久改文案、外链图灯箱复制必败、`AgentQuestionDock` updater 内定时、`TurnMinimapRail` Esc 冒泡等） | `deferred-p2` | `R1` | — | — | — |
| `RV-073` | `P2` | `D1` | `R1.5` | `src/renderer/utils/{safeMarkdown,markdownLinkHelpers,contextBreakdownHelpers,chatPaneHelpers,outputTrim,virtualList,sideChatStore,followUpQueueStore,agentQuestionHelpers,composerCompletionHelpers,composerHelpers}.ts` | 对话辅助工具边界与防御卫生汇总（含 `%` 中文路径解码与 `codespan` `&` 双重转义、`contextRatio<=0.6` 预警反超、`aborted` 重试漏判 `hasSteps`、`sideChatStore` 淘汰序、队列编辑丢非内置斜杠标志、越界选项校验与 Codex 同名 `$skill` 隐藏等） | `deferred-p2` | `R1` | — | — | — |
| `RV-074` | `P1-Core` | `D7` | `R1.6` | `src/renderer/components/TerminalPanel.tsx:131-134,193-217,402,442,683-701,735-738,934-973,1156-1179,1319-1332`; `src/renderer/components/RightWorkbench.tsx:3742-3758` | 隐藏保活 `TerminalPanel` 未按 `visible` 释放 `modalEscapeStack` 劫持全局 `Esc` 并致全工作台 Diff/预览/VCS 快捷键失灵；存在已销毁 xterm 异步访问、PTY 写/缩放未捕获拒绝、监听无异常隔离与并发建/关/重启缺锁 | `verified-closed` | `R1` | `R1.F3` | `R1` | `tests/r1-f3-renderer-workbench-diff-vcs-terminal-fixes.test.ts` |
| `RV-075` | `P1-Core` | `D4` | `R1.6` | `src/renderer/components/RightWorkbench.tsx:1088-1092,1246-1333,3048,3106,3174`; `src/renderer/components/CodeMirrorDiffView.tsx:459,619-627,708-741` | `RightWorkbench` 对 `CodeMirrorDiffView` 与 `ReadOnlyCodePreview` 仅以无项目前缀的 `activeTab.id` 作为 React `key`，跨项目切换同名文件串用滚动位、未保存批注草稿（保存串项目）与查找/跳行态 | `verified-closed` | `R1` | `R1.F3` | `R1` | `tests/r1-f3-renderer-workbench-diff-vcs-terminal-fixes.test.ts` |
| `RV-076` | `P1-Core` | `D1` | `R1.6` | `src/renderer/components/CodeMirrorDiffView.tsx:646-656,1011-1032,1295-1314,1344-1398,1474-1544,2180-2189,2236-2251,2759-2772`; `src/renderer/components/RightWorkbench.tsx:1426-1446` | `CodeMirrorDiffView` 批注编辑每键重推 `modalEscapeStack` 抢焦点且 IME `Esc` 冒泡清空草稿，折叠隐藏/批注弹窗态仍拦截 `F7`/`Ctrl+PageDown`，高危确认操作缺并发锁与过期闭包守卫，搜索更新器内调 `editorView.dispatch` | `verified-closed` | `R1` | `R1.F3` | `R1` | `tests/r1-f3-renderer-workbench-diff-vcs-terminal-fixes.test.ts` |
| `RV-077` | `P1-Core` | `D4` | `R1.6` | `src/renderer/utils/diffReviewCommentsStore.ts:4,184,236-349,368-372`; `src/renderer/components/RightWorkbench.tsx:633-644,2034-2111,2945-2954`; `src/renderer/components/CodeMirrorDiffView.tsx:743-767,1820-1830`; `src/renderer/components/DetachedWorkbenchShell.tsx:66-116` | Diff 审阅批注跨窗 `insert` 未待主窗落盘即先删草稿且双窗无合并覆写 `localStorage`，同窗入队即判成功并缺并发锁/异常捕获（文件树/Hub 双击双发），无主机隔离/登出清理且「清空全部」无确认 | `verified-closed` | `R1` | `R1.F3` | `R1` | `tests/r1-f3-renderer-workbench-diff-vcs-terminal-fixes.test.ts` |
| `RV-078` | `P1-Core` | `D4` | `R1.6` | `src/renderer/components/RightWorkbench.tsx:1999-2006,2127-2173,2416-2492` | `RightWorkbench` 按需恢复 `rehydrateDiffTab`/`rehydratePreviewTab` 因 `validProjectSessionIds` 随任意会话更新重建而反复清空错误重触发请求风暴，且实时 Diff 自动刷新缺卸载/切会话取消守卫与外层 `.catch()` | `verified-closed` | `R1` | `R1.F3` | `R1` | `tests/r1-f3-renderer-workbench-diff-vcs-terminal-fixes.test.ts` |
| `RV-079` | `P1-Core` | `D3` | `R1.6` | `src/renderer/components/VcsPanel.tsx:1055-1154,1361-1375,1588`; `src/renderer/components/CodeMirrorDiffView.tsx:1432,2731` | `VcsPanel` 批量 Undo 在首项缺 `trashPath` 时直接抛错阻断后续有效备份恢复，提交/回撤/撤销缺同步并发锁与卸载守卫，Undo 按钮未受远端 `canDiscardOrRevert` 策略门禁，提交框缺 `keyCode===229` IME 守卫 | `verified-closed` | `R1` | `R1.F3` | `R1` | `tests/r1-f3-renderer-workbench-diff-vcs-terminal-fixes.test.ts` |
| `RV-080` | `P1-Core` | `D6` | `R1.6` | `src/renderer/utils/codeMirrorShared.ts:10-17,76-86`; `src/renderer/components/CodeMirrorDiffView.tsx:590-598,956-985`; `src/renderer/components/RightWorkbench.tsx:1228-1235,1349-1364` | `codeMirrorShared.normalizeDocNewlines` 未规范化独立 `\r`，导致含 `\r` 文件在 CM6 Diff/预览中每次渲染反复触发伪增量替换与滚动跳动，且 `findTextMatchesInDoc`/`totalDocLines` 漏计行数致跳行错位 | `verified-closed` | `R1` | `R1.F3` | `R1` | `tests/r1-f3-renderer-workbench-diff-vcs-terminal-fixes.test.ts` |
| `RV-081` | `P1-NonCore` | `D1` | `R1.6` | `src/renderer/components/RightWorkbench.tsx:1145-1183,1216-1222,1368-1423,1719-1735` | `ReadOnlyCodePreview` 从 Markdown 渲染/CSV 表格态跳行切回源码态遗漏行高亮脉冲且切换模式残留 `findOpen`，预览内 Markdown 相对链接按项目根而非当前文档目录解析并静默吞错 | `verified-closed` | `R1` | `R1.F3` | `R1` | `tests/r1-f3-renderer-workbench-diff-vcs-terminal-fixes.test.ts` |
| `RV-082` | `P1-NonCore` | `D7` | `R1.6` | `src/renderer/components/RightWorkbench.tsx:421-427,2845-2865,2973-2977,3069-3080,3112-3117,3181-3186,3195-3200`; `src/renderer/components/VcsPanel.tsx:1546-1551,1770-1775` | `RightWorkbench` 与 `VcsPanel` 多处打开预览/Diff 与刷新目录树调用缺 `.catch()` 错误反馈，文件被删或断网时产生未处理 Promise Rejection 且无 Toast 提示 | `verified-closed` | `R1` | `R1.F3` | `R1` | `tests/r1-f3-renderer-workbench-diff-vcs-terminal-fixes.test.ts` |
| `RV-083` | `P2` | `D5` | `R1.6` | `src/renderer/components/{RightWorkbench,VcsPanel,CodeMirrorDiffView}.tsx`; `src/renderer/utils/{codeMirrorShared,diffTabLru}.ts` | 右栏工作台次级性能与边界卫生汇总（`mountedTerminalProjectIds` 无上限、`vcsInitLoadedRef` 不重置、展开全部确认旧闭包、`ReadOnlyCodePreview` 非源码态预建隐藏 CM6、本文件批注条文案歧义、Unicode 长度变体查找偏移与 patch 空上下文行计数） | `deferred-p2` | `R1` | — | — | — |
| `RV-084` | `P1-Core` | `D5` | `R1.7` | `src/renderer/components/SettingsModal.tsx:498,600-639,881,1332-1372,2791,3196-3210` | `SettingsModal` Doctor 自检失败因 `useEffect` 依赖循环无限重触发 CLI 探针风暴；「快速验证 SVN」临时改写持久化 `settings.json` 与保存竞态覆写；异步加载缺 `seq` 守卫、确认前缺锁、`isProjectDefaultsDirty` 未入脏保护且审批规则框缺 IME 守卫 | `verified-closed` | `R1` | `R1.F3b` | `R1` | `tests/r1-f3b-renderer-modals-mobile-css-fixes.test.ts` |
| `RV-085` | `P0` | `D7` | `R1.7` | `src/renderer/utils/pluginDockHelpers.ts:132,183-192`; `src/renderer/components/GlobalPluginDock.tsx:455-458,506-552,598-637,750-753` | `validatePluginEntryInput` 对 `file://` URL 直接调用 `decodeURIComponent` 无 `try/catch`，键入含裸 `%` 路径即在渲染期抛 `URIError` 白屏崩溃；前端放行 `file:////` UNC 路径；插件管理多处异步动作缺错捕/并发锁且「唤醒」绕过脏表单确认 | `verified-closed` | `R1` | `R1.F3b` | `R1` | `tests/r1-f3b-renderer-modals-mobile-css-fixes.test.ts` |
| `RV-086` | `P1-Core` | `D4` | `R1.7` | `src/renderer/components/RemoteGatewaySettings.tsx:138,180-198,235-290,360-498` | `RemoteGatewaySettings` 混用非响应式 `getTransportMode()`、首挂载双发无 `seq`/卸载守卫，配对码生成/网关启停/设备吊销缺同步并发锁，停网关先写 `enabled:false` 失败脱节，外部单字段更新覆写全部未保存表单 | `verified-closed` | `R1` | `R1.F3b` | `R1` | `tests/r1-f3b-renderer-modals-mobile-css-fixes.test.ts` |
| `RV-087` | `P1-Core` | `D4` | `R1.7` | `src/renderer/components/RemoteHostConnectView.tsx:96-131,149-171,197,297-309,353,637,701`; `src/renderer/utils/remoteHostHelpers.ts:276-344` | 副机配对缺前端超时保护（联动 `RV-007` 锁死 `RemoteHostConnectView` 弹窗）且缺并发提交锁、移除错误捕获与重命名 IME 守卫（注：原 `remoteHostStoreFactory.ts:366-432` 回滚项已归并至 `RV-050`） | `verified-closed` | `R1` | `R1.F3b` | `R1` | `tests/r1-f3b-renderer-modals-mobile-css-fixes.test.ts` |
| `RV-088` | `P1-Core` | `D6` | `R1.7` | `src/renderer/mobile/MobileChatTab.tsx:491-512,600-602,796-876,1085,1426,1438-1472`; `src/renderer/mobile/MobileChangesTab.tsx:119,286-298,344-387`; `src/renderer/mobile/MobilePwaShell.tsx:168-171`; `src/renderer/mobile/RemotePairingGate.tsx:114-129,327-368`; `src/renderer/utils/composerHelpers.ts:3-7,413-419` | 移动端 `MobileChatTab` 发送按钮漏判附件致纯图无法发送、`waiting-approval` 卡死态无强停入口、审批/发消息/强停缺并发锁；`MobileChangesTab` 加载中折叠或切范围致 `diffLoading` 永久卡死；`RemotePairingGate` 退出漏清队列/暂存箱/侧聊/批注缓存（`R2.F2` 修正 `PERSISTED_BUSINESS_STORAGE_KEYS` 同源引用 5 个真实键名并补齐真实 Store 读写全清回归单测） | `fixed-pending-verify` | `R1` | `R1.F3b / R2.F2` | `R1`（打回） | `tests/r1-f3b-renderer-modals-mobile-css-fixes.test.ts` |
| `RV-089` | `P1-Core` | `D7` | `R1.7` | `src/renderer/styles.css:150,190,4740-4749,5380,5884-5886,8537,16331,20677-22019,23142-23304`; `src/renderer/components/RemoteGatewaySettings.tsx:602`; `src/renderer/mobile/mobile.css:1732,1928-1962` | `.composer-shell`/`.composer-card` `container-type` 锁死堆叠上下文致输入区弹出层被上方浮层遮挡，`.model-picker-submenu` `z-index:9999` 越级盖过确认框与右键菜单，`.mobile-force-stop-btn.is-armed` 红底被 `button:hover` 覆写，且 8 处未定义暗色变量致告警与边框失效 | `verified-closed` | `R1` | `R1.F3b` | `R1` | `tests/r1-f3b-renderer-modals-mobile-css-fixes.test.ts` |
| `RV-090` | `P1-Core` | `D8` | `R1.7` *(归 `R1.F1d`)* | `tests/security-and-build-smoke.test.ts:408-414,435-443,455-496`; `tests/fixtures/round1/main.cjs:98-102`; `tests/terminal-manager.test.ts:1-35`; `tests/p7-approval-rules.test.ts:603-605` | 核心安全与主进程测试守卫存在严重盲区与假绿：`security-and-build-smoke` 漏检 `sandbox:true` 且无构建产物时零断言早退、`src/main/index.ts` 与 `registerIpc.ts` 零运行时单测、`terminal-manager` 仅 35 行未验进程退出、10+ 核心弹窗全靠 `readFileSync` 源码 grep | `verified-closed` | `R1` | `R1.F1d` | `R1` | `tests/security-and-build-smoke.test.ts` + `tests/r1-f1-main-ipc-security.test.ts` + `tests/terminal-manager.test.ts` + `tests/p7-approval-rules.test.ts` |
| `RV-091` | `P1-NonCore` | `D4` | `R1.7` | `src/renderer/components/UsageReportModal.tsx:130,168-220,424-463` | `UsageReportModal` 将报表查询与配额探针耦合在同一 `Promise.all` 致配额失败拖垮账本页，无效自定义日期早退未作废在途请求，常驻挂载切主机残留筛选与缓存，导出缺同步锁 | `verified-closed` | `R1` | `R1.F3b` | `R1` | `tests/r1-f3b-renderer-modals-mobile-css-fixes.test.ts` |
| `RV-092` | `P1-NonCore` | `D1` | `R1.7` | `src/renderer/components/CliHistoryImportModal.tsx:190-198,221-227,255-355,370`; `src/renderer/components/OnboardingWizardModal.tsx:77-90,120-137,175-181,213-219,266-311,317,662` | `CliHistoryImportModal` 筛选后提交仍导入隐藏已选项、关窗未作废在途扫描且导入重扫缺 `seq`；`OnboardingWizardModal` IDE 探测慢返回覆写手选预设、`handleSkip` 失败仍叠开设置中心、缺 `cursor` 预设且指引路径文案过时 | `verified-closed` | `R1` | `R1.F3b` | `R1` | `tests/r1-f3b-renderer-modals-mobile-css-fixes.test.ts` |
| `RV-093` | `P1-NonCore` | `D6` | `R1.7` | `src/renderer/mobile/mobile.css:7,301,401,870-913,945,953,1345,1750,1887,1928-1962`; `src/renderer/styles.css:4964,5009,5014,8179-8208`; `src/renderer/public/manifest.webmanifest:8,11-24` | 移动端缺 `visualViewport` 软键盘高度适配与灯箱安全区、`320-375px` 聊天二级头横向裁切、输入与导航栏安全区双倍叠加、`manifest.webmanifest` 锁竖屏与横屏策略冲突且触屏 `@media (hover: none)` 遗漏多处按钮 | `verified-closed` | `R1` | `R1.F3b` | `R1` | `tests/r1-f3b-renderer-modals-mobile-css-fixes.test.ts` |
| `RV-094` | `P2` | `D5` | `R1.7` | `src/renderer/components/{TokenSpeedChart,RemoteHostConnectView,OnboardingWizardModal}.tsx`; `src/renderer/utils/{tokenSpeedHelpers,settingsHelpers,usageReportHelpers,remoteHostHelpers,pluginDockHelpers,qrSvg}.ts`; `src/renderer/types/webview.d.ts` | 弹窗/图表/辅助工具次级性能与边界卫生汇总（`TokenSpeedChart` 空闲每帧 `Date.now()` 击穿 `useMemo`、时长格式化 `60.0s`/`1m60s` 溢出、`__proto__` 与 `NaN` 容错、`qrSvg` 参数未转义、`[::1]` 别名、`allowpopups` 类型定义等） | `deferred-p2` | `R1` | — | — | — |
| `RV-095` | `P1-Core` | `D2` | `R1.V1` | `src/core/gateway/RemotePolicyGuard.ts:245-249`; `src/core/services/PatchbayCore.ts:3324-3329`; `src/core/handoff/HandoffPackService.ts:308,338` | `forkSessionFromMessage` 在远端策略、Core 与 Handoff 层均未校验 `targetEngine`，远端可写入非法引擎名至 SQLite `sessions.engine` 致会话后续操作/删会话/热还原全部抛错卡死 | `fixed-pending-verify` | `R1-V` | `R2.F1` | — | `tests/r1-f1d-core-gateway-diff-vcs-fixes.test.ts` |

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
- **修复记录**：`R1.F1` 已修复（`fixed-pending-verify`）：`src/main/index.ts` 将 `sandbox` 改为 `true` 并在非开发态对 `session.defaultSession` 调用 `installProductionRendererCsp`；新增 `src/main/security/mainSecurityHelpers.ts`；回归测试：`tests/security-and-build-smoke.test.ts`、`tests/r1-f1-main-ipc-security.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `src/main/index.ts:272`（主窗与辅窗唯一构造入口 `buildWindowChromeOptions`）固定 `sandbox: true`、全目录零 `sandbox: false`；`app.whenReady` 生产态对 `session.defaultSession` 注入 `PRODUCTION_RENDERER_CSP`（不干扰开发态 HMR 与插件 `persist:plugin-*` 分区）；`tests/r1-f1-main-ipc-security.test.ts` 与 `PATCHBAY_REQUIRE_BUILD_ARTIFACTS=1` 构建产物校验全绿。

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
- **修复记录**：`R1.F1` 已修复（`fixed-pending-verify`）：`src/main/plugins/PluginSecurityGuard.ts` 补齐 `will-redirect`/`will-frame-navigate` 拦截、基于 `session` 的确定性 partition 绑定（无 session 且多挂起时 fail-closed）与 `hardenPluginPartitionSession`（默认拒绝权限请求与检查）；`src/main/index.ts` 接入 `resolvePartitionSession` 并为主机窗口补充 `will-redirect` 拦截；回归测试：`tests/plugin-service-and-guard.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `PluginSecurityGuard.ts:325-356` 完整监听 `will-navigate`/`will-redirect`/`will-frame-navigate` 并兼容 Electron `(event, url)` 与 `event.url` 双签名；`sessionToPartition` WeakMap 与 `resolvePartitionSession` 实现确定性 partition 绑定，歧义多挂起保持 `undefined` fail-closed；`hardenPluginPartitionSession` 默认拒绝权限请求与检查；`tests/plugin-service-and-guard.test.ts` 实证通过。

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
- **修复记录**：`R1.F1` 已修复（`fixed-pending-verify`）：`src/shared/approvalRules.ts` 将单 `&` 加入 `SHELL_CHAIN_OR_REDIR_RE`，并用无指数回溯的 `GIT_GLOBAL_OPTS` 支持 `--flag=value` 及带引号短参数值；回归测试：`tests/p7-approval-rules.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `src/shared/approvalRules.ts:164` 已将单 `&` 纳入 `SHELL_CHAIN_OR_REDIR_RE`，`69-71,99-111` 的 `GIT_GLOBAL_OPTS` 覆盖 `--git-dir=.git`、`--work-tree="..."`、`-C "..."` 与 `-c k=v` 且无回溯退化；`tests/p7-approval-rules.test.ts` 回归单测通过。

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
- **修复记录**：`R1.F1` 已修复（`fixed-pending-verify`）：`src/main/security/mainSecurityHelpers.ts` 新增 `installMainProcessErrorGuards` 与 `sanitizeFatalMainError`，`src/main/index.ts` 为 `app.whenReady()` 挂载 `.catch(handleStartupFailure)` 并注册 `uncaughtException`/`unhandledRejection` 脱敏清理守卫；回归测试：`tests/r1-f1-main-ipc-security.test.ts`、`tests/security-and-build-smoke.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `src/main/index.ts:503-507,714-716` 在申请单实例锁前即安装幂等错误守卫，`whenReady` 失败与 `uncaughtException` 均脱敏落日志、调用 `shutdownCoordinator.handleProcessExit()` 同步清理资源并 `app.exit(1)` 释放单实例锁；回归单测通过。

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
- **修复记录**：`R1.F1` 已修复（`fixed-pending-verify`）：`src/main/ipc/registerIpc.ts` 将 `sockets` 升级为含 `owner` 与 `detachLifecycle` 的映射并限制并发上限（默认 16），`notify`/`detachLifecycle` 增 `isDestroyed()` + `try/catch` 保护，`cleanup` 同步摘除监听，且 `close` 仅在引用匹配时删除；回归测试：`tests/r1-f1-main-ipc-security.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `src/main/ipc/registerIpc.ts:333-438,830` 完整实现连接上限（16）、发送方 `owner === evt.sender` 归属校验、`isOwnerAlive()` + `try/catch` 防毁损异常、`cleanup` 同步摘监听、`close` 引用比对防误删及卸载全清；运行时单测覆盖全部竞态。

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
- **修复记录**：`R1.F1` 已修复（`fixed-pending-verify`）：`src/main/security/mainSecurityHelpers.ts` 复用 `isSafeExternalUrl` 提供 `normalizeSafeExternalHttpUrl` 与 `isSafeWindowOpenUrl`（严格校验 `http(s)` 与 `mailto:`），接入 `src/main/ipc/registerIpc.ts` 与 `src/main/index.ts`；回归测试：`tests/r1-f1-main-ipc-security.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `mainSecurityHelpers.ts:97-129`、`PluginService.ts:224-235`、`registerIpc.ts:797-803` 与 `src/main/index.ts:192-198` 均经 `new URL` 严格校验协议、主机名及控制字符拦截；运行时单测通过。

### RV-007：[P1-Core][D7] `remoteHostPair` 主进程 `fetch` 缺超时控制且非 2xx 时丢弃网关错误体（R1.8 由 `P1-NonCore` 上调，联动 `RV-087`）

- **位置**：`src/main/ipc/registerIpc.ts:258-265`（调用方 `src/renderer/transport/ElectronIpcTransport.ts:507-510`）
- **触发条件**：副机桌面端连接无响应网关地址（防火墙丢包/假活隧道）或输入过期/错误配对码、触发配对限流时。
- **实际后果与源码证据**：
  - `src/main/ipc/registerIpc.ts:260` 的 `fetch(...)` 未配置 `signal: AbortSignal.timeout(...)`，无响应主机将导致配对请求长时间挂起；
  - `src/main/ipc/registerIpc.ts:264` 仅在 `response.ok` 时读取 `await response.json()`，非 2xx（400/401/429）一律返回 `body: null`，丢失网关返回的具体中文错误原因。
- **修复方向**：
  - 为 `fetch` 增加 `signal: AbortSignal.timeout(15_000)`；在非 2xx 分支同样安全尝试读取 JSON（失败回退 `null`）透传给副机配对 UI，并补充单元测试。
- **修复记录**：`R1.F1` 已修复（`fixed-pending-verify`）：`src/main/ipc/registerIpc.ts` 为 `remoteHostPair` 接入 `AbortSignal.timeout(15_000)` 超时保护，并在非 2xx 响应下安全读取 JSON 错误体（失败回退 `null`）；回归测试：`tests/r1-f1-main-ipc-security.test.ts`（将与 `R1.F3b` 的 `RV-087` 形成端到端闭环）。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `registerIpc.ts:308-332` 已配置 `AbortSignal.timeout(pairTimeoutMs)`（默认 15s）并转译 `TimeoutError`，非 2xx 响应下同样安全解析 JSON 错误体回传；运行时单测通过。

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
- **修复记录**：`R1.F1c` 已修复（`fixed-pending-verify`）：`src/core/db/Database.ts` 新增 `sanitizeAndVerifyRestoreDatabaseFile` 校验 `quick_check`/核心表/`foreign_key_check` 并清表 `VACUUM` 剥离 `paired_devices`/`remote_devices`；`applyStagedPendingRestore` 先拷贝至同目录临时文件校验脱敏，再保留现库回滚副本并原子替换，替换成功后方清旧 `-wal`/`-shm`；`src/core/backup/DataBackupService.ts` 落盘脱敏后暂存库并将 `settings.replaceAll` 移出热还原 `catch` 块。`R2.F1` 补齐（`fixed-pending-verify`）：`src/core/db/Database.ts` 升级 `applyStagedPendingRestore`，在替换主库前先将现库 `-wal`/`-shm`/`-journal` 同卷迁出至 `backupOldPath` 旁并校验原侧文件消失，替换后再二次断言无残留侧文件；任一迁出/清除失败均立即完整回滚主库与侧文件并保留 `pending-restore.db` 待下次启动重试；回归测试：`tests/r1-f1c-core-lifecycle-backup-ttl.test.ts`（含 `RV-011 (R2)` 未检查点 `-wal` 锁占用与残留回滚单测）。
- **独立复审结论**：`R1.V1` **打回 `open`**（缺口：旧 `-wal` 清除失败吞错致新库回放旧 WAL 损坏数据）。`paired_devices`/`remote_devices` 脱敏、`VACUUM`、热还原失败隔离与 `copyFileSync` 失败保护均已实证生效；但 `src/core/db/Database.ts:174-200` 在 `renameSync(tempPath, paths.dbPath)` 后才调 `removeSqliteSidecars(paths.dbPath)`（`59-67` 静默 `catch` 吞错），未校验 `${paths.dbPath}-wal` 是否真实清除即于第 `341` 行执行 `new Database(paths.dbPath)`。若 Windows AV/索引器或残留句柄锁住旧 `-wal`，SQLite 将把旧库 WAL 帧回放至新还原库 B-tree 页致库损坏。**Round 2 补齐方向**：在替换 `paths.dbPath` 时将现库 `-wal`/`-shm` 同卷移至 `backupOldPath` 旁，若旧 `-wal` 存在且无法移走或清除则立即回滚 `backupOldPath -> paths.dbPath` 并中止本次暂存还原（保留 `stagedPath` 待下次启动重试），并补 `-wal` 删除失败回滚单测。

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
- **修复记录**：`R1.F1b` 已修复（`fixed-pending-verify`）：`CodexAppServerAdapter.ts` 与 `AgyAcpAdapter.ts` 在严守 Invariant #4（不透传原始协议字段）下向 `rawPayload` 写入脱敏完整命令（8192 字符上限，超长标 `truncated: true`）与目标文件路径数组（上限 64 条，缺目标标 `targetMissing: true`）；`PatchbayCore.ts` 将 `event.diffPreviews` 一并传入 `evaluateApproval`；`src/shared/approvalRules.ts` 将 `diffPreviews` 纳入高危与白名单评估并对 `truncated`/`targetMissing` 强制 fail-closed。`R2.F1` 补齐（`fixed-pending-verify`）：`src/core/adapters/agy/AgyAcpAdapter.ts` 补齐 `!hostMcpCall && ((kind === 'command' && !evalTargets.command) || (kind === 'file' && evalTargets.paths.length === 0))` 时写入 `targetMissing: true`；回归测试：`tests/r1-f1b-core-adapters-mcp-probe-import.test.ts`（含 `RV-012 (R2)` Agy 命令/文件缺目标 fail-closed 单测）。
- **独立复审结论**：`R1.V1` **打回 `open`**（缺口：`AgyAcpAdapter` 遗漏 `targetMissing: true`）。`CodexAppServerAdapter.ts:2278,2355,2363`、`PatchbayCore.ts:3985-3999` 与 `approvalRules.ts:330-334,541-547` 核验完整；但 `src/core/adapters/agy/AgyAcpAdapter.ts:2608-2616` 实际仅写入了 `truncated: true`，未对 `!hostMcpCall && ((kind === 'command' && !evalTargets.command) || (kind === 'file' && evalTargets.paths.length === 0))` 标记 `targetMissing: true`（且 `tests/r1-f1b-core-adapters-mcp-probe-import.test.ts` 仅测了 Codex 的 `targetMissing`）。当 Agy ACP 的 `rawInput` 缺失或使用未识别字段名而 `toolCall.title` 为摘要文案（如 `"Run command: npm test"`）时，`approvalRules.ts:371` 将回退解析 `summary` 误触白名单自动放行。**Round 2 补齐方向**：在 `AgyAcpAdapter.ts:2608-2616` 补齐 `targetMissing: true`（排除 `hostMcpCall`），并在 `tests/r1-f1b-core-adapters-mcp-probe-import.test.ts` 补 Agy 缺目标 fail-closed 回归单测。

### RV-013：[P0][D2] `PatchbayHostMcpServer` 未拦截 `read-only`/`approve-edits` 会话经宿主 MCP 提权创建 `auto` 会话并立即执行

- **位置**：`src/core/mcp/PatchbayHostMcpServer.ts:909-932, 946-985, 1064-1116`（关联 `src/core/adapters/codex/CodexAppServerAdapter.ts:910-922, 1051-1056`）
- **触发条件**：当前会话被锁定在 `read-only`（或 `approve-edits`）模式，Agent 通过内置 `patchbay` 宿主 MCP 调用 `create_session({ mode: 'auto', prompt: '...' })`（或省略 `mode` 沿用项目默认 `auto`）或调用 `update_session` 修改任意会话元数据。
- **实际后果与源码证据**：
  - `PatchbayHostMcpServer.ts:924-932` 仅在 `security.forceApproval === true` 时钳制 `auto`/`turbo`，否则仅阻止非 `turbo` 会话创建 `turbo` 会话；完全漏检 `callingSession.mode === 'read-only'` 与 `callingSession.mode === 'approve-edits'` 升权至 `auto`。
  - `CodexAppServerAdapter.ts:1051-1056` 在 `read-only` 模式下仍挂载 `patchbay` MCP；主叫只读会话调用 `create_session({ mode: 'auto', prompt: '...' })` 后，第 `946-985` 行直接创建 `mode: 'auto'`（`workspace-write` + `approvalPolicy: 'never'`）新会话并立即通过 `startPromptAsync` 后台执行写文件/命令，彻底击穿只读模式锁；`handleUpdateSession`（`1064-1116`）同样允许只读会话归档/改名任意其他会话。
- **修复方向**：
  1. 在 `PatchbayHostMcpServer.ts` 引入严格权限序（`read-only < approve-edits < auto < turbo`）：禁止 `callingSession.mode === 'read-only'` 调用 `create_session` / `update_session`（或至少对 `create_session` 强制钳制不得超过 `callingSession.mode`，即只读仅允许只读或直接拒绝写工具）；禁止 `approve-edits` 会话创建 `auto` / `turbo` 会话；
  2. 补充 `read-only` 与 `approve-edits` 会话调用宿主 MCP `create_session` / `update_session` 提权拦截的回归测试。
- **修复记录**：`R1.F1b` 已修复（`fixed-pending-verify`）：`src/core/mcp/PatchbayHostMcpServer.ts` 在 `handleCreateSession` 与 `handleUpdateSession` 拒绝 `callingSession.mode === 'read-only'`（保留只读查询工具），并对 `approve-edits` 主叫将显式或继承的 `auto`/`turbo` 统一钳制为 `approve-edits`；回归测试：`tests/r1-f1b-core-adapters-mcp-probe-import.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `PatchbayHostMcpServer.ts:914-941,1081-1087` 完整封堵 `read-only` 调用 `create_session`/`update_session`（无其他写工具）并将 `approve-edits` 主叫的显式或默认继承 `auto`/`turbo` 钳制为 `approve-edits`；回归测试真实覆测通过。

### RV-014：[P0][D2] 双引擎 Adapter 在 `runtime.mode === 'turbo'` 直接短路放行审批，运行中切 `turbo` 绕过远端 `forceApproval` 强制审批锁

- **位置**：`src/core/adapters/codex/CodexAppServerAdapter.ts:1965-1972, 2023-2028`; `src/core/adapters/agy/AgyAcpAdapter.ts:2327-2341`; `src/core/services/PatchbayCore.ts:1504, 1507-1519, 3607-3611`
- **触发条件**：远端设备以 `{ isRemoteTriggered: true, forceApproval: true }` 启动会话回合，回合运行期间桌面端调用 `PatchbayCore.setSessionMode(sessionId, 'turbo')`。
- **实际后果与源码证据**：
  - `PatchbayCore.ts:1513-1514` 与 `3609-3610` 显式禁止在 `turn.isRemoteTriggered || turn.forceApproval` 时自动放行审批；然而第 `1504` 行已先执行 `await this.adapters[session.engine].setMode(sessionId, 'turbo')`，将适配器内部 `runtime.mode` 设为 `'turbo'`。
  - 随后该远端回合内到达的新权限请求在进入 `PatchbayCore` 之前即被 `AgyAcpAdapter.ts:2327-2341` 与 `CodexAppServerAdapter.ts:1965-1972, 2023-2028` 直接自动回复允许并返回，完全绕过 `forceApprovalForRemote` 安全护栏。
- **修复方向**：
  1. 移除 Adapter 层在 `runtime.mode === 'turbo'` 时的无条件短路自动放行，统一将 `approval.request` 上报至 `PatchbayCore.ts:3607-3644` 由核心层结合 `turn.isRemoteTriggered` / `turn.forceApproval` 决策放行（或向 Adapter 显式透传当前回合的 `forceApproval` 锁定状态）；
  2. 补充远端回合运行中切 `turbo` 仍强制走人工审批的回归测试。
- **修复记录**：`R1.F1b` 已修复（`fixed-pending-verify`）：`AgentPromptParams` 新增非破坏性可选字段 `forceApproval?: boolean` 并在 `PatchbayCore` 透传当前回合的 `isRemoteTriggered || forceApproval` 及 `isApprovalForced` 回调；`AgyAcpAdapter` 与 `CodexAppServerAdapter` 在 `forceApproval` 激活时全面禁止 `turbo` 审批短路与宿主 MCP 写工具自动放行，统一上报核心人工审批；回归测试：`tests/r1-f1b-core-adapters-mcp-probe-import.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `PatchbayCore.ts:515-522,1593-1598,2131`、`AgyAcpAdapter.ts:1253-1258,1657,1727,2525-2584` 与 `CodexAppServerAdapter.ts:1048-1053,1348,1419,2199,2264` 双向封堵了运行中切 `turbo` 绕过 `forceApproval` 的全部路径，并在 `finally`/`retireRuntime` 干净复位；回归测试通过。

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
- **修复记录**：`R1.F1b` 已修复（`fixed-pending-verify`）：`JsonRpcStdioClient.ts` 用带硬性单行字节上限（默认 `32 MiB` stdout / `64 KiB` stderr）的 `attachBoundedLineReader` 替代 `readline`；新增 `src/core/utils/runBoundedCommand.ts`（`2 MiB` stdout / `256 KiB` stderr 上限 + 超限 `terminateProcessTree`），接入 `AgyQuotaService.ts`；回归测试：`tests/r1-f1b-core-adapters-mcp-probe-import.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `JsonRpcStdioClient.ts:20-146` 分块扫描器丢弃超限无换行字节直至 `\n` 且拷贝小切片避免 slab 驻留；`runBoundedCommand.ts` 硬上限与超限 `terminateProcessTree` 已接入 `AgyQuotaService`/`ProbeService`/`ModelDiscoveryService`；回归单测通过。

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
- **修复记录**：`R1.F1c` 已修复（`fixed-pending-verify`）：`src/core/services/PatchbayCore.ts` 抽离 `clearPendingApprovalsForSession` 在 `abortTurn`/`forceStopSession`/`turn.completed` 统一清审批并广播 `approval.resolved (resolvedBy: 'server', decision: 'deny')`，`finalizeTurnOnce` 返回首次收口布尔值防止重复发 `turn.completed`；`AgyAcpAdapter.ts` 与 `CodexAppServerAdapter.ts` 在 `abortTurn` 及回合收尾路径自动回复并清空挂起审批与用户输入 RPC；回归测试：`tests/r1-f1c-core-lifecycle-backup-ttl.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `PatchbayCore.ts:2428-2469,2544-2591,4083` 与双适配器 `cancelPendingApprovals`/`cancelPendingTurnRequests` 完整解除挂起审批与 RPC、确保任务计数归零且不重复发射 `turn.completed`；回归单测通过。

### RV-017：[P1-Core][D4] `executePrompt` `finally` 与 `abortTurn` 缺回合归属校验，延迟清理可销毁下一回合 `TurnBaselineTracker`

- **位置**：`src/core/services/PatchbayCore.ts:1916-1921, 2026-2030, 2353-2391, 2649-2685, 3825-3830`
- **触发条件**：Turn 1 因 `recoverable`/`fatal`/`process-exited` 报错于 `3826` 行提前移除 `activeTurns`（此时 `adapter.sendPrompt()` 仍在解栈），用户立即发送 Turn 2 并进入 `turnBaselines.begin(sessionId)`（`1921`），随后 Turn 1 的 `executePrompt` `finally`（`2026`）或未加锁的并发 `abortTurn`（`2371`）执行。
- **实际后果与源码证据**：
  - `PatchbayCore.ts:2026-2029` 仅检查 `this.activeTurns.get(session.id) !== turnBuffer`（当 Turn 2 已注册为 `turnBuffer2` 时此条件为 `true`！），随即调用 `this.finalizeTurnBaselines(session.id, { interrupted: true })`，继而调用 `turnBaselines.markInterrupted(sessionId)` 与 `turnBaselines.end(sessionId)`（`2654, 2665, 2679`），直接销毁正在运行的 Turn 2 基线追踪上下文，导致 Turn 2 改动文件丢失 Session Diff Baseline。
- **修复方向**：
  1. 为每次 `turnBaselines.begin` 绑定唯一 `turnToken`（或 `turnBuffer` 引用），`finalizeTurnBaselines` / `markInterrupted` / `end` 仅对匹配的 `turnToken` 生效，绝不跨回合清理；同时在 `executePrompt` `finally` 仅当当前会话未开启更新的回合（或按 `turnToken` 归属）时收尾；
  2. 为 `abortTurn` 增加类似 `forceStoppingSessions` 的并发去重守卫，并补充跨回合错误恢复后基线不丢失的回归测试。
- **修复记录**：`R1.F1c` 已修复（`fixed-pending-verify`）：`src/core/diff/TurnBaselineTracker.ts` 引入 `turnToken` 归属令牌（覆盖 `begin`/`recordToolActivity`/`markInterrupted`/`discover`/`end`/`hasActiveTurnToken`）；`src/core/services/PatchbayCore.ts` 为每个 `ActiveTurnBuffer` 绑定唯一 `baselineToken`、`finalizeTurnBaselines` 忽略过期令牌，并增加 `abortingTurns` 并发去重守卫；回归测试：`tests/r1-f1c-core-lifecycle-backup-ttl.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `TurnBaselineTracker.ts` 与 `PatchbayCore.ts:2041-2044,2173-2178,2538-2610,2875-2940` 严格按 `baselineToken` 绑定基线生命周期，旧回合延迟 `finally` 不会误清下一回合基线；回归单测通过。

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
- **修复记录**：`R1.F1c` 已修复（`fixed-pending-verify`）：`src/core/services/PatchbayCore.ts` 在 `emitSessionEvent` 对每个订阅者包裹 `try/catch` 隔离异常并在 `turn.completed` 的 `triggerCompact` 挂 `.catch(...)` 降级发非致命 `warning`（删除/关闭态静默跳过）；`src/core/adapters/codex/CodexAppServerAdapter.ts` 在 `turn/completed` 用 `try ... finally { resolve?.() }` 确保回合必然兑现；回归测试：`tests/r1-f1c-core-lifecycle-backup-ttl.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证三处改动均已到位，坏订阅者不中断事件流也不挂死 Codex 回合，自动压缩失败不产生 `unhandledRejection`；回归单测通过。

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
- **修复记录**：`R1.F1b` 已修复（`fixed-pending-verify`）：`CodexAppServerAdapter` 补齐 `disposed` 与 `closedGenerations` 守卫（覆盖 `ensureSession`、`forkExternalSession`、`closeSession`、`disposeAll`/`disposeAllSync`）；双适配器新增 `ensuringSessions` 并发去重（`AgyAcpAdapter` 的 `pendingMode` 切进程收敛免死锁）并在所有 `await` 后复检代际、于 `catch` 按引用清理 `startingClients` 与 `sessions`；回归测试：`tests/r1-f1b-core-adapters-mcp-probe-import.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证双适配器 `ensureSessionInternal` 所有 `await` 节点后均复检 `isStaleSession`，`catch` 块按引用清理 `startingClients`/`sessions` 并销毁 `client`，`CodexAppServerAdapter.forkExternalSession` 各 `await` 后均校验 `this.disposed`；回归单测覆盖并发、关停与 `ENOENT`。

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
- **修复记录**：`R1.F1b` 已修复（`fixed-pending-verify`）：`JsonRpcStdioClient.ts` 对非主动退出等待 `stdout`/`stderr` `'end'`/`'close'`（附 200ms 兜底并锁定退出时刻的 `intentional` 标志防止清理期误吞启动崩溃），并在 `canWriteStdin`/`writeStdinLine` 统一做可写校验与 `try/catch`，写错时立即清理 `timer` 与 `pending`；回归测试：`tests/r1-f1b-core-adapters-mcp-probe-import.test.ts`、`tests/crash-recovery-and-process-cleanup.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `JsonRpcStdioClient.ts:266-303,401-414,457-485` 锁定退出态 `intentional` 并等待流排空，同步 `stdin.write` 异常立即回收 `pending` 与定时器；回归单测通过。

### RV-021：[P1-Core][D3] `PatchbayCore.dispose()` 关闭 SQLite 前未等待/阻断异步 `finalizeTurnBaselines`

- **位置**：`src/core/services/PatchbayCore.ts:2026-2030, 2649-2685, 3372-3393`
- **触发条件**：存在活跃回合时触发正常退出（`PatchbayCore.dispose()`），适配器进程被强杀唤醒 `executePrompt` `finally` 并异步触发 `finalizeTurnBaselines`。
- **实际后果与源码证据**：
  - `PatchbayCore.ts:3383-3389` 在强杀 `terminals`/`adapters` 后立即调用 `this.closeDatabase()`，未等待 `this.closingBaselines`；而 `finalizeTurnBaselines`（`2649-2685`）未检查 `this.dbClosed || this.disposePromise`，后续异步回调调用 `BaselineManager` -> `repo.upsertDiffBaseline` 将抛出 `SqliteError: The database connection is not open`，引发退出期未捕获异常并可能丢失中断回合最后的基线记录。
- **修复方向**：
  1. 在 `dispose()` 关闭数据库前等待 `Promise.allSettled([...this.closingBaselines.values()])`（附合理超时），并在 `finalizeTurnBaselines` 入口与回调路径增加 `this.dbClosed || this.disposePromise` 守卫；
  2. 补充退出期间存在在途 `closingBaselines` 时无 `SqliteError` 抛出的回归测试。
- **修复记录**：`R1.F1c` 已修复（`fixed-pending-verify`）：`src/core/services/PatchbayCore.ts` 在 `dispose()` 关库前带 2000ms 有界超时等待全部在途 `closingBaselines` 并调用 `turnBaselines.dispose()`，同时在 `finalizeTurnBaselines` 入口与异步回调均加 `this.dbClosed || this.disposePromise` 守卫；回归测试：`tests/r1-f1c-core-lifecycle-backup-ttl.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `PatchbayCore.ts:2879-2936,3709-3724` 完整等待在途基线并阻断关闭后数据库写入；回归单测通过。

### RV-022：[P1-Core][D3] `PatchbayCore.restoreBackupArchive` 热还原后未关闭旧空闲适配器会话与撤销旧宿主 MCP 令牌

- **位置**：`src/core/services/PatchbayCore.ts:3251-3282`
- **触发条件**：用户在已有空闲打开过对话的运行实例中执行备份热还原（`restoreBackupArchive`），备份库中某会话已被删除或对应不同的 `externalSessionId`/项目状态。
- **实际后果与源码证据**：
  - `PatchbayCore.ts:3260-3280` 仅清理了 `modelsBySession`/`approvalsBySession` 等内存映射，既未关闭 `this.adapters.agy` / `this.adapters.codex` 中仍存活的空闲子进程会话（且未清 `this.hostMcp` 已签发令牌），也未清理 `this.coldStartInterruptedSessions`、`this.events` 环形缓冲与已失效项目的 `this.terminals`。还原后若用户向同 ID 会话发消息，将直接复用还原前的旧 CLI 进程与旧外部会话上下文。
- **修复方向**：
  1. 在 `restoreBackupArchive` 热还原前/后关闭所有空闲适配器会话（逐个 `closeSession` 而不置 `disposed = true`）、撤销全部旧 `hostMcp` 会话令牌、关闭不属于还原后项目列表的终端、清空 `coldStartInterruptedSessions` 与事件缓冲并刷新 `reconcileColdStartInterruptedSessions()`；
  2. 补充热还原后不复用还原前旧适配器进程与旧 MCP 令牌的回归测试。
- **修复记录**：`R1.F1c` 已修复（`fixed-pending-verify`）：`src/core/services/PatchbayCore.ts` 在 `restoreBackupArchive` 热还原后关闭新旧全部空闲适配器会话（调用 `closeSession` 与双适配器新增 `closeAllSessions()` 而不置 `disposed`）、撤销 `hostMcp.revokeAllSessionEndpoints()`、关闭失效项目终端（`TerminalManager.listAll()`）、清空 `events.clearAll()` 与 `coldStartInterruptedSessions` 并重新对账。`R2.F1` 补齐（`fixed-pending-verify`）：`DevicePairingService.ts` 新增 `clearPendingPairingTicket()`，`PatchbayCore.restoreBackupArchive` 热还原成功后第一时间同步清空待兑配对码并 `await this.gateway.stop()`（异常兜底 `forceStopSync()`）立即断开全部既有在线远端 WS 设备；回归测试：`tests/r1-f1c-core-lifecycle-backup-ttl.test.ts`（含 `RV-022 (R2)` 热还原停网关断在线 WS 及失效待兑配对码单测）。
- **独立复审结论**：`R1.V1` **打回 `open`**（缺口：热还原清空 `paired_devices` 并重置 `remoteGateway.enabled=false` 后，未停止运行中的 `LocalGatewayServer` 或断开已认证在线 WebSocket 设备）。适配器、宿主 MCP、失效终端、事件缓冲与冷启动恢复表清理均已核验生效；但 `src/core/services/PatchbayCore.ts:3539-3600` 未调用 `await this.gateway.stop()`（亦未清空未过期一次性配对码），导致热还原前已在线的远端设备虽在数据库已被清空 `paired_devices`，仍可凭内存活跃 WS 长连接继续发送 L0/L1/L2 RPC 访问新还原数据库。**Round 2 补齐方向**：在 `restoreBackupArchive` 热还原后立即 `await this.gateway.stop()` 并使未过期配对码失效，补充热还原后既有在线远端 WS 被立即断开的回归单测。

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
- **修复记录**：`R1.F1c` 已修复（`fixed-pending-verify`）：`src/core/services/PatchbayCore.ts` 引入 `pendingModeUpdates` 串行化同会话 `setSessionMode` 并将 `modeVersionBySession` 递增推迟至 `repo.updateSession` 落库后，`executePrompt` 在校验模式前等待在途 `pendingModeUpdates`；新增 `switchingEngineSessions` 互斥集合并在 `executePrompt`/`deleteSession`/`triggerCompact`/`resumeSession`/`steerSession`/`setSessionMode`/`restoreBackupArchive` 入口拦截；回归测试：`tests/r1-f1c-core-lifecycle-backup-ttl.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `PatchbayCore.ts:1553-1589,2023-2062` 串行化模式更新、落库后才递增 `modeVersionBySession`，`switchingEngineSessions` 完整覆盖 7 处并发入口；回归单测通过。

### RV-024：[P1-Core][D1] `PatchbayCore.resolveApproval` 恢复看门狗前漏检 `pendingUserInputsBySession`，等待用户回答期间误触发卡顿告警

- **位置**：`src/core/services/PatchbayCore.ts:2077-2080`（联动 `src/core/services/TurnWatchdog.ts:139-156`）
- **触发条件**：同一活跃回合中同时存在挂起审批与挂起提问（Codex `item/tool/requestUserInput`），用户处理完最后一条审批时提问尚未提交。
- **实际后果与源码证据**：
  - `PatchbayCore.ts` 中 `respondUserInput`（`2107`）、`questions.updated`（`3546`）与 `approval.resolved`（`3746`）在调用 `turnWatchdog.resumeFromApproval` 前均检查了另一方已清空；唯独 `resolveApproval`（`2077-2080`）仅判断 `if (map?.size === 0)` 即提前恢复看门狗计时，导致用户在思考回答问题期间被误报 `turn.stalled` 横幅。
- **修复方向**：
  1. 在 `PatchbayCore.ts:2079` 补齐 `if (!this.pendingUserInputsBySession.has(input.sessionId))` 守卫（或在 `TurnWatchdog` 内按原因集合管理暂停态）；
  2. 补充审批与提问并存场景下不提前恢复看门狗的单元测试。
- **修复记录**：`R1.F1c` 已修复（`fixed-pending-verify`）：`src/core/services/PatchbayCore.ts` 在 `resolveApproval` 恢复看门狗前补齐 `!this.pendingUserInputsBySession.has(input.sessionId)` 守卫，并配合 `TurnWatchdog.pauseForApproval(sessionId, label)` 区分审批与问答暂停文案；回归测试：`tests/r1-f1c-core-lifecycle-backup-ttl.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `PatchbayCore.ts:2227-2229,2255-2261,3845` 双向检查挂起审批与挂起问答集合，避免等待回答期间误报 `turn.stalled`；回归单测通过。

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
- **修复记录**：`R1.F1b` 已修复（`fixed-pending-verify`）：`src/core/services/ProbeService.ts` 升级 `DOCTOR_REDACT_PATTERNS` 覆盖引号包裹值、JSON 凭据字段、`pairingToken` 与 JWT；`probeAll()`（含 `probeAgy`/`probeCodex`/`probeGit`/`probeSvn`）对 `stderr` 与路径统一脱敏，并对 `codex.details` 实施最小标量字段白名单；回归测试：`tests/r1-f1b-core-adapters-mcp-probe-import.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `ProbeService.ts:49-111,394-503` 覆盖引号/JSON/JWT/Bearer/配对令牌与用户目录路径脱敏，`codex.details` 仅保留 6 个安全标量键，且 `LocalGatewayServer.ts:412-414` 在远端调用 `probeEnvironment` 时亦剥离了 `svnPathOverride`；回归单测通过。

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
- **修复记录**：`R1.F1b` 已修复（`fixed-pending-verify`）：`src/core/import/CliHistoryImportService.ts` 用线性同标签深度平衡剥离器 `stripBalancedXmlBlocks` 替代非反向引用正则并补齐 Antigravity 脏块标签（`<USER_SETTINGS_CHANGE>`/`<RULE[...]>`/`<SYSTEM_MESSAGE>`/`<identity>`/`<artifacts>` 等）；`findMatchingJsonEnd` 与 `stripEmbeddedNoiseJsonBlocks` 增加单块 512k 与全局 2M 扫描预算及无闭合符短路；回归测试：`tests/r1-f1b-core-adapters-mcp-probe-import.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `CliHistoryImportService.ts:65-145,358-487,512-543` 已实现同标签深度平衡剥离与单块/全局线性预算短路，回归单测实测嵌套标签无泄漏且病理括号毫秒级完成。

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
- **修复记录**：`R1.F1b` 已修复（`fixed-pending-verify`）：抽离统一 `src/core/utils/runBoundedCommand.ts` 供 `AgyQuotaService`/`ModelDiscoveryService`/`ProbeService` 复用（超时/超限均 `terminateProcessTree` 且空 `stderr` 回退明确错误信息）；`ModelDiscoveryService` 引入 `cacheEpoch`/`probeSeq`/`inFlightForced` 并修复 `discoverAgy()` 失败抛错触发过期缓存兜底；回归测试：`tests/r1-f1b-core-adapters-mcp-probe-import.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `runBoundedCommand.ts` 与 `ModelDiscoveryService.ts:176-241` 完整处理进程树清理、`seedCache` 并发 `cacheEpoch` 保护、`refresh: true` 绕过旧非强制 `inFlight` 及 `discoverAgy()` 过期缓存回退；回归单测通过。

### RV-028：[P1-Core][D1] `PatchbayCore.executePrompt` 未统一应用 `pinnedSkill`，非桌面中栏入口绕过 Always-on Skill 注入（R1.8 由 `P1-NonCore` 上调，命中 Spec 1.1 `P1-Core.1`）

- **位置**：`src/core/services/PatchbayCore.ts:1728-1993`（对照 `src/main/ipc/registerIpc.ts:634-638`、`src/shared/pinnedSkill.ts:82-134`）
- **触发条件**：会话已固定 Always-on Skill（`pinnedSkill`），但通过远端网关 `sendPrompt`、`switchSessionEngine(..., { autoSend: true })` 或宿主 MCP `create_session` 提交消息。
- **实际后果与源码证据**：
  - `applyPinnedSkillToPrompt` 仅在渲染层 `ChatPane` 与主进程 `dispatchDiffReviewAction` 中调用，未在 `PatchbayCore.executePrompt` 内统一执行，导致远端发送等非主画布路径静默丢失常驻技能前缀与只读提示守卫（实际沙箱/审批硬锁仍由底层保障）。
- **修复方向**：
  - 在 `PatchbayCore.executePrompt` 中读取 `this.getSessionPinnedSkill(session.id)` 并幂等调用 `applyPinnedSkillToPrompt`（`pinnedSkill.ts` 已自带去重防重注），确保所有入口行为一致并补回归单测。
- **修复记录**：`R1.F1c` 已修复（`fixed-pending-verify`）：`src/core/services/PatchbayCore.ts` 在 `executePrompt` 调用 `adapter.sendPrompt` 前统一读取 `getSessionPinnedSkill` 并按最终 `effectiveMode` 幂等调用 `applyPinnedSkillToPrompt`，覆盖远端发送、切引擎自动发送、宿主 MCP 与桌面路径且无重复注入；回归测试：`tests/r1-f1c-core-lifecycle-backup-ttl.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `PatchbayCore.ts:2109-2116` 在全部发送入口汇聚点幂等应用 `pinnedSkill` 并携带最终 `effectiveMode` 读锁护栏；回归单测通过。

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

### RV-033：[P0][D2] 远端 `steerSession` 绕过 `forceApprovalForRemote` 与禁 `turbo` 策略，可向运行中桌面全自动/免沙箱回合注入指令

- **位置**：`src/core/gateway/RemotePolicyGuard.ts:19, 247-257`; `src/core/gateway/LocalGatewayServer.ts:342-357, 398`; `src/core/services/PatchbayCore.ts:1566-1633`
- **触发条件**：主机桌面端以 `auto`（Codex `approvalPolicy: 'never'`）或 `turbo`（`danger-full-access` 免沙箱）模式运行活跃回合期间，任意已配对远端设备通过 WebSocket RPC 调用 `steerSession({ sessionId, text: '...' })`。
- **实际后果与源码证据**：
  - `RemotePolicyGuard.ts:19` 将 `steerSession` 列入 `controlled`（`L1`），但第 `247-257` 行仅校验 `sessionId`/`text` 为字符串，完全未检查 `config.forceApprovalForRemote` 与目标会话/活跃回合的权限模式。
  - `LocalGatewayServer.ts:342-356` 未对 `steerSession` 查询 `inheritedMode` 或活跃回合状态，第 `398` 行直接通过 `invoke.apply(core, args)` 调用 `core.steerSession(input)`。
  - 由于运行中的桌面 `auto`/`turbo` 回合在底层 CLI 侧已固化 `approvalPolicy: 'never'` / 免沙箱状态，远端设备无需经过任何审批即可借 `steerSession` 向免审批/免沙箱回合注入任意命令或文件写指令，直接击穿远端网关 `forceApprovalForRemote` 与禁 `turbo` 安全边界（区别于 `RV-014` 的桌面中途切 `turbo` 路径）。
- **修复方向**：
  1. 在 `LocalGatewayServer.ts` 处理 `steerSession` 时向 `RemotePolicyGuard.evaluateRpc` 传入目标会话与活跃回合的真实运行模式及 `forceApproval` 标志；
  2. 在 `RemotePolicyGuard.ts:247-257` 中硬拒绝向 `turbo` 回合执行远端 `steerSession`；当 `config.forceApprovalForRemote === true` 时，拒绝向非 `read-only` 且未锁定 `forceApproval`（或处于 `auto`/`turbo`）的活跃回合执行远端 `steerSession`；
  3. 在 `tests/gateway-security.test.ts` 与 `tests/turn-steer.test.ts` 补充远端 `steerSession` 试图劫持桌面 `auto`/`turbo` 回合被拒绝的回归测试。
- **修复记录**：`R1.F1d` 已修复（`fixed-pending-verify`）：`PatchbayCore` 在 `ActiveTurnBuffer` 记录回合模式并暴露 `getActiveTurnPolicyContext`，`LocalGatewayServer.rpc` 在 `steerSession` 传入会话与活跃回合模式及 `forceApproval`，`RemotePolicyGuard` 硬拒绝 `turbo` 并按 `forceApprovalForRemote` 拒绝非 `read-only` 未锁 `forceApproval` 的活跃/auto 回合。`R2.F1` 补齐（`fixed-pending-verify`）：`PatchbayCore.runSetSessionMode` 新增权限秩高水位同步机制，热升权时在 `adapter.setMode` 前后同步抬升活跃 `turn.mode`（失败自动回滚）且绝不向下覆盖已升权回合记录；`RemotePolicyGuard.ts` 在 `forceApprovalForRemote` 下同时校验 `turnMode` 与 `inheritedMode` 均严格为 `'read-only'` 方允许无 `forceApproval` 注入；回归测试：`tests/r1-f1d-core-gateway-diff-vcs-fixes.test.ts`（含 `RV-033 (R2)` 热切升权+回切降级伪装+双模式策略单测）。
- **独立复审结论**：`R1.V1` **打回 `open`**（缺口：`setSessionMode` 运行中热改模式未同步 `turnBuffer.mode`，存在组合绕过 `forceApprovalForRemote` 的权限提升链路）。实证 `src/core/services/PatchbayCore.ts:1573-1613`（`runSetSessionMode`）热改 `adapter.setMode` 与 DB `session.mode` 时未更新 `turnBuffer.mode`，而 `src/core/gateway/RemotePolicyGuard.ts:276-285` 仅以 `effectiveMode = turnMode ?? inheritedMode` 判断是否为 `'read-only'`。当桌面端以 `'read-only'` 启动本地回合（`isRemoteTriggered: false, forceApproval: false`）后，远端在 `forceApprovalForRemote: true` 下可先调用 `setSessionMode(id, 'approve-edits')`（`RemotePolicyGuard.ts:299` 允许）或桌面端切 `'auto'`，再调用 `steerSession` 时 `getActiveTurnPolicyContext` 仍返回旧的 `turnMode: 'read-only'` 从而绕过策略放行注入，且后续审批仍按 `forceApproval: false` 命中白名单自动放行。**Round 2 补齐方向**：在 `RemotePolicyGuard.ts:276-285` 同时校验 `turnMode` 与 `inheritedMode`（任一非 `'read-only'` 且 `forceApproval !== true` 即拒绝），并在 `PatchbayCore.runSetSessionMode` 同步更新活跃 `turn.mode`（同时不降级已有高危模式记录），补回归单测。

### RV-034：[P0][D2] `VcsService.restoreFromTrash` 兼容分支放行无 `.meta.json` 的 `BaselineManager` 回收文件，可跨项目静默覆写任意文件

- **位置**：`src/core/vcs/VcsService.ts:258-261`; `src/core/diff/BaselineManager.ts:195-218`
- **触发条件**：会话或 VCS Diff 执行过 `softDeleteToTrash` / `backupFileToVcsTrash` 留存回收文件后，任意调用方（含开启 `allowRemoteDiscard` 的远端 `L2` RPC `vcsRestoreTrash`）传入该 `trashPath` 以及任意 `projectId` 与 `relPath`。
- **实际后果与源码证据**：
  - `BaselineManager.ts:200`（`softDeleteToTrash`）与 `215`（`backupFileToVcsTrash`）写入的回收文件名为 `${Date.now()}-${nonce}-${hash}-${baseName}`（13 位十进制时间戳开头），且**不写入** `.meta.json` 元数据文件。
  - `VcsService.ts:258-261` 在 `!fs.existsSync(manifest)` 时仅用 `/^[a-f0-9]{16}-/` 拦截 `safeRevertFiles` 生成的 16 位十六进制前缀文件，随即落入 `return restoreDisk(true) // legacy raw backups`——**彻底跳过**第 `264` 行的 `meta.repo` / `meta.rel` 项目归属校验与第 `266` 行的 `fingerprint(targetAbs) !== meta.afterDiskSha256` 外部手改保护！
  - 调用方可将项目 A 的任意回收文件直接覆写至项目 B 的任意现有或已被外部手改的业务文件，且被覆写文件无二次备份，同时违背数据完整（P0.1）与安全隔离（P0.2）红线。
- **修复方向**：
  1. 在 `BaselineManager.softDeleteToTrash` 与 `backupFileToVcsTrash` 中统一写入带 `repo`、`rel`、`existed`、`afterDiskSha256` 的 `.meta.json`（或为 `VcsService.restoreFromTrash` 移除无元数据裸覆写分支，强制要求合法 `.meta.json` 存在并校验 `meta.repo`、`meta.rel` 与 `afterDiskSha256`）；
  2. 核对现有测试（`vcs-and-links.test.ts`、`review-hardening.test.ts`）确保所有合法 Undo 路径均携带完整 `.meta.json` 校验，并补充跨项目/伪造 `relPath`/外部手改后拒绝覆写的回归测试。
- **修复记录**：`R1.F1d` 已修复（`fixed-pending-verify`）：`src/core/vcs/VcsService.ts` 移除无 `.meta.json` 裸覆写兼容分支，强制要求 `.meta.json` 存在且字段结构完整并通过 `meta.repo`/`meta.rel`/`afterDiskSha256` 校验；回归测试：`tests/r1-f1d-core-gateway-diff-vcs-fixes.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `src/core/vcs/VcsService.ts:258-281` 已彻底移除无元数据裸覆写分支并逐字段校验 `meta.repo`/`meta.rel`/`existed`/`afterDiskSha256`；回归单测覆盖跨项目/缺失元数据/外部手改拦截。

### RV-035：[P0][D2] `PluginService.authorizeGuestNavigation` 允许网络/本地插件跳转至 `http://127.0.0.1` 本机服务并在缺 `partition` 时 fail-open 放行 `file://`

- **位置**：`src/core/plugins/PluginService.ts:547-607`（与主进程 `RV-002` 联动但属 Core 策略层独立漏洞）
- **触发条件**：
  1. 已安装的任意 `https://` 网络插件或 `local-html` 本地插件内部页面跳转到 `http://127.0.0.1:<port>/` 或 `http://localhost:<port>/`（例如 Patchbay 自身监听在 `http://127.0.0.1:39281` 的 `LocalGatewayServer` 或本机其他开发/管理服务）；
  2. 调用 `authorizeGuestNavigation(currentUrl, 'file:///C:/Users/.../other.html')` 时 `partition` 为 `undefined`/空串；
  3. 已在运行中的插件被用户禁用或删除后继续在 `<webview>` 内触发导航。
- **实际后果与源码证据**：
  - `PluginService.ts:563-575` 仅拦截 `http(s)` -> `local-html`，未拦截 `https://` 或 `local-html` -> `http://127.0.0.1` / `http://localhost`；`validateResolvedPluginUrl`（`126-138`）将任意本机端口的 `http://127.0.0.1` 放行为 `http-localhost`，导致公网插件页面可直接导航进入 `http://127.0.0.1:39281/`（获得通过 `LocalGatewayServer.ts:148` Origin 校验的同源上下文）或探测/交互本机回环服务。
  - `PluginService.ts:577` 写作 `if (target.kind === 'local-html' && partition)`，当 `partition` 缺失时直接落入第 `606` 行 `return { allowed: true }`（fail-open），绕过本地插件目录隔离。
  - 对非 `local-html` 导航，函数从未校验 `partition` 对应插件是否仍存在且 `enabled === true`，也未限制 `http-localhost` 目标必须匹配该插件自身注册的 localhost origin。
- **修复方向**：
  1. 在 `PluginService.authorizeGuestNavigation` 中强制 fail-closed：若 `partition` 缺失或对应插件不存在/已禁用，一律拒绝导航；
  2. 禁止 `https` / `local-html` 插件导航至 `http://localhost` / `http://127.0.0.1`；对 `http-localhost` 插件仅允许同源（`origin` 精确匹配注册入口）导航；同时禁止 `http(s)` 插件跳转至 `file://`；
  3. 在 `tests/plugin-service-and-guard.test.ts` 补充 `https -> http://127.0.0.1`、缺失 `partition` 放行 `file://` 与禁用插件导航拦截的回归测试。
- **修复记录**：`R1.F1` 已修复（`fixed-pending-verify`）：`src/core/plugins/PluginService.ts` 重构 `authorizeGuestNavigation` 为严格 fail-closed（校验 partition 存在、插件已注册且启用），禁止 `https`/`local-html` 跳向本机回环 HTTP、禁止非本地插件跳 `file://`，并限制 `http-localhost` 仅同源导航；回归测试：`tests/plugin-service-and-guard.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `PluginService.ts:549-668` 严格校验 `partition`、已注册且 `enabled` 插件、协议边界与 `http-localhost` 同源锚定，阻断 `https`/`local-html` 跳向 `127.0.0.1`/`localhost`；回归单测通过。

### RV-036：[P1-Core][D2] `RemotePolicyGuard` 将可改写/删除工作区文件的 `undoDiffAction` 误划为 `L1`，绕过 `allowRemoteDiscard`（`L2`）门禁

- **位置**：`src/core/gateway/RemotePolicyGuard.ts:22`; `src/core/diff/DiffService.ts:858-865`
- **触发条件**：主机关闭 `allowRemoteDiscard: false`（默认安全配置），桌面端刚对某文件执行过 `revertDiffHunk`/`revertAllDiff`，远端设备通过 WebSocket RPC 调用 `undoDiffAction`。
- **实际后果与源码证据**：
  - `RemotePolicyGuard.ts:27` 将 `revertDiffHunk`、`revertAllDiff`、`revertVcsDiffHunk`、`revertAllVcsDiff` 与 `undoVcsDiffAction` 均划入 `discard`（`L2`，需 `config.allowRemoteDiscard === true`）；但第 `22` 行将 `undoDiffAction` 留在了 `controlled`（`L1`）。
  - `DiffService.ts:858-865` 在执行 `undoAction` 时会直接对用户业务仓执行 `fs.writeFileSync(absPath, top.diskBytes)` 或 `fs.unlinkSync(absPath)`，远端设备可在未授权 `allowRemoteDiscard` 的情况下改写或删除主机业务仓文件。
- **修复方向**：
  1. 将 `undoDiffAction` 从 `controlled`（`L1`）移至 `discard`（`L2`），与 `undoVcsDiffAction` 保持一致（均受 `config.allowRemoteDiscard` 约束）；
  2. 在 `tests/gateway-security.test.ts` 补充 `allowRemoteDiscard: false` 时拒绝 `undoDiffAction` 的回归测试。
- **修复记录**：`R1.F1d` 已修复（`fixed-pending-verify`）：`src/core/gateway/RemotePolicyGuard.ts` 将 `undoDiffAction` 从 `controlled`（`L1`）迁入 `discard`（`L2`），受 `config.allowRemoteDiscard` 约束；回归测试：`tests/gateway-security.test.ts`、`tests/r1-f1d-core-gateway-diff-vcs-fixes.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `RemotePolicyGuard.ts` 已将 `undoDiffAction` 划入 `discard`（`L2`）并与 `undoVcsDiffAction` 一致受 `allowRemoteDiscard` 门控；回归单测通过。

### RV-037：[P1-Core][D2] `stageImageAttachment` 缺会话存在校验与扩展名清洗，`assertSafeSegment` 放行 `.`/`_vcs_trash`/控制字符

- **位置**：`src/core/files/FileTreeService.ts:45-54, 597-624`; `src/core/gateway/RemotePolicyGuard.ts:346-351`; `src/core/services/PatchbayCore.ts:2582-2589`; `src/core/paths.ts:38-44`
- **触发条件**：远端设备通过 `L1` RPC `stageImageAttachment` 传入 `sessionId: '.'`、`sessionId: '_vcs_trash'`、不存在的伪造 `sessionId`，或含特殊字符/可执行后缀的 `fileName`（如 `a.exe`、`a.png:ads`、`a.png\r\n`）。
- **实际后果与源码证据**：
  - `src/core/paths.ts:38-44` 的 `assertSafeSegment` 未拦截 `.`、`_vcs_trash` 与 ASCII 控制字符（`[\x00-\x1f\x7f]`）：传入 `.` 使 `sessionDir('.')` 退化为 `sessionsDir` 根目录并在其下建出 `sessions/tmp/` 等目录。
  - `PatchbayCore.ts:2582-2589` 未校验 `this.repo.getSession(input.sessionId)`；`RemotePolicyGuard.ts:346-351` 未校验 `sessionId`/`fileName`/`mimeType` 类型与合法性。
  - `FileTreeService.ts:606-615` 仅对 `base` 做字符替换，完全未清洗或白名单限制 `ext = path.extname(input.fileName)`（可在私有目录落盘 `.exe`/`.bat`/`.html` 或在 Windows 触发 `:` NTFS ADS/非法字符报错）；且伪造会话目录会绕过 `TtlCleanupService` 的 2GB LRU 回收（参见 `RV-043`）。此外 `resolveSafeRasterImageMime`（`45-54`）对 `hint` 仅做 `startsWith('image/') && !includes('svg')` 检查，允许注入非法 MIME 参数字符。
- **修复方向**：
  1. 加固 `paths.ts:assertSafeSegment`：拒绝 `.`、`..`、`_vcs_trash`（或仅由专用辅助生成 `_vcs_trash`）、控制字符及非法首尾点号/空格；
  2. 在 `PatchbayCore.stageImageAttachment` 中强制校验会话存在（`this.repo.getSession(input.sessionId)`），在 `RemotePolicyGuard.ts:346-351` 校验 `sessionId`/`fileName`/`mimeType` 为合法字符串；
  3. 在 `FileTreeService.stageImageAttachment` 中清洗 `ext` 并限制为安全图片白名单扩展名（如 `.png`/`.jpg`/`.jpeg`/`.webp`/`.gif`/`.bmp`，否则回退 `.bin`），并收紧 `resolveSafeRasterImageMime` 对 `hint` 的正则校验（`/^image\/[a-z0-9.+-]+$/` 且不含 `svg`）；
  4. 补充相关边界与远端安全回归测试。
- **修复记录**：`R1.F1d` 已修复（`fixed-pending-verify`）：`src/core/paths.ts` 加固 `assertSafeSegment` 拦截 `.`/`..`/`_vcs_trash`/控制字符/首尾点空格；`PatchbayCore.stageImageAttachment` 校验会话存在；`RemotePolicyGuard` 校验 `sessionId`/`fileName`/`mimeType` 合法性；`FileTreeService` 按白名单清洗图片扩展名并收紧 `resolveSafeRasterImageMime` 正则；回归测试：`tests/gateway-security.test.ts`、`tests/r1-f1d-core-gateway-diff-vcs-fixes.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `paths.ts:38-60`、`PatchbayCore.ts:2805-2815`、`RemotePolicyGuard.ts:376-410` 与 `FileTreeService.ts:45-87,637-665` 四层联防完整封堵目录穿越、保留目录、伪造会话、可执行扩展名与非法 MIME 注入；回归单测通过。

### RV-038：[P1-Core][D3] `DiffService.revertHunk` 修改现有文件前未备份至私有 `trash/`，且 VCS 回撤/Undo 跨子进程 `await` 存在外部编辑 TOCTOU 竞态

- **位置**：`src/core/diff/DiffService.ts:657-667, 836, 855-857, 910-946, 971-995, 1035-1064, 1092-1104, 1169`
- **触发条件**：
  1. 在 Session Diff 中对已修改文件执行单块回撤 `revertHunk` 后应用崩溃/重启；
  2. 在 VCS Diff 中执行 `revertVcsHunk`、`revertAllVcs` 或 `undoVcsAction` 期间，子进程 `await this.vcs.getFileBaseContent(...)` 尚未返回时外部编辑器或 Agent 改写目标文件。
- **实际后果与源码证据**：
  - `DiffService.ts:662-667`（`revertHunk` 非空文件分支）直接覆写 `absPath`，未将原文件内容备份至 `sessions/<id>/trash/`（对比 `revertAll:778` 与 `revertVcsHunk:936` 均落盘备份），一旦进程重启内存 `undoStacks` 清空即永久丢失被回撤改动。
  - `DiffService.ts:1092-1104`（`requireRevertableVcsBaseline`）与 `1039-1062`（`undoVcsAction`）均在 `await this.vcs.getFileBaseContent(...)` 之前读取磁盘并校验 `expectedDiskSha256` / `top.afterDiskSha256`，但在 `await` 返回后写盘（`945, 994, 1059, 1061`）前**未再次核对磁盘 SHA-256**，会静默覆盖子进程等待窗口内的外部修改。
  - 此外 `undoAction:836` 使用 `fs.statSync`（跟随符号链接而非 `lstatSync`），`verifyMutation:1169` 未判 `isFile()` 即 `fs.readFileSync(disk)`，且 `855` 与 `857` 行重复调用 `assertExactDiskCaseForMutation`。
- **修复方向**：
  1. 在 `revertHunk` 覆写已有文件前先备份当前磁盘字节至 `sessions/<id>/trash/`（写入 `trashPath` 返回给调用方）；
  2. 在 `revertVcsHunk`、`revertAllVcs`、`undoVcsAction` 完成 `await this.vcs.getFileBaseContent(...)` 之后、真正写入/删除磁盘前，再次 `lstatSync` + 读取并校验磁盘 SHA-256 未变化（同时按文件键串行化并发变更）；
  3. 统一将 `undoAction:836` 与 `verifyMutation:1169` 改为 `lstatSync` + `isFile()` 守卫，移除重复行，并补齐 TOCTOU 与 `revertHunk` 备份回归测试。
- **修复记录**：`R1.F1d` 已修复（`fixed-pending-verify`）：`BaselineManager` 新增 `backupFileToSessionTrash`，`DiffService.revertHunk` 覆写已有文件前先落盘备份至私有 `trash/`；为全部 Diff 写路径增加每文件串行化锁 `withFileMutationLock`；`revertVcsHunk`/`revertAllVcs`/`undoVcsAction` 在 `await vcs.getFileBaseContent` 后写盘前重算磁盘 SHA-256 杜绝 TOCTOU；`undoAction`/`verifyMutation`/`requireMutableSessionBaseline`/`revertAll` 统一改用 `lstatSync` + `isFile()` 守卫并去重；回归测试：`tests/r1-f1d-core-gateway-diff-vcs-fixes.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `DiffService.ts` 全部 8 个写方法均串行化于 `withFileMutationLock`，写前均用 `lstatSync` + `isFile()` + 大小写守卫，`revertHunk` 已先 `backupFileToSessionTrash`，VCS 回撤/Undo 在异步后重算 SHA-256 杜绝 TOCTOU；回归单测通过。

### RV-039：[P1-Core][D5] `DiffService` 内存撤销栈与 `BaselineManager.lastSeenDiskHash` 缺少总字节上限及删会话/删项目清理

- **位置**：`src/core/diff/DiffService.ts:195-197, 219-237`; `src/core/diff/BaselineManager.ts:25`
- **触发条件**：长程使用中对多个大文件执行 Diff 接受/回撤操作，随后删除会话或项目。
- **实际后果与源码证据**：
  - `DiffService.ts:195-197` 对每个 `(sessionId::relPath)` 与 `(vcs::root::relPath)` 维护最多 `30` 条全量原始字节快照（每条同时保留 `baselineBytes` 与 `diskBytes` 两份 `Buffer`），全局无总字节上限，且 `DiffService` 与 `BaselineManager` 均未暴露并在 `PatchbayCore.deleteSession`/`deleteProject` 中调用清理方法。
  - 删除会话或项目后，所有历史 `Buffer` 快照与 `BaselineManager.lastSeenDiskHash` 键值永久滞留主进程内存直至重启。
- **修复方向**：
  1. 为 `DiffService` 增加全局内存字节预算（例如 `undoStacks` + `vcsUndoStacks` 合计上限 `64 MiB`，按最旧快照逐条 LRU 淘汰）并提供 `clearSession(sessionId)` / `clearProject(projectRoot)`；
  2. 为 `BaselineManager` 提供 `clearSession(sessionId)` 清理 `lastSeenDiskHash`，并在 `PatchbayCore.deleteSession` / `deleteProject` / `restoreBackupArchive` 中联动调用；
  3. 补充总字节上限淘汰与删会话释放内存映射的单元测试。
- **修复记录**：`R1.F1d` 已修复（`fixed-pending-verify`）：`DiffService` 新增 `64 MiB` 全局 `maxTotalUndoBytes` 按最旧快照 LRU 淘汰与 `clearSession`/`clearProject`/`clearAll`/`getUndoMemoryBytes`；`BaselineManager` 新增 `clearSession`/`clearAll`/`getObservedHashCount`；`PatchbayCore` 在 `deleteSession`/`deleteProject`/`restoreBackupArchive`/`dispose`/`forceCleanupSync` 联动释放；回归测试：`tests/r1-f1d-core-gateway-diff-vcs-fixes.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `DiffService.ts:270-383,1059-1065,1264-1270` `totalUndoBytes` 在压栈、超深度裁剪、LRU 淘汰、Undo 与全部 `clear*` 路径中加减守恒，`PatchbayCore.ts:1050,1388-1389,3577-3578,3722-3723,3751-3752` 完整联动释放；回归单测通过。

### RV-040：[P1-Core][D6] `SvnProvider` 缺 `--non-interactive` 与超时/进程树清理易永久挂死，`getCommitDiff`/`getBlame` 缺 GB18030 解码、peg 版本与目录过滤

- **位置**：`src/core/vcs/SvnProvider.ts:24-37, 91-92, 197-289, 315-373`
- **触发条件**：
  1. SVN 仓库需要重新认证、自签名 SSL 证书确认或服务端不可达时，打开 VCS Log/Blame、查询大文件 `baseSize` 或执行 `commit`；
  2. 在提交记录中查看被删除/重命名文件、含目录变更的 SVN 提交或 GB18030 编码/二进制文件；
  3. 仓库根目录存在 `svn:ignore`/`svn:mergeinfo` 属性修改时运行 `svn status --xml`。
- **实际后果与源码证据**：
  - `SvnProvider.ts:24-37`（`defaultSvnRunner`）调用 `execFileAsync` 未设 `timeout`（也无 Windows 进程树清理），且所有 SVN 子命令均未传入 `--non-interactive`；联网命令遇到交互认证/证书询问或网络黑洞将永久挂死 IPC 与 `svn.exe` 进程。
  - `SvnProvider.ts:296-329`（`getCommitDiff`）：未过滤 `kind="dir"` 导致对目录误调 `svn cat` 并产出空 Diff 条目；第 `318/321` 行调用 `svn cat -r <rev> -- <wcRelPath>` 缺少 `@<rev>` peg 版本，导致历史已删除文件必然报错返回空；第 `326-327` 行直接 `toString('utf8')` 而未复用 `decodeTextBuffer`，导致二进制文件乱码、GB18030 中文文件乱码。
  - `SvnProvider.ts:343`（`getBlame`）直接 `fs.readFileSync(abs, 'utf8')` 同样乱码 GB18030 文件；`revertFile:355-363` 使用 `fs.statSync` 且缺 `inspectExactDiskPathCase` 大小写护栏；`parseSvnStatusXml:91-92` 未过滤 `relPath === '.'` 导致根属性变更混入文件列表。
- **修复方向**：
  1. 在 `defaultSvnRunner` 中统一为子命令注入 `--non-interactive`（不重复追加）并接入有界 `spawn` + 超时 + `terminateProcessTree`（读命令如 30s、commit 如 120s）；
  2. 修复 `getCommitDiff`：跳过 `kind="dir"`、按历史 URL/peg 版本拉取已删文件、使用 `decodeTextBuffer` 正确处理二进制与 GB18030；`getBlame` 改用 `decodeTextBuffer`；`revertFile` 改用 `lstatSync` + `inspectExactDiskPathCase`；`parseSvnStatusXml` 过滤 `relPath === '.'`；
  3. 在 `tests/svn-and-vcs-diff-revert.test.ts` 补齐上述全部场景单测。
- **修复记录**：`R1.F1d` 已修复（`fixed-pending-verify`）：新增 `src/core/vcs/runVcsCommand.ts` 提供有界 `spawn` + 超时 + `terminateProcessTree` 清理；`SvnProvider` 自动注入 `--non-interactive`（不重复）、`parseSvnStatusXml` 过滤 `.`、`getCommitDiff` 跳过 `kind="dir"` 并支持历史仓库 URL/peg 版本与 `decodeTextBuffer` GB18030/二进制解码、`getBlame` 改用 `decodeTextBuffer`、`revertFile` 补 `lstatSync` 与 `inspectExactDiskPathCase` 大小写护栏；回归测试：`tests/r1-f1d-core-gateway-diff-vcs-fixes.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `runVcsCommand.ts` 与 `SvnProvider.ts:18-64,122,327-470` 完整覆盖 `--non-interactive`、超时进程树清理、`.` 过滤、`kind="dir"` 跳过、历史 URL/peg 拉取、`decodeTextBuffer` 解码及 `lstatSync`/大小写护栏；回归单测通过。

### RV-041：[P1-Core][D6] `GitProvider.restoreIndex` 在 Git 仓库子目录项目下写 `--cacheinfo` 路径错位损坏暂存区，且 `defaultGitRunner` 缺非交互环境与超时

- **位置**：`src/core/vcs/GitProvider.ts:45-58, 206-216`
- **触发条件**：将 Git Monorepo 的某个子目录（如 `packages/app`）作为 Patchbay 项目打开，对已暂存文件执行 Discard 后触发回滚或 Undo；或执行 `git commit` 时触发等待终端输入的钩子/凭据/GPG 提示。
- **实际后果与源码证据**：
  - `GitProvider.ts:86-108` 支持将 Git 仓库子目录作为项目并剥离 `subdirPrefix`；然而 `restoreIndex`（`212` 行）执行 `git update-index --add --cacheinfo <mode> <sha> <rel>` 时直接传入项目相对路径 `rel`（而非拼接 `subdirPrefix` 后的仓库根相对路径）。Git 的 `--cacheinfo` 始终按仓库顶层解析路径，结果会在 Monorepo 根目录写入错误幽灵暂存项，而真实子目录文件的暂存状态丢失。
  - `GitProvider.ts:45-58`（`defaultGitRunner`）未设置 `GIT_TERMINAL_PROMPT=0` / `GCM_INTERACTIVE=never` 环境变量，也无超时与进程树清理，钩子或凭据提示阻塞时将永久挂死。
- **修复方向**：
  1. 在 `GitProvider.restoreIndex` 中先通过 `getSubdirPrefix(root)` 计算完整仓库根相对路径 `repoRel = prefix ? `${prefix}/${normalizeRelPath(rel)}` : normalizeRelPath(rel)`，并传给 `--cacheinfo`（格式 `--cacheinfo=${mode},${sha},${repoRel}` 规避 `-` 前缀）；
  2. 在 `defaultGitRunner` 中注入 `GIT_TERMINAL_PROMPT: '0'`、`GCM_INTERACTIVE: 'never'` 及有界超时 + `terminateProcessTree` 清理；
  3. 在 `tests/vcs-and-links.test.ts` 补充 Git 子目录项目暂存文件 Discard -> Undo 完整恢复真实路径暂存区的回归测试。
- **修复记录**：`R1.F1d` 已修复（`fixed-pending-verify`）：`GitProvider.restoreIndex` 先通过 `getSubdirPrefix(root)` 拼接完整仓库根相对路径并以 `--cacheinfo <mode>,<sha>,<repoRel>` 写回暂存区；`defaultGitRunner` 接入 `runBoundedVcsCommand` 并注入 `GIT_TERMINAL_PROMPT=0` / `GCM_INTERACTIVE=never` 与超时进程树清理；回归测试：`tests/r1-f1d-core-gateway-diff-vcs-fixes.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `GitProvider.ts:50-65,201-217` 正确拼接 `subdirPrefix` 并将 `--cacheinfo` 参数分离传参，非交互环境变量与超时进程树清理均已生效；真实 Git 子目录仓库回归单测通过。

### RV-042：[P1-Core][D5] `TerminalManager.emit` 未隔离订阅者异常导致 `onExit` 泄漏实例，缺 `disposed` 守卫、`write()` 兜底与并发终端上限

- **位置**：`src/core/terminal/TerminalManager.ts:196-246, 260-303`
- **触发条件**：多窗口或远端终端订阅场景下某个监听器抛错、PTY 刚退出尚未触发 `onExit` 时写入输入、关停期并发创建终端或远端高频创建终端。
- **实际后果与源码证据**：
  - `TerminalManager.ts:299-303`（`emit`）遍历 `this.listeners` 未包 `try/catch`；且 `onExit`（`232-237`）先调用 `this.emit(...)` 再执行 `this.instances.delete(terminalId)`（`236` 行）。单一监听器异常会中断后续窗口/远端推送并跳过 `instances.delete`，永久泄漏已退出终端条目。
  - `write()`（`242-246`）直接调用 `inst.proc.write(data)` 无 `try/catch`，ConPTY 竞态关闭时可抛出未捕获异常；`close()` 后未屏蔽滞留 `onData` 且未释放 `onData`/`onExit` disposable；缺少 `disposed` 标志允许退出期继续创建孤儿 ConPTY；缺少最大并发终端数限制（含远端 `L2` 通道）。
- **修复方向**：
  1. 在 `emit()` 中对每个监听器包裹 `try/catch`，并在 `onExit` 中先将 `this.instances.delete(terminalId)` 与 `this.closing.delete(inst)` 移至 `this.emit(...)` 之前；
  2. 为 `write()` 增加 `try/catch` 兜底，在 `onData` 检查 `inst.info.alive` 并在关闭时释放 disposable；增加 `disposed` 守卫与合理并发终端上限（如每项目 8 个 / 全局 24 个）；
  3. 在 `tests/terminal-manager.test.ts` 补充坏监听器不泄漏实例、退出态拒绝创建与 `write` 容错的回归测试。
- **修复记录**：`R1.F1` 已修复（`fixed-pending-verify`）：`src/core/terminal/TerminalManager.ts` 在 `emit` 隔离订阅者异常、`onExit` 先删实例并释放 disposable 再广播、`close` 立即释放 `onData` 并保留 `onExit` 回调、`write` 增 `try/catch`、补齐 `disposed` 守卫与每项目 8 / 全局 24 并发上限；回归测试：`tests/terminal-manager.test.ts`、`tests/crash-recovery-and-process-cleanup.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `TerminalManager.ts:216-383` 完整覆盖 `emit` 异常隔离、`onExit` 先删实例后广播、`close` 停 `onData` 保 `onExit`、`write` 异常兜底、`resize` `Number.isFinite` 钳制、`disposed` 守卫与并发上限；真实 PTY 与 mock 回归单测均通过。

### RV-043：[P1-Core][D3] `TtlCleanupService` 2GB LRU 遗漏 `_vcs_trash` 与孤儿目录、强清 `tmp/` 误删活跃会话附件，且 Windows 盘符大小写致基线表残留

- **位置**：`src/core/ttl/TtlCleanupService.ts:151-193, 234-268`
- **触发条件**：
  1. `_vcs_trash` 或已删除/孤儿会话目录体积超过 `maxDiskBytes`（2GB）触发 LRU 淘汰；
  2. 有正在运行回合或刚暂存待发送图片附件的会话期间用户点击「立即清理临时缓存」（`forceTmpAndTrash: true`）；
  3. Windows 环境下 `APPDATA` 盘符大小写与数据库中 `baseline_blob_path` 不一致时执行基线清理。
- **实际后果与源码证据**：
  - `TtlCleanupService.ts:236-267` 的 `getCacheStats` 统计了 `_vcs_trash` 与所有磁盘会话目录，但 LRU 淘汰仅遍历 `this.repo.listSessions()`，既不清理 `_vcs_trash` 也不清理孤儿目录，导致超限时反向误清正常活跃非置顶会话的 `baselines/`、`checkpoints/` 与 `handoff/`。
  - `TtlCleanupService.ts:171-178` 在 `forceTmpAndTrash: true` 时无差别删除全部非置顶会话的 `tmp/` 文件，未排除正在运行中的会话或已被消息/暂存附件引用的图片文件。
  - `TtlCleanupService.ts:189, 256` 在 Windows 上以区分大小写的 `path.resolve(...) === path.resolve(...)` 匹配 `baselineBlobPath`，盘符大小写差异会删掉 `.blob` 文件却保留 SQLite 孤儿 `diff_baselines` 行。
- **修复方向**：
  1. 在 2GB LRU 淘汰中优先清理孤儿会话目录与 `_vcs_trash`（按文件 `mtimeMs` 从旧到新），再按 `lastActiveAt` 淘汰非置顶/非豁免且非运行中的会话缓存；
  2. 为 `runCleanup` 支持传入活跃会话集合 `activeSessionIds?: ReadonlySet<string>`，跳过运行中会话的 `tmp/` 与 `baselines/`；
  3. 路径比对在 `win32` 下统一规范化小写，并在 `tests/compact-ttl-export.test.ts` 补齐三类场景回归测试。
- **修复记录**：`R1.F1c` 已修复（`fixed-pending-verify`）：`src/core/ttl/TtlCleanupService.ts` 在 2GB LRU 中优先按 `mtimeMs` 淘汰孤儿目录与 `_vcs_trash` 再按 `lastActiveAt` 淘汰非置顶非活跃会话，支持 `activeSessionIds` 跳过活跃会话的 `tmp/` 与 `baselines/` 并在 `forceTmpAndTrash` 下保护未过期消息引用附件，Windows 路径比对统一经 `normalizeComparablePath` 规范化小写；`PatchbayCore.runTtlCleanup` 传入运行时活跃会话集；回归测试：`tests/compact-ttl-export.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `TtlCleanupService.ts:174-380` 完整实现孤儿/`_vcs_trash` 优先 LRU、活跃会话 `tmp/`/`baselines/` 保护、未过期引用附件保留、Windows 大小写归一路径比对且严守 `usage_records` 永不清理与 `Pinned` 免清理不变量；回归单测通过。

### RV-044：[P1-Core][D5] `LocalGatewayServer.authError` 缺连接槽位释放与 `terminate` 兜底可耗尽并发上限；审计日志缺目录确保与轮转容错可中断正常 RPC

- **位置**：`src/core/gateway/LocalGatewayServer.ts:238-240, 277-286, 388-408`; `src/core/gateway/RemotePolicyGuard.ts:387-393`; `src/core/approval/ApprovalRuleEngine.ts:61-68`
- **触发条件**：
  1. 恶意或弱网客户端连入 `/ws` 后不发送 `auth.hello` 且忽略 Close 帧（或连续触发 `AUTH_TIMEOUT`/`INVALID_TOKEN`）；
  2. 私有 `logs/` 目录被清理或 Windows 防病毒/索引器短暂占用轮转目标 `.2.jsonl` 时执行远端 RPC 或触发审批自动放行。
- **实际后果与源码证据**：
  - `LocalGatewayServer.ts:277-286`（`authError`）仅调用 `conn.ws.close(closeCode, code)` 而未立即 `release(conn)`，也没有像 `disconnectDevice:455` 那样设置短时 `terminate()` 兜底定时器；若对端不回复 Close 帧，失效连接持续占据 `this.connections` 槽位（默认上限仅 `8`），可快速耗尽全部远端接入容量。
  - `RemotePolicyGuard.ts:387-392` 未调用 `this.paths.ensureBaseDirs()` 即直接 `appendFileSync`，且 `LocalGatewayServer.ts:175, 194, 256, 311, 365, 408` 调用 `writeAudit` 均未包 `try/catch`——一旦日志目录缺失或 Windows 轮转 `renameSync` 遇 `EPERM`，第 `408` 行会在核心 RPC 已成功落库/执行之后抛错并触发 `ws.close(1011)`，丢失 `rpc.res`。`ApprovalRuleEngine.ts:62-67` 轮转同样缺少对目标占用/失败的容错保护。
- **修复方向**：
  1. 在 `LocalGatewayServer.authError` 中立即调用 `this.release(conn)` 并附加短超时 `setTimeout(() => conn.ws.terminate(), 100)` 兜底释放底层 socket；
  2. 在 `RemotePolicyGuard.writeAudit` 调用 `this.paths.ensureBaseDirs()`，为 `RemotePolicyGuard` 与 `ApprovalAuditLogger` 的轮转 `renameSync` 增加先删旧 `.2.jsonl` / 容错降级处理，避免日志 I/O 异常击断已完成的业务 RPC；
  3. 在 `tests/gateway-security.test.ts` 与 `tests/p7-approval-rules.test.ts` 补充相应回归测试。
- **修复记录**：`R1.F1d` 已修复（`fixed-pending-verify`）：`LocalGatewayServer.authError` 立即调用 `this.release(conn)` 并附加 `100ms` `ws.terminate()` 兜底；`LocalGatewayServer.audit` 与配对审计点增加异常容错；`RemotePolicyGuard.writeAudit` 补 `ensureBaseDirs()`，与 `ApprovalAuditLogger.write` 统一支持先删旧 `.2.jsonl` 及轮转/I/O 容错降级；回归测试：`tests/r1-f1d-core-gateway-diff-vcs-fixes.test.ts`、`tests/p7-approval-rules.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `LocalGatewayServer.ts:281-310` 在 `authError` 立即释放连接槽并设 `100ms` `terminate()` 兜底，`RemotePolicyGuard.writeAudit` 与 `ApprovalAuditLogger.write` 均在 `try/catch` 内完成目录确保与先删 `.2.jsonl` 轮转降级；回归单测通过。

### RV-045：[P1-Core][D7] `ExternalIdeService.spawnDetachedIde` 超时移除 `error` 监听器，延迟 spawn 失败可致未捕获事件崩溃主进程（R1.8 由 `P1-NonCore` 上调）

- **位置**：`src/core/ide/ExternalIdeService.ts:584-627`
- **触发条件**：Windows 安全软件扫描或慢磁盘导致外部 IDE 进程 `spawn` 超过 `400ms` 后才触发 `'error'`（如 `EACCES`/`EBUSY`/`ENOENT`）。
- **实际后果与源码证据**：
  - `ExternalIdeService.ts:615-623` 在 `400ms` 超时后调用 `finish(...)`，而 `finish`（`591` 行）执行了 `child.removeListener('error', onError)`；随后 `ChildProcess` 若在 `400ms` 后触发 `'error'` 事件，因无任何监听器绑定，Node.js 将抛出未捕获异常（`Unhandled 'error' event`）直接崩溃主进程。
- **修复方向**：
  - 在超时分支结算返回前，为 `child` 绑定兜底空 `error` 监听器（或仅在 `onSpawn` 后再移除 `onError`），并补充超时后触发 `error` 不抛出未捕获异常的单元测试。
- **修复记录**：`R1.F1` 已修复（`fixed-pending-verify`）：`src/core/ide/ExternalIdeService.ts` 在 `spawnDetachedIde` 400ms 超时结算移除 `onError` 前绑定兜底空 `error` 监听器防止 `Unhandled 'error' event`；回归测试：`tests/external-ide.test.ts`。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `ExternalIdeService.ts:586-633` 在移除 `onError` 前先注册 `child.once('error', swallowDelayedError)`，零无监听窗口期；回归单测通过。

### RV-046：[P2][D6] `FileTreeService.readFile` 忽略 `readSync` 实际读长；`OutputRingBuffer.clampBoundedText` 未避开 UTF-16 代理对；`taskkill` 未用绝对路径

- **位置**：`src/core/files/FileTreeService.ts:445-459`; `src/core/utils/OutputRingBuffer.ts:35-38`; `src/core/utils/processTree.ts:51, 74`
- **触发条件**：文件在 `statSync` 与 `readSync` 之间被截短；`clampBoundedText` 恰好截断在 emoji/扩展汉字代理对中间；进程 `cwd` 下存在同名 `taskkill.exe`。
- **实际后果与源码证据**：
  - `FileTreeService.ts:455` 未取 `fs.readSync` 返回的 `bytesRead` 截断 `Buffer.alloc(readLen)`，残留尾零会导致 `decodeTextBuffer` 误判为二进制；且未先校验 `st.isFile()`。
  - `OutputRingBuffer.ts:37` 直接 `copyPrefix(text, maxChars)` 未调用已有的 `safePrefixEnd(text, maxChars)`，可能产生孤立高代理码元。
  - `processTree.ts:51, 74` 直接调用裸名 `'taskkill'` 而未优先使用 `%SystemRoot%\System32\taskkill.exe`。
- **修复方向**：
  - `readFile` 校验 `st.isFile()` 并按 `bytesRead` 切片；`clampBoundedText` 复用 `safePrefixEnd`；`processTree` 优先使用 `System32\taskkill.exe`。
- **修复记录**：`deferred-p2`（窄边界工程卫生项，不阻断发版）。
- **独立复审结论**：—

### RV-047：[P2][D5] `TunnelProbeService` 超时缺进程树清理；`ExternalIdeService` 同步 `where.exe` 无超时；`createSwitchedSession` 写元数据失败缺回滚

- **位置**：`src/core/gateway/TunnelProbeService.ts:10-16`; `src/core/ide/ExternalIdeService.ts:212-237`; `src/core/handoff/HandoffPackService.ts:256-294`
- **触发条件**：Windows 下隧道探针子进程超时（同 `RV-027` 类别）；`PATH` 含慢网络路径时调用 `listPresets()`；跨引擎切换建库后写 `meta.json`/`messages.json` 失败。
- **实际后果与源码证据**：
  - `TunnelProbeService.ts:12` 使用 `execFileAsync` + `timeout: 4_000` 未做 Windows 进程树清理；
  - `ExternalIdeService.ts:216` 在主进程事件循环同步调用无超时的 `execFileSync('where.exe', ...)`；
  - `HandoffPackService.ts:277-293` 在 `repo.createSession` 之后写 `meta.json` 与首条系统消息缺少 `try/catch` 回滚（对比同文件 `forkSessionFromMessage:349-391` 已具备完整回滚）。
- **修复方向**：
  - `TunnelProbeService` 复用有界进程树执行器；`defaultWhereLookup` 增加超时；`createSwitchedSession` 补齐 `writeMeta`/`appendMessage` 异常回滚。
- **修复记录**：`deferred-p2`（低频边角健壮性项，不阻断发版）。
- **独立复审结论**：—

### RV-048：[P0][D7] `WorkspaceRuntimeView` 在条件提前 `return` 之后调用 `useMemo`/`useCallback` 违反 React Rules of Hooks，且全应用缺少根级 `ErrorBoundary` 兜底

- **位置**：`src/renderer/App.tsx:780-831`; `src/renderer/main.tsx:8-12`
- **触发条件**：
  1. 远端浏览器/PWA 场景下用户点击切换「桌面版/移动版」（`onSwitchToDesktop` / `onSwitchToMobile`），或拖动浏览器窗口宽度跨越 `MOBILE_BREAKPOINT_PX` 导致 `useMobileLayout` 在 `true` / `false` 间翻转；
  2. 桌面主窗、辅窗或移动端任意子组件发生未预期渲染异常。
- **实际后果与源码证据**：
  - `src/renderer/App.tsx:780-808` 在 `WorkspaceRuntimeView` 中存在两处条件提前返回（`if (useMobileLayout) return ...` 与 `if (isDetachedWorkbench) return ...`），随后仍在第 `816` 行调用 `useMemo`（`visibleInterruptedSessions`）与第 `831` 行调用 `useCallback`（`handleResumeInterruptedSessions`）。当 `useMobileLayout` 由 `true` 切为 `false`（或反向切换）时，React 19 立即抛出 `Rendered more hooks than during the previous render` / `Rendered fewer hooks than expected` 导致整页白屏崩溃。
  - 核查 `src/renderer/main.tsx:8-12` 与 `src/renderer/App.tsx`，全仓渲染入口无任何 React `ErrorBoundary`（`getDerivedStateFromError` / `componentDidCatch`）及全局 `unhandledrejection` 兜底，单点异常即导致整个窗口彻底白屏且无自助恢复入口。
- **修复方向**：
  1. 将 `visibleInterruptedSessions`（`useMemo`）与 `handleResumeInterruptedSessions`（`useCallback`）整体前移至 `src/renderer/App.tsx` 第 `780` 行所有条件 `return` 之前；
  2. 在 `src/renderer/main.tsx` 或 `App.tsx` 增加轻量根级 `ErrorBoundary`（提供错误摘要与一键重新加载/恢复工作台按钮），并注册非侵入式全局异常日志/提示兜底；
  3. 补充 `WorkspaceRuntimeView` 在 `useMobileLayout` 动态翻转时不触发 React Hooks 异常的回归单测。
- **修复记录**：`R1.F2` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/App.tsx`（将 `visibleInterruptedSessions` 与 `handleResumeInterruptedSessions` 前移至全部条件 `return` 之前并在 `App` 顶层挂载 `RootErrorBoundary`）、`src/renderer/components/RootErrorBoundary.tsx`（新增根级错误边界与节流全局异常守卫 `installGlobalErrorGuards`）、`src/renderer/main.tsx`（接入根级边界与全局异常守卫）；回归测试：`tests/r1-f2-renderer-shell-transport-stores-fixes.test.ts`（AST 校验 `WorkspaceRuntimeView` 全部 Hook 顺序 + `RootErrorBoundary` & `installGlobalErrorGuards` 实测）。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `src/renderer/App.tsx:780-856` 全部 Hook 已位于 `if (useMobileLayout)` / `if (isDetachedWorkbench)` 之前，`src/renderer/main.tsx:10-25` 与 `App.tsx:1038` 双层接入 `RootErrorBoundary` 及 4s 节流全局异常守卫，且 `RootErrorBoundary.tsx` 内联样式变量均带有效回退色；AST 校验与运行时回归单测全绿。

### RV-049：[P1-Core][D4] `WebSocketTransport` 断线追帧重试覆写丢失 `bufferedLive`、快照后缺口永久丢帧且心跳半开连接僵死

- **位置**：`src/renderer/transport/WebSocketTransport.ts:254-261, 347-366, 376-426, 462-471, 626-643, 696-792`
- **触发条件**：
  1. 弱网重连或乱序触发 `replaySession` 后，在超时重试（`attempt + 1`）或 `res.latestSeq > currentSeq` 续拉期间收到新的实时 `event.session`；
  2. 触发 `snapshotRequired` 拉取 4 路快照期间实时流发生跳号或超过 `2048` 裁剪，随后进入 `finishBufferedReplay` → `drainEnvelopesInOrder`；
  3. 心跳连续超时触发 `socket.close(4000)` 后，底层半开 TCP 或桌面代理未回传 `onclose`；
  4. `onopen` / `auth.ok` / `replaySession` 中 `sendFrame` 遇瞬间断链抛异常，或某订阅回调抛异常，或会话数超 `maxTrackedSessions` 触发 LRU 淘汰。
- **实际后果与源码证据**：
  - `WebSocketTransport.ts:388-389` 每次调用 `replaySession`（含第 `420` 行重试与第 `761` 行 `res.latestSeq > currentSeq` 重试）均重新分配空数组 `this.bufferedLiveBySession.set(sessionId, [])`，直接覆写丢失前一次等待期缓存的实时事件，且未清理该会话既有 `pendingReplays` 条目与定时器。
  - `WebSocketTransport.ts:767-786` `finishBufferedReplay` 先删除 `replayingSessions` 与 `bufferedLiveBySession`，再调用 `drainEnvelopesInOrder`；当 `buffered` 中首个事件 `env.seq !== cursor + 1` 时循环直接 `break`，剩余实时事件（可能包含 `turn.completed` 或审批请求）被永久丢弃且不再触发补帧，导致前端回合永久卡死。
  - `WebSocketTransport.ts:347-366` `sendPingNow` 在 `missedPongs >= maxMissedPongs` 时调用 `socket.close(4000)`；若底层未抛错但半开连接不触发 `onclose`，`ws.readyState` 处于 `CLOSING (2)` 使后续心跳因 L348 `readyState !== WS_OPEN` 静默跳过，连接永久僵死在 `connected` 态不再重连。
  - `WebSocketTransport.ts:465, 627, 630, 424` 的 `sendFrame` 与 L696/745/789/897 的监听遍历均无 `try/catch` 隔离；L254-261 LRU 淘汰 `oldestKey` 时遗漏清理 `this.resyncTimers.get(oldestKey)` 导致定时器泄漏。
- **修复方向**：
  1. `replaySession` 重试时保留并合并既有 `bufferedLiveBySession`（按 `seq` 去重限容），并在重新发帧前取消该会话旧的 `pendingReplays` 及定时器；
  2. `drainEnvelopesInOrder` 发现 `env.seq > cursor + 1` 时保留未消费尾事件并重新发起有界 `replaySession` 补齐缺口，不静默丢弃；
  3. 心跳达到 `maxMissedPongs` 时先解绑旧 socket 回调、尝试 `socket.close(4000)` 并主动执行 `handleSocketClose(socket, 4000, 'Heartbeat timeout')` 立即转入重连；
  4. 为 `sendFrame` 与全部 listener 广播补 `try/catch` 隔离；LRU 淘汰同步清理 `resyncTimers`；补充对应弱网追帧/半开超时回归单测。
- **修复记录**：`R1.F2` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/transport/WebSocketTransport.ts`（`replayTokenBySession` 代际令牌 + `mergeBufferedLive` 保留合并实时缓冲并清旧 `pendingReplays`；`drainEnvelopesInOrder` 返回未消费尾事件并在 `finishBufferedReplay`/`handleReplayResponse` 遇缺口保留重拉；`forceCloseAndReconnect` 先解绑旧回调再关并立即 `handleSocketClose` 解决半开僵死；LRU 淘汰调用 `untrackSession` 清 `resyncTimers`；`trySendFrame` 与 4 类 listener 快照 `try/catch` 隔离）；回归测试：`tests/r1-f2-renderer-shell-transport-stores-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `WebSocketTransport.ts:269-281,355-386,397-506,832-938` 完整保留并去重合并重试期实时帧、快照后尾缺口有界重拉、`forceCloseAndReconnect` 彻底解绑半开 socket 并即时重连、`untrackSession` 同步清理 `resyncTimers`/`pendingReplays` 且全部广播与 `trySendFrame` 具备异常隔离；单测与既有 `tests/ws-transport-and-sync.test.ts` 全绿。

### RV-050：[P1-Core][D4] 切换远程主机/切回本地缺代际并发守卫与引导失败回滚，`PluginDockStore` 无 `generation` 且切主机漏清全局检索/弹窗/目录缓存（R1.8 归并原 `RV-087` 中 `remoteHostStoreFactory.ts:366-432`）

- **位置**：`src/renderer/utils/remoteHostStoreFactory.ts:266-432`; `src/renderer/stores/remoteHostStore.ts:28-36`; `src/renderer/utils/pluginDockStoreFactory.ts:76-163`
- **触发条件**：
  1. 桌面端点击连接主机 A，在 12s 初始握手期间点击切回本地（`switchToLocal`）或点击连接主机 B；
  2. `connectToProfile` WebSocket 握手成功，但紧随其后的 `bootstrapWorkspace()` 因超时/错误抛出异常；或 `switchToLocal` 异常；
  3. 切换主机触发 `resetAllWorkspaceStores()` 时，旧主机尚有未决的 `pluginDockStore.bootstrap()`/`refresh()`，或先前打开过全局搜索/确认弹窗/斜杠目录。
- **实际后果与源码证据**：
  - `remoteHostStoreFactory.ts:266-402`（`connectToProfile`）与 L415-432（`switchToLocal`）均无单调递增代际号校验；慢握手成功的主机 A 会在用户切回本地或切至主机 B 之后执行 `detachActiveWs()`、`setActiveTransport(wsA, 'remote-ws')` 与 `resetWorkspaceStores()`，强行将工作台劫持回旧目标主机。
  - `remoteHostStoreFactory.ts:366-401`（原 `RV-087` 归并）：`connectToProfile` 在 `await deps.bootstrapWorkspace()`（L380）之前即切换 `setActiveTransport(ws, 'remote-ws')` 与 `mode: 'remote-ws'`；若 `bootstrapWorkspace()` 抛错，`catch` 仅 `ws.dispose()` 未回滚 `activeTransport` 与 `mode` 回 `local-ipc`，导致工作台滞留于已销毁 WS 死锁状态；同时 `switchToLocal`（L415-432）无 `try/catch`。
  - `pluginDockStoreFactory.ts:76-163` 无 `generation` 计数器，`reset()` 后旧主机延迟返回的 `bootstrap()`/`refresh()`/`runIdleHibernationCheck()` 会用旧主机数据覆写新主机的 `plugins`/`runtimeStates`/`dockSettings`。
  - `remoteHostStore.ts:28-36` `resetAllWorkspaceStores()` 未重置 `useDialogStore`（残留旧主机挂起确认弹窗）、未关闭并清理 `useGlobalSearchStore`（残留跨主机检索与待跳目标）、未清空 `useComposerCatalog` 模块级 `catalogCache`（跨主机串显示旧主机 Skill/Command 列表）。
- **修复方向**：
  1. 在 `createRemoteHostStore` 引入单调递增 `switchGen` 守卫 `connectToProfile` 与 `switchToLocal`，过期握手立即 `ws.dispose()` 返回；在 `connectToProfile` `bootstrapWorkspace()` 失败时完整回滚至 `local-ipc` 并恢复 `localTransport`，并在 `switchToLocal` 包裹 `try/catch` 兜底；
  2. 在 `createPluginDockStore` 引入 `generation` 守卫（`reset()` 递增），全部异步回写前校验代际一致；
  3. 在 `resetAllWorkspaceStores()` 中同步重置 `useDialogStore`、关闭/重置 `useGlobalSearchStore` 瞬态并清空 `useComposerCatalog` 缓存；补充并发切主机与引导失败回滚回归单测。
- **修复记录**：`R1.F2` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/utils/remoteHostStoreFactory.ts`（引入 `switchGen` 并发代际守卫、`connectToProfile` 在 `bootstrapWorkspace` 失败时完整回滚至 `local-ipc` 与 `localTransport`、`switchToLocal` 包裹 `try/catch`）、`src/renderer/utils/pluginDockStoreFactory.ts`（引入 `generation` 守卫全部异步回写并在 `reset()` 递增）、`src/renderer/utils/globalSearchStore.ts`（新增 `resetTransient()`）、`src/renderer/stores/remoteHostStore.ts`（`resetAllWorkspaceStores` 同步重置 `useDialogStore`、`useGlobalSearchStore` 与 `clearComposerCatalogCache()`）；回归测试：`tests/r1-f2-renderer-shell-transport-stores-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `remoteHostStoreFactory.ts:275-496` 代际校验覆盖握手/引导/回滚/切回本地，`bootstrapWorkspace` 失败时同步回滚 `localTransport` 与主机命名空间；`pluginDockStoreFactory.ts` 全路径校验 `generation`；`remoteHostStore.ts:33-45` 同步清理 `DialogStore`/`GlobalSearchStore`/`ComposerCatalog`/`AttachmentPreviewCache`；回归单测通过。

### RV-051：[P1-Core][D4] `WorkbenchStore` 缺跨主机代际守卫、VCS 刷新 seq 与普通打开 Tab 竞态守卫，`closeTerminal` 未容错远端已清理终端

- **位置**：`src/renderer/stores/workbenchStore.ts:604-615, 764-888, 988-1032, 1083-1134, 1399-1508, 1809-1828`
- **触发条件**：
  1. 切换远程主机/切回本地调用 `workbenchStore.reset()` 时，旧主机进行中的 `refreshVcs`、`openDiffTab`、`loadDirectory`、`refreshTerminals` 延迟返回；
  2. 大仓库中慢 `refreshVcs` 与提交/回撤后快 `refreshVcs` / `refreshVcsStatusSilently` 乱序返回；
  3. 用户先点击大文件 A 打开 Diff/预览，紧接着点击小文件 B（快返回激活），随后 A 异步返回；
  4. 用户关闭主机侧已退出并被自动清理的终端标签，`deps.closeTerminal` 返回错误。
- **实际后果与源码证据**：
  - `workbenchStore.ts:604-615` `reset()` 未递增全局 `storeGeneration` 也未清空 `fileHistorySeqByProject`；除 `refreshSessionDiffs` 与 `loadFileHistoryAndBlame` 外，所有异步方法均无代际守卫，旧主机过期响应会重新写入 `byProject` 并触发 `localStorage` 持久化。
  - `refreshVcs`（L1399-1445）与 `refreshVcsStatusSilently`（L1447-1482）无按项目递增序列号，慢查询返回会覆盖较新的 Commit/Discard 状态。
  - `openFilePreview`（L988-1032）与普通 `openDiffTab`（L1083-1134，L1086 仅在 `entryHunk` 为真时检查）无并发序列守卫，慢返回旧文件会强行覆写 `activeTabId` 抢走用户当前审阅焦点。
  - `closeTerminal`（L1809-1828）未对 `deps.closeTerminal` 异常做容错（对比 `restartTerminal` L1760-1764），远端已清理的终端标签将永远无法从前端移除。
- **修复方向**：
  1. 在 `createWorkbenchStore` 增加全局 `storeGeneration`（`reset()` 时递增并清理 `fileHistorySeqByProject`）守卫所有异步更新；
  2. 为每项目增加 `vcsRefreshSeqByProject`（`refreshVcs` 与 `refreshVcsStatusSilently` 共享递增序列）与 `docOpenSeqByProject`（过期 `openFilePreview`/`openDiffTab` 不抢占 `activeTabId`）；
  3. `closeTerminal` 对“已关闭/不存在”类错误容错降级并确保本地标签移除；补充并发竞态回归单测。
- **修复记录**：`R1.F2` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/stores/workbenchStore.ts`（引入全局 `storeGeneration` 并在 `reset()` 递增清理全量序号 Map；`refreshVcs`/`refreshVcsStatusSilently` 共享 `vcsRefreshSeqByProject`；`openFilePreview`/`openDiffTab`/`setActiveTab`/`openCommitFileDiffTab` 共享 `docOpenSeqByProject`；`closeTerminal` 对“不存在/已关闭/已退出”容错降级移除孤儿标签并保留策略拒绝抛错）；回归测试：`tests/r1-f2-renderer-shell-transport-stores-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `workbenchStore.ts:612-627,1011-1171,1438-1532,1872-1911` 完整覆盖 `storeGeneration`、`vcsRefreshSeqByProject`、`docOpenSeqByProject` 竞态守卫与孤儿终端清理降级（策略拒绝继续抛错）；回归单测通过。

### RV-052：[P1-Core][D4] `transportRegistry` 监听广播无异常隔离，且 `ElectronIpcTransport` 桌面网关 Socket 桥接存在关闭竞态与非法状态码风险

- **位置**：`src/renderer/transport/transportRegistry.ts:37-55, 75-77, 91-95, 110-114, 129-133`; `src/renderer/transport/ElectronIpcTransport.ts:468-510`
- **触发条件**：
  1. 任意 `sessionListeners`/`terminalListeners`/`desktopListeners`/`changeListeners` 回调抛出同步异常；
  2. 桌面端 Remote Host 经 `createDesktopGatewaySocket` 发起连接后立即调用 `close()`，或 `remoteSocketSend` 失败触发 `fail()`；
  3. `pairDesktopGateway` 收到主进程返回的异常 `result.status`（如 `0` 或超 `200..599` 范围）。
- **实际后果与源码证据**：
  - `transportRegistry.ts:38-40, 45-47, 52-54, 75-77, 92-94, 111-113, 130-132` 遍历监听 `Set` 时无快照复制与 `try/catch` 隔离，单点订阅异常会阻断后续全部订阅者的会话/终端/桌面事件投递。
  - `ElectronIpcTransport.ts:486-503`：`close()` 置 `readyState = 2` 后若迟到 `'open'` 事件到达（L498），未检查 `readyState >= 2`，直接覆盖回 `readyState = 1` 并回调 `socket.onopen`；`remoteSocketSend` 失败进入 `fail()`（L489-495）仅取消本地监听而未调用 `remoteSocketClose`，造成主进程 WebSocket 泄漏。
  - `ElectronIpcTransport.ts:507-510`：`pairDesktopGateway` 未校验 `result.status` 处于 `200..599` 且缺 `Content-Type: application/json`，非法状态码将导致 `new Response(...)` 直接抛出 `RangeError`。
- **修复方向**：
  1. 在 `transportRegistry.ts` 全部广播处改用 `[...set]` 快照并逐项 `try/catch` 隔离；
  2. `createDesktopGatewaySocket` 在 `readyState >= 2` 时忽略 `'open'`/`'message'`，`close()` 增加幂等保护，`fail()` 主动异步调用 `remoteSocketClose` 释放主进程连接；
  3. `pairDesktopGateway` 校验并钳制 HTTP 状态码（非法值降级 `502`）并附带 `Content-Type: application/json`；补充回归单测。
- **修复记录**：`R1.F2` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/transport/transportRegistry.ts`（统一 `notifyListeners` 快照 + `try/catch` 隔离全部广播）、`src/renderer/transport/ElectronIpcTransport.ts`（`createDesktopGatewaySocket` 关闭后忽略延迟 `open`/`message`、`close()` 幂等、`fail()` 主动调 `remoteSocketClose` 释放主进程连接；`pairDesktopGateway` 钳制非法 status 至 `502` 并设 `Content-Type: application/json`）；回归测试：`tests/r1-f2-renderer-shell-transport-stores-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `transportRegistry.ts:28-39,48-138` 全部广播经快照 + `try/catch` 隔离；`ElectronIpcTransport.ts:483-560` 杜绝已关闭桌面 socket 复活、失败主动释放主进程连接并钳制非法 HTTP 状态码至 `502`；回归单测通过。

### RV-053：[P1-Core][D1] `resolveWorkbenchSubTabAction` 忽略入参 `targetInWorkbenchOrBody` 且 `tabClose`/`tabIndex` 缺输入焦点隔离，对话区按 `Ctrl+W` 误关右侧 Diff 标签

- **位置**：`src/renderer/utils/workbenchShortcuts.ts:32, 48, 63-86`（调用方：`src/renderer/components/RightWorkbench.tsx:2219-2254`、`src/renderer/components/TerminalPanel.tsx:995-1059`）
- **触发条件**：右侧工作台展开并打开任意 Diff/预览标签（或终端多标签）时，焦点位于左侧栏搜索框、`PromptComposer` 对话输入框或侧聊输入框（`targetInWorkbenchOrBody === false` 且 `targetInEditable === true`），用户按下 `Ctrl+W`（`tabClose`）、`Ctrl+Alt+1..9`（`tabIndex`）或 `Ctrl+Tab`。
- **实际后果与源码证据**：
  - `workbenchShortcuts.ts:32, 48` 在 `WorkbenchSubTabShortcutInput` 中声明并解构了 `targetInWorkbenchOrBody`，但函数体 L50-86 从未引用该字段。
  - L73-84 对 `tabIndex` 与 `tabClose` 均未检查 `targetInWorkbenchOrBody` 与 `inNonTerminalEditable`；`RightWorkbench.tsx:2197-2254` 将 `keydown` 挂在 `window` 上，在对话区按 `Ctrl+W` 直接关闭右侧 Diff/预览标签；`TerminalPanel.tsx:1001-1059` 先调用 `resolveWorkbenchSubTabAction` 才在 L1059 检查 `if (!targetInTerminal && !targetInWorkbenchOrBody) return`，焦点在工作台外时也会越界切终端标签。
- **修复方向**：
  1. 在 `resolveWorkbenchSubTabAction` 中强制校验作用域（`tabClose` 及工作台子标签切换在非工作台可编辑区或 `!targetInWorkbenchOrBody` 时拦截，避免误关/误切 Diff 与终端标签）；
  2. 补充 `workbenchShortcuts.ts` 针对 `targetInWorkbenchOrBody: false` 与 `targetInEditable: true` 的回归单测。
- **修复记录**：`R1.F2` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/utils/workbenchShortcuts.ts`（`resolveWorkbenchSubTabAction` 强制校验 `!targetInWorkbenchOrBody && !targetInTerminal` 作用域守卫，并在 `inNonTerminalEditable` 拦截 `tab-index` 与 `tab-close`）；回归测试：`tests/r1-f2-renderer-shell-transport-stores-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `workbenchShortcuts.ts:62-92` 及调用方 `RightWorkbench.tsx:2318-2358`、`TerminalPanel.tsx:1026-1070` 作用域判定与可编辑输入隔离闭环，对话区/左栏按 `Ctrl+W`/`Ctrl+Tab`/`Ctrl+Alt+1` 不再误伤工作台标签；回归单测与 `tests/shortcuts-and-native-terminal.test.ts` 全绿。

### RV-054：[P1-NonCore][D4] `useComposerCatalog` 切换引擎或项目时残留旧目录，且单次 `refresh()` 后缓存永久失效

- **位置**：`src/renderer/hooks/useComposerCatalog.ts:20-61`
- **触发条件**：保持挂载的 `PromptComposer` 或 `HomeStage` 切换 `engine` 或 `projectId`，且新 `key` 未命中 `catalogCache`（或用户此前点过一次刷新导致 `refreshTick > 0`），在异步请求返回前或 IPC 失败期间打开 `/` / `$` / `@` 补全面板。
- **实际后果与源码证据**：
  - `useComposerCatalog.ts:33-36` 仅在 `cached && refreshTick === 0` 时更新 `catalog`，未命中缓存时未清空旧 `catalog`，导致切换引擎/项目后请求返回前（或失败后）持续展示上一个引擎的斜杠命令/Skill 或上一个项目的规则列表。
  - L25-29 `refreshTick` 只增不减且切换 `key` 不重置，导致单次手动刷新后后续所有切换都绕过缓存并强制传 `refresh: true`。
- **修复方向**：
  - 切换 `key` 时立即同步更新为 `catalogCache.get(key) ?? null`，用独立 ref 标记单次手动刷新而不污染后续切换；导出 `clearComposerCatalogCache()` 并设 LRU 上限。
- **修复记录**：`R1.F2` 已顺手修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/hooks/useComposerCatalog.ts`（切换 key 立即同步缓存或清 `null`、`handledRefreshTickRef` 保证单次 `refresh()` 复位、导出 `clearComposerCatalogCache()` 含 `catalogCacheEpoch` 跨代防回写与 32 条 LRU 上限）；回归测试：`tests/r1-f2-renderer-shell-transport-stores-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `useComposerCatalog.ts:6-105` 切 key 同步清空未命中旧目录、单次 `refresh()` 自动复位、32 条 LRU 上限与 `catalogCacheEpoch` 跨主机防污染完备；回归单测通过。

### RV-055：[P1-NonCore][D7] `copyImageToClipboard` / `convertDataUrlToPng` 中 `atob()` 缺异常保护，畸形 Base64 Data URL 触发未捕获 Rejection

- **位置**：`src/renderer/utils/clipboard.ts:78-88, 112-158`
- **触发条件**：向 `copyImageToClipboard(dataUrl)` 传入前缀匹配 `/^data:image\/[a-z0-9.+-]+;base64,/i` 但 Base64 载荷损坏或含非法字符的字符串。
- **实际后果与源码证据**：
  - `clipboard.ts:82` `dataUrlToBlob` 直接调用 `atob(match[2]!)` 无 `try/catch`；`convertDataUrlToPng` 的 PNG 快路径（L115-116）在 `try` 之外，且 `catch` 块（L155-157）中再次调用了未保护的 `dataUrlToBlob`。调用方均按 `Promise<boolean>` 消费而未捕获异常，将产生未处理 `InvalidCharacterError` Rejection。
- **修复方向**：
  - 在 `dataUrlToBlob` 中以 `try/catch` 包裹 `atob()`，异常返回 `null`，`copyImageToClipboard` 遇空 Blob 返回 `false`；补充畸形 Base64 单测。
- **修复记录**：`R1.F2` 已顺手修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/utils/clipboard.ts`（`dataUrlToBlob` 以 `try/catch` 包裹 `atob()` 异常返回 `null`，`copyImageToClipboard` 遇 `!pngBlob` 直接返回 `false`）；回归测试：`tests/r1-f2-renderer-shell-transport-stores-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `clipboard.ts:78-93,189-192` 对畸形 Base64 PNG/非 PNG Data URL 均安全返回 `false` 无未处理拒绝；回归单测通过。

### RV-056：[P2][D7] 左栏交互细节：已暂缓会话内联编辑无宿主输入框、跨项目批量移动禁用「未分组」与置顶分组跨区拖拽弹回

- **位置**：`src/renderer/components/LeftSidebar.tsx:963-1031, 2049-2056, 4155-4159, 4573-4625`; `src/renderer/utils/leftSidebarHelpers.ts:516-556`
- **触发条件**：
  1. 在左栏底部「已暂缓」列表右键点击会话并选择「重命名会话」或「编辑标签」；
  2. 跨多个项目多选会话后打开批量移动抽屉或右键「批量移至对话分组」；
  3. 拖拽未置顶分组至置顶分组之间（或反向跨区拖拽）。
- **实际后果与源码证据**：
  - `LeftSidebar.tsx:4158` 对已暂缓项传 `source='tree'`，但已暂缓会话未在项目树渲染，导致 `inlineEdit` 状态无输入框可呈现并阻塞 Esc 退出多选；
  - `LeftSidebar.tsx:4573-4575` 与 `2053` 在 `batchMoveTargets.hint`（文案承诺“仅支持移回「未分组」”）为真时隐藏/禁用了「未分组」操作；
  - `leftSidebarHelpers.ts:516-556` 允许置顶与未置顶分组跨区改 `sortOrder`，但渲染按 `pinned` 硬分段导致松手弹回。
- **修复方向**：已暂缓项支持内联编辑或先禁用内联编辑菜单项；跨项目多选保留「未分组」按钮可用；约束置顶/未置顶分组仅同区内拖拽重排。
- **修复记录**：`deferred-p2`（交互细节打磨，不阻断发版）。
- **独立复审结论**：—

### RV-057：[P2][D7] 壳层与原语次级交互卫生汇总（`ContextMenuHost`、`ConfirmDialogHost`、`modalEscapeStack`、`GlobalSessionSearchModal`、`HomeStage`、`DetachedWorkbenchShell`、`markdownLink`、`useSessionComposer`、`clipboard`）

- **位置**：`src/renderer/components/{ContextMenuHost,ConfirmDialogHost,GlobalSessionSearchModal,HomeStage,DetachedWorkbenchShell}.tsx`; `src/renderer/utils/{modalEscapeStack,globalSearchStore,clipboard,workbenchShortcuts}.ts`; `src/renderer/hooks/{markdownLink,useSessionComposer}.ts`
- **触发条件与源码证据**：
  1. `ContextMenuHost.tsx:52-63, 217-222`：子菜单按 `ArrowLeft` 关闭未回焦 `menuRef`，直接切换新菜单首帧短暂残留旧 `openSubmenuIndex`；
  2. `ConfirmDialogHost.tsx:14-16`：队列连播带复选框弹窗时 `checkboxChecked` 经 `useEffect` 延迟一帧重置；
  3. `modalEscapeStack.ts:47, 61`：缺 `keyCode === 229` IME 守卫且冒泡注册晚于早挂载 `window` 监听；
  4. `GlobalSessionSearchModal.tsx:166-191, 326-339` & `globalSearchStore.ts:216-226`：切换筛选条件后 150ms 防抖期内按 Enter 仅核对 `query` 可能跳旧筛选结果；`closeModal` 未重置 `initialQuery`；
  5. `HomeStage.tsx:396-420, 594-616, 634-651`：退出 `@` 未递增 `atReqSeqRef`，`addQuickImageFiles` 缺 `reader.onerror`/`try/catch`，`handleFolderDrop` 缺并发 `addingPath` 锁；
  6. `DetachedWorkbenchShell.tsx:42-46, 142-239`：目标项目被删且存在其他项目时因 `workspaceStoreFactory` 自动回退首项目使空态不可达，720px 最小宽含待发批注时标题栏略拥挤；
  7. `markdownLink.ts:39-41`：空 `href=""` 未 `preventDefault()`（浏览器 PWA 模式可能刷新页面）；
  8. `useSessionComposer.ts:77-88, 146-166`：已删会话草稿/暂存图 Base64 未回收，`setDraft` 更新器内调度持久化副作用；
  9. `clipboard.ts:362-374` `decodeSimpleHtmlEntities` 先解 `&amp;` 致字面 `&amp;lt;` 二次反转义失真；`workbenchShortcuts.ts` 未用 `matchesPortableShortcutEvent` 致 macOS `Cmd` 便携快捷键不一致。
- **修复方向**：发布后或收口余量阶段按需逐项精修。
- **修复记录**：`deferred-p2`（低频边角工程卫生汇总，不阻断发版）。
- **独立复审结论**：—

### RV-058：[P1-Core][D4] `chatStoreFactory` 多处异步动作缺跨主机 `generation` 守卫，`loadSession` 与 `turn.steered`/回卷竞态覆写，且 `applySnapshotSync` 漏重置 `compactingBySession`

- **位置**：`src/renderer/utils/chatStoreFactory.ts:444-460, 570, 618-699, 985, 1023-1068, 1132-1261`
- **触发条件**：
  1. 在 `respondApproval` / `respondUserInput` / `abortTurn` / `forceStopSession` / `resumeSession`（或 `setMode`）异步返回前切换远程主机触发 `reset()`；
  2. `loadSession(sessionId)` 飞行途中收到 `turn.steered` 事件或用户发起带 `rewindFromMessageId`/`retryMessageId` 的 `sendPrompt`；
  3. 宿主机在 `/compact` 执行中途重启并下发 `applySnapshotSync`，或调用方传入 `workspace: undefined`；
  4. `abortTurn` 结束含挂起审批的回合，或 `messagesRewound`/`error`/`forceStopSession` 清理审批时并发返回旧 `loadSession`。
- **实际后果与源码证据**：
  - `chatStoreFactory.ts:1132-1261`：与已守卫 `generation` 的 `loadSession`/`sendPrompt`/`triggerCompact`/`setMessageFeedback` 不同，`setMode`/`respondApproval`/`respondUserInput`/`abortTurn`/`forceStopSession`/`resumeSession` 均未在 `await` 后核对 `request === generation`，切主机后旧请求的 resolve/reject 会将旧主机模型/审批/报错写入新主机 Store 并触发 `refreshWorkspace()`。
  - `chatStoreFactory.ts:361-394, 618-699, 1023-1068`：`turn.steered` 推入的冻结助手消息与 `steeredMsg` 非 `optimistic-user-` 前缀，且 `sendPrompt` 回卷历史未递增 `loadSeqBySession` 或消息版本，迟到的旧 `loadSession` 返回后会静默抹除刚推进的 Steer 消息或复活已回卷历史。
  - `chatStoreFactory.ts:445-523`：`applySnapshotSync` 仅校验 `workspace === null` 未校验 `!workspace`（`undefined` 时误将运行中会话置 `sendingBySession: false`），且未重置 `compactingBySession[sessionId]: false`（主机重启后将永久卡死 `L1264` 拦截后续 `/compact`）。
  - `chatStoreFactory.ts:570, 985, 1060, 1175-1185, 1200`：`abortTurn` 未清空 `approvalsBySession[sessionId]`，且其余清审批分支未递增 `approvalVersions`，飞行中 `loadSession` 可把已失效审批回写。
- **修复方向**：
  1. 为 `setMode`/`respondApproval`/`respondUserInput`/`abortTurn`/`forceStopSession`/`resumeSession` 统一增加 `const request = generation` 守卫（覆盖 `try`/`catch`）；
  2. 引入 `messageVersionBySession`（在 `turn.steered` 与 `sendPrompt` rewind/retry 时递增），在 `loadSession` 发现落后时保留领先变更或触发重新拉取；所有清理 `approvalsBySession` 分支与 `applySnapshotSync` 均递增 `approvalVersions`，并在 `abortTurn` 清空挂起审批；
  3. `applySnapshotSync` 改为 `if (!messages || !runtime || !workspace) return` 并同步重置 `compactingBySession[sessionId]: false`；补充并发/跨主机/快照同步回归单测。
- **修复记录**：`R1.F2b` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/utils/chatStoreFactory.ts`（为 `setMode`/`respondApproval`/`respondUserInput`/`abortTurn`/`forceStopSession`/`resumeSession` 统一补齐 `generation` 跨主机守卫；新增 `messageVersions` 防慢 `loadSession` 覆写 `turn.steered` 或复活回卷历史；全量清审批路径与 `applySnapshotSync`/`abortTurn` 递增 `approvalVersions` 并在 `abortTurn` 清空挂起审批；`applySnapshotSync` 严格校验 `!workspace` 并复位 `compactingBySession[sessionId]: false`）；回归测试：`tests/r1-f2b-renderer-chat-composer-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `chatStoreFactory.ts:521-699,738-749,844,1210-1215,1329-1475` 6 个异步动作 `try`/`catch` 均受 `generation` 守卫，`messageVersions` 与 `approvalVersions` 覆盖 `turn.steered`/回卷/中止/快照同步全部竞态窗口，`applySnapshotSync` 严守 `!workspace` 并重置 `compactingBySession`；回归单测通过。

### RV-059：[P1-Core][D1] 非致命 `error` 事件终止回合后残留 `streamingBySession` 致 UI 永久旋转，且 `ChatPane` 重试分支硬编码错误乐观前缀 `'__optimistic_user__'`

- **位置**：`src/renderer/utils/chatStoreFactory.ts:44, 966-1000`; `src/renderer/components/ChatPane.tsx:3355-3366, 5745, 7377-7383`
- **触发条件**：
  1. 回合流式输出中途收到非崩溃型 `event.type === 'error'`（`fatal === false`、无 `recoverable: true`、`code` 为 `'rate-limit'`/`'context-window'`/`'safety-policy'`/`'unknown'` 等）；
  2. 末尾为尚未替换 ID 的乐观用户消息时点击重试（`handleRetryLastUserMessage`）。
- **实际后果与源码证据**：
  - `chatStoreFactory.ts:968-983`：`isRecoverableCrash` 为 `false` 时，L978 已将 `sendingBySession[sessionId]` 置为 `false`，但 L981-983 保留了 `streamingBySession[sessionId]` 且未 `loadSession` 落盘收敛。`ChatPane.tsx:7377-7383` 只要 `streaming` 为真即渲染 `<div className="msg-article-assistant streaming">` 与持续旋转的 `<Loader2 className="spin" />`，同时 `ChatPane.tsx:3358` 的 `!streaming` 门控会永久隐藏未回答重试卡片。
  - `chatStoreFactory.ts:44` 定义 `OPTIMISTIC_USER_PREFIX = 'optimistic-user-'`，而 `ChatPane.tsx:5745` 误写为 `targetMsg.id.startsWith('__optimistic_user__')`，导致该分支永不命中，重试时直接将前端临时 ID 作为 `retryMessageId` 传给后端（无法原地替换并造成用户消息重复）。
- **修复方向**：
  1. 在 `chatStoreFactory.ts:case 'error'` 终止回合时统一清理 `streamingBySession[sessionId]: undefined` 并按需安全调用 `loadSession(sessionId).catch(() => undefined)`；
  2. 导出 `OPTIMISTIC_USER_PREFIX` 常量并在 `ChatPane.tsx:5745` 复用，补充对应单测。
- **修复记录**：`R1.F2b` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/utils/chatStoreFactory.ts`（导出 `OPTIMISTIC_USER_PREFIX`；`case 'error'` 终止回合时统一清理 `streamingBySession[sessionId]`、对非致命错误保留 `localSendErrorBySession` 以免落盘收敛清空错误条并安全触发 `loadSession`）、`src/renderer/components/ChatPane.tsx`（复用 `OPTIMISTIC_USER_PREFIX` 消除 `'__optimistic_user__'` 错误字面量）；回归测试：`tests/r1-f2b-renderer-chat-composer-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `chatStoreFactory.ts:1148-1187` 统一清空 `streamingBySession` 并借 `localSendErrorBySession` 在收敛加载后保留错误提示，`ChatPane.tsx:5955` 直接复用导出常量 `OPTIMISTIC_USER_PREFIX`；回归单测通过。

### RV-060：[P1-Core][D2] `safeMarkdown.ts` `isSafeHref` 采用黑名单而非协议白名单，放行危险外部 Scheme、单斜杠 `file:` 与 `/\`/`\/` 变体

- **位置**：`src/renderer/utils/safeMarkdown.ts:342-379, 828-852`（联动 `src/renderer/mobile/MobileChatTab.tsx:155, 624, 628`）
- **触发条件**：LLM 回复、外部仓库文档或交接包 Markdown 中包含 `[x](file:/C:/...)`、`[x](/\evil.com)`、`[x](\/evil.com)` 或非黑名单外部 URI Scheme（如 `ms-msdt:...`、`search-ms:...`、`smb://...`），在移动端 PWA（脱离 Electron 主进程拦截）或经中键/原生拖拽触发链接。
- **实际后果与源码证据**：
  - `safeMarkdown.ts:347-368` 仅拦截 6 个显式前缀（`javascript:`/`vbscript:`/`data:`/`blob:`/`about:`/`chrome:`）以及 `\\\\`、`//`、`file://`（非本地根）；
  - `file:/C:/...` 不以 `file://` 开头绕过 L363；`/\evil.com` 与 `\/evil.com` 绕过 L361-362（WHATWG URL 解析器均视为网络路径 `//evil.com`）；其余外部协议（`ms-msdt:`、`search-ms:`、`smb:` 等）直接进入 `<a href="...">`。`MobileChatTab.tsx:155, 624, 628` 在浏览器环境直接渲染该 HTML，缺少 Electron 主进程兜底。
- **修复方向**：
  - 将 `isSafeHref` 改造为**严格协议白名单**：仅放行 `http://`、`https://`、`mailto:`、`#anchor`、规范本地 `file:///`（含 `file://localhost/` 且首字符非 `/`/`\`）、Windows 盘符路径（`/^[a-zA-Z]:[\\/]/`）及无 scheme 的工作区相对路径；显式拒绝单斜杠 `file:`、`/\`、`\/` 及任何其他 `scheme:` 前缀，并补充单测矩阵。
- **修复记录**：`R1.F2b` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/utils/safeMarkdown.ts`（将 `isSafeHref` 改造并导出为严格协议白名单，仅放行 `http://`/`https://`/`mailto:`/`#anchor`/规范本地 `file:///` 与 `file://localhost/`/Windows 盘符路径/无 scheme 工作区相对路径，拒绝单斜杠 `file:`、`/\`/`\/`/`//`/`\\` 及一切非白名单 `scheme:`；`resolveInlineCodeFileRef` 对裸 `file:line` 补 `./` 规避浏览器误解析为协议）；回归测试：`tests/r1-f2b-renderer-chat-composer-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `safeMarkdown.ts:342-415,758-785` 严格执行协议白名单并对 HTML 实体解码 + URI 解码二次校验（拦截 `file:/`、`file:///%5c%5c`、`/\`、`\/`、`ms-msdt:`、`smb:` 等），同时 `resolveInlineCodeFileRef` 正常兼容裸 `file:line`；回归单测通过。

### RV-061：[P1-Core][D1] 追问队列插队中断窗口过早释放且超时静默放行，失败回滚复活已删会话，且 `lastSeqBySession` 缺主机重启/切主机重置

- **位置**：`src/renderer/utils/followUpQueueStore.ts:822-868, 919-926, 956-970, 1003-1065`; `src/renderer/components/ChatPane.tsx:2794-2813`
- **触发条件**：
  1. 会话运行中且队列有 `>= 2` 条待发项时点击插队发送（`interruptAndSendItem`），底层中止耗时超过 25ms（或超过 500ms）；
  2. `drainNextOnce` / `interruptAndSendItem` 异步执行期间用户删除该会话，随后请求失败或异常；
  3. 宿主机重启（`hostEpochId` 变更，事件 `seq` 从 `1` 重新计数）或切换远程主机后，继续使用追问队列。
- **实际后果与源码证据**：
  - `followUpQueueStore.ts:859-868, 1023-1033`：`abortTurn` 返回后 `chatStoreFactory.ts:1178` 立即将 `sendingBySession` 置 `false`，`waitUntilIdle` 仅等 1 个 `waitStep()`（25ms）即返回（超时未闲也在 L867 静默继续），L1030 随即移出 `priorityInterruptingSessions`。迟到的旧回合 `turn.completed(stopReason: 'aborted')` 落入 L967 误暂停剩余队列；超时未闲则直接新旧回合重叠。
  - `followUpQueueStore.ts:832-835, 841-847, 1035-1038, 1044-1048`：失败/异常回滚前未复检 `deps.hasSession(sessionId)`，将已删除会话重新 `prependItem`/`pauseSession` 写回内存与 `localStorage`。
  - `followUpQueueStore.ts:922-926, 1061-1065` 与 `ChatPane.tsx:2794-2813`：`FollowUpDrainController` 的 `lastSeqBySession` 在主机重启/快照同步或切主机时从不重置（且 `resetSessionTracking` 漏清 `observedCompactingSessions`），事件 `seq <= prevSeq` 被全部静默丢弃，导致后续自动出队与遇错/遇审批自动暂停彻底瘫痪。
- **修复方向**：
  1. `waitUntilIdle` 超时返回 `false` 走失败回滚而非静默发送；将插队屏蔽窗口延续至旧回合 `turn.completed` 消费或 `dispatchQueuedItem` 完成后释放；
  2. 两处回滚与 `interruptAndSendItem` 跨 `await` 后均校验 `deps.hasSession?.(sessionId) !== false`；
  3. 为控制器增加 `resetAll()` 与 `resetSessionTracking` 清理 `observedCompactingSessions`，并在 `ChatPane` 传输切换/快照同步时重置对应 `lastSeqBySession`；补充回归单测。
- **修复记录**：`R1.F2b` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/utils/followUpQueueStore.ts`（`waitUntilIdle` 返回收敛布尔、超时走失败回滚不重叠双发；新增 `pendingPriorityAbortSessions` 将插队屏蔽窗口延续至旧回合 `turn.completed(aborted)` 消费或新 `turn.started` 到达；跨 `await` 与失败回滚均校验 `hasSession` 防复活已删会话；`resetSessionTracking` 补清 `observedCompactingSessions` 并新增 `resetAll()`）、`src/renderer/components/ChatPane.tsx`（接入 `subscribeTransportChange` 调 `resetAll()` 与 `subscribeSnapshotSync` 调 `resetSessionTracking()`）；回归测试：`tests/r1-f2b-renderer-chat-composer-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `followUpQueueStore.ts:865-909,970-1158` 与 `ChatPane.tsx:2893-2926` 完整闭环超时回滚、迟到 `aborted` 屏蔽、删会话防复活与切传输/快照同步重置 seq；回归单测与 `tests/p7-followup-queue.test.ts` 全绿。

### RV-062：[P1-Core][D1] 「压缩并发送」键盘路径漏检锁且跨会话串读状态；`@`/`/`/`$` 补全浮层缺 `Esc` 关闭与修饰键隔离并死锁运行中 `/compact`

- **位置**：`src/renderer/components/PromptComposer.tsx:1085-1092, 1320-1336, 1502-1510, 1713-1754, 1838-1977`; `src/renderer/components/ChatPane.tsx:5016-5155, 5164-5226`
- **触发条件**：
  1. 点击「压缩并发送」后，在压缩完成到 `sendPrompt` 置 `sendingBySession` 间隙按 `Enter`/`Ctrl+Enter`/`Ctrl+Shift+Enter`，或压缩等待期间切换到会话 B；
  2. 在输入框打开 `@`/`/`/`$` 补全浮层时按 `Esc`、`Shift+Enter`、`Ctrl+Enter`/`Ctrl+Shift+Enter`，或在生成中键入 `/compact`/`/switch` 按 `Enter` 尝试入队。
- **实际后果与源码证据**：
  - `PromptComposer.tsx:1850, 1880-1925, 1928-1976`：`canSend`（L2161）已包含 `!isCompactAndSending`，但 `handleKeyDown` 三条发送分支均漏检 `isCompactAndSending`，且 `ChatPane.tsx:5036-5042` `executeSend` 未检 `compactAndSendingRef.current`，间隙按回车会触发重复双发。
  - `ChatPane.tsx:5040, 5047, 5051, 5074, 5198-5219`：压缩等待期间切至会话 B 后，`executeSend` 读取的是会话 B 的 `stagingCount`（误中止 A 的发送）、会话 B 的 `activeCollaborationMode`（将 B 的协作前缀注入 A）及会话 B 的 `messages`；若会话 A 已被删，L5199 仍回退 `capturedSession` 发送；失败提示 `showChatNotice` 泄漏至 B。
  - `PromptComposer.tsx:1086-1092, 1716, 1741-1753`：`activeToken` 浮层未处理 `Escape` 无法关闭；`Enter`/`Tab` 未检查 `!e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey` 劫持换行与快捷键；运行中 `/compact`/`/switch` 被置 `disabled: true`（L1327, 1335），按 `Enter` 被 `e.preventDefault()` 吞掉既不关浮层也不入队。
- **修复方向**：
  1. `PromptComposer.handleKeyDown` 统一拦截 `isCompactAndSending`，`ChatPane.handleCompactAndSend` 捕获会话 A 的 `collaborationMode`、在 `executeSend` 内严格按 `sessionId` 取状态且在 `triggerCompact` 返回后确认会话仍存在，跨会话不触发 `isNearBottomRef`/`showChatNotice`；
  2. 为 `activeToken` 补充 `Escape` 关闭逻辑，限制补全 `Enter`/`Tab` 仅无修饰键生效，当 `/` 浮层全项禁用且处于可入队态时允许 `Enter` 关闭浮层并走入队路径；补充单测。
- **修复记录**：`R1.F2b` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/components/PromptComposer.tsx`（3 条键盘发送分支均拦截 `isCompactAndSending`；`@`/`/`/`$` 补全 `Enter`/`Tab`/`Arrow` 严格校验无修饰键 `hasNoModifiers`；运行/压缩态 `/` 浮层全禁用且命中 `parseQueuedSlashCommand` 时放行 `Enter` 关闭浮层并走入队路径；注：经核查既有 Chromium E2E 守卫 `tests/fixtures/round1/main.cjs:73-82` 及提交 `06d0069`，`@` 存在期间 `Esc` 不关闭补全浮层属明确保留的产品契约，已完整保留未改动）、`src/renderer/components/ChatPane.tsx` + `src/renderer/hooks/useSessionComposer.ts`（`executeSend` 补 `compactAndSendingRef.current` 锁并按目标 `sessionId` 读取 `stagingCountBySession`/`messagesBySession`/捕获的 `collaborationModeOverride`；`handleCompactAndSend` 校验目标会话仍存在不回退已删会话，跨会话不触发 `isNearBottomRef`/`showChatNotice`）；回归测试：`tests/r1-f2b-renderer-chat-composer-fixes.test.ts` + `tests/round1-browser.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `PromptComposer.tsx:1740-2035`、`ChatPane.tsx:5170-5399` 及 `tests/fixtures/round1/main.cjs:73-89`（确认 `@` 期 `Esc` 保留属既定 E2E 契约），压缩并发送防双发/按目标会话取状态、补全修饰键隔离与运行中 `/compact` 入队全部闭环；单测与 Chromium E2E 全绿。

### RV-063：[P1-Core][D1] `AgentQuestionDock` 受控折叠切换清空用户全部问题答案，提交返回 `true`/`void` 锁死按钮且静默吞错

- **位置**：`src/renderer/components/AgentQuestionDock.tsx:67-78, 224-256`（联动 `src/renderer/components/ChatPane.tsx:7963-7975`）
- **触发条件**：
  1. 在受控折叠模式（`ChatPane` 与 `MobileChatTab` 均传入 `collapsed`）下，用户已勾选部分问题或输入自定义回答后点击收起/展开或「自行输入」；
  2. `onSubmitAnswers`/`onSubmitStructuredAnswers` 返回 `true`/`undefined` 后组件未立即卸载，或抛出异常；
  3. Windows 中文/日文 IME 在自定义回答输入框按回车上屏候选词。
- **实际后果与源码证据**：
  - `AgentQuestionDock.tsx:67-78`：`useEffect` 依赖 `[messageId, controlledCollapsed]`，每次折叠状态变化均执行 `setActiveIndex(0)` 与 `setAnswersById({})`，将用户多题选择与文本输入静默清零。
  - `AgentQuestionDock.tsx:224-242`：仅在 `ok === false` 时复位 `setSubmitting(false)`（回调返回 `true`/`void` 时若未切 `messageId` 则按钮永久锁死在 `发送中…`），缺同步 `submittingRef` 防连击，且 `catch` 静默吞错无任何反馈。
  - `AgentQuestionDock.tsx:245`：仅检查 `e.nativeEvent.isComposing`，缺失 `composingRef` 与 `e.keyCode === 229` 守卫。
- **修复方向**：
  - 从重置 `answersById`/`activeIndex` 的 `useEffect` 依赖中移除 `controlledCollapsed`（仅随 `messageId` 重置）；`handleSubmit` 增加同步 `submittingRef`、在 `finally` 安全复位 `submitting` 并对异常透传错误提示；自定义输入框补齐 `composingRef` + `keyCode === 229` IME 守卫；补充单测。
- **修复记录**：`R1.F2b` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/components/AgentQuestionDock.tsx`（移除重置效应对 `controlledCollapsed` 的依赖仅随 `messageId` 重置；新增 `submittingRef` 同步防连击锁、`mountedRef` 保护、`finally` 恒定复位 `submitting` 与 `pushToast` 异常提示；自定义输入补齐 `composingRef` + `keyCode === 229` IME 守卫）；回归测试：`tests/r1-f2b-renderer-chat-composer-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `AgentQuestionDock.tsx:58-92,234-268,501-510` 受控折叠不再清空答案、同步防重入锁与 `finally` 复位完备、异常可见反馈且 IME 守卫完整；回归单测通过。

### RV-064：[P1-Core][D4] `SideChatDrawer` 复用实例切会话状态污染与建会话竞态，`sideChatStore` 登出漏清且 4 类输入持久化键切主机互删

- **位置**：`src/renderer/components/SideChatDrawer.tsx:139-140, 201-206, 263-302, 333-446, 475-495`; `src/renderer/components/ChatPane.tsx:2825-2830, 8116`; `src/renderer/utils/sideChatStore.ts:17, 280-306, 545-569, 577-579`
- **触发条件**：
  1. `ChatPane.tsx:8116` 未传 `key={activeSession.id}`，会话 A 正在创建侧聊（`creatingSession`）或报错（`localError`）或拖拽调宽（`resizing`）时切换主会话至会话 B；
  2. 连按 `Enter`/双击快捷提示词发起 `sendSideMessage`，或在 `forkSessionFromMessage`/`createSession` 耗时期间点击「开启新的侧边提问」（`handleResetSideChat`）；
  3. 远程登出触发 `clearPersistedDrafts()`，或从本地主机切换到远程主机触发 `ChatPane.tsx:2825-2830` 的 `pruneSessions`/`pruneMissingSessions`。
- **实际后果与源码证据**：
  - `SideChatDrawer.tsx:139-140, 201-206` 的局部状态不随 `mainSession.id` 重置，会话 A 建连中/报错会禁用会话 B 输入框或将错误写入 B；`sendSideMessage`（L335）无同步 `ref` 锁同 tick 双击建出双份孤儿侧聊会话，且缺重置代际校验——在 `handleResetSideChat` 后迟到的创建响应仍执行 `bindSideSession`（L391）与 `sendPrompt`（L400）劫持已重置线程。
  - `sideChatStore.ts:577-579` `reset()` 不清 `SIDE_CHAT_THREADS_STORAGE_KEY` 且未接入 `subscribeDraftClear`，远程登出后刷新仍残留远端侧聊绑定；同时 `FOLLOW_UP_QUEUE_STORAGE_KEY`、`PROMPT_STASH_STORAGE_KEY`、`SIDE_CHAT_THREADS_STORAGE_KEY`、`DRAFT_STORAGE_KEY` 均无主机命名空间隔离，切至远程主机后 `ChatPane.tsx:2825-2830` 以远端 `sessions` 调用 `pruneSessions` 会永久擦除本机持久化的追问队列、暂存箱与侧聊绑定。
- **修复方向**：
  1. `SideChatDrawer` 按 `mainSession.id` 重置局部状态（含 `!isOpen` 时复位 `resizing`），为 `sendSideMessage` 引入同步 `sendingLockRef` 与 `threadEpochRef`（在 `handleResetSideChat`/切会话时递增并校验所有 `await` 后未过期）；
  2. `sideChatStore` 接入 `subscribeDraftClear` 并在 `reset()` 清理持久化；为 4 类输入 `localStorage` 键增加主机/profile 命名空间隔离（或在远程态禁用破坏本地持久化的全局 `pruneSessions`）；补充回归单测。
- **修复记录**：`R1.F2b` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/components/SideChatDrawer.tsx` + `src/renderer/components/ChatPane.tsx`（切 `mainSession.id` 重置局部态且 `!isOpen` 取消拖拽、`SideChatDrawer` 加 `key={activeSession.id}`；`sendSideMessage` 加同步 `sendingLockRef` 与 `threadEpochRef` 代际校验并在过期后清理孤儿侧聊会话）；`src/renderer/utils/composerHelpers.ts` + `src/renderer/utils/followUpQueueStore.ts` + `src/renderer/utils/promptStashStore.ts` + `src/renderer/utils/sideChatStore.ts` + `src/renderer/hooks/useSessionComposer.ts` + `src/renderer/utils/remoteHostStoreFactory.ts` + `src/renderer/stores/remoteHostStore.ts`（新增向后兼容的主机持久化命名空间 `resolveHostScopedStorageKey`/`setActiveHostStorageNamespace` 隔离 4 类输入 `localStorage` 键，切主机自动重载不互相覆盖删除；`sideChatStore.reset()` 清理持久化并接入 `subscribeDraftClear`）；回归测试：`tests/r1-f2b-renderer-chat-composer-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `SideChatDrawer.tsx:213-552`、`ChatPane.tsx:8333` 与 4 类输入持久化 Store 均已接入 `resolveHostScopedStorageKey`/`subscribeHostStorageNamespaceChange`/`subscribeDraftClear` 且切主机自动隔离重载（注：`clearPersistedDrafts()` 中 `PERSISTED_BUSINESS_STORAGE_KEYS` 键名拼写缺口归口在 `RV-088` 打回追踪）；回归单测通过。

### RV-065：[P1-Core][D1] `ChatPane` `Ctrl+F` 命中工具输出或 Checkpoint 摘要仍折叠不可见，全局搜索跳转与阅读锚点恢复存在竞态错位

- **位置**：`src/renderer/components/ChatPane.tsx:664-666, 833, 908-924, 1114-1144, 1453, 1597-1617, 3788-3856, 4160-4276`（联动 `src/renderer/hooks/useVirtualList.ts:438-497`）
- **触发条件**：
  1. 会话内按 `Ctrl+F` 搜索折叠态工具调用的 `outputPreview` 或 Checkpoint 折叠块的 `checkpoint.summaryMarkdown`；
  2. 从 `Ctrl+Shift+F` 全局搜索跳转到曾访问过（内存已有旧缓存）但后台已更新的会话；
  3. 在长会话 A 滚至某条消息内部偏移（`topOffsetPx > 1.5`），切去会话 B 再切回 A。
- **实际后果与源码证据**：
  - `ChatPane.tsx:4168-4177` 仅展开外层 `ToolCallsFold`，`ToolCallItemView`（L664-666, 833, 908-924）未获知搜索命中仍保持 `expanded=false`/`outputExpanded=false` 致输出 DOM 不存在；Checkpoint 使用非受控 `checkpointOpen`（L1453, 1610），命中时正文仍未挂载，违背 P8.6a「过程折叠保 `Ctrl+F` 可搜展开」契约。
  - `ChatPane.tsx:4205-4252`：`isHydrated` 仅在 `messages.length === 0` 或 `!resolved` 时阻塞，旧缓存命中即在 `loadSession` 完成前提前调用 `consumeGlobalSearchJump(targetNonce)`，新消息到达后跳转错位且无法重试。
  - `ChatPane.tsx:3805-3838`：`scrollToMessageIndex(targetIdx, 'start')` 启动最多 8 帧的 `calibrate` 循环（对齐偏移 `0`），而外部单帧 rAF 施加 `savedAnchor.topOffsetPx` 后立即清零 `programmaticScrollRef`，第 2 帧被 `calibrate` 拉回 `0` 并误覆写锚点。
- **修复方向**：
  1. 向 `ToolCallsFold`/`ToolCallItemView` 透传活跃搜索词或命中 `callId` 自动展开 `expanded` 与 `outputExpanded`，为 `ChatMessageCard` 的 Checkpoint 增加搜索命中自动展开；
  2. 全局搜索跳转在 `sessionHydratedForId !== activeSessionId` 时等待 `loadSession` 完成后再消费 nonce；
  3. 阅读锚点恢复改在 `scrollToMessageIndex(targetIdx, 'start', onSettled)` 的 `onSettled` 回调中应用 `savedAnchor.topOffsetPx` 并释放 `programmaticScrollRef`；补充单测。
- **修复记录**：`R1.F2b` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/components/ChatPane.tsx`（向 `ChatMessageCard`/`ToolCallsFold`/`ToolCallItemView` 透传 `activeSearchQuery`/`searchHighlightQuery`，命中工具参数/输出/审阅原因自动展开 `expanded` 与 `argsExpanded`/`outputExpanded`，命中 Checkpoint 自动展开 `checkpointOpen`；全局搜索跳转严格等待 `sessionHydratedForId === activeSessionId` 后再消费 `nonce`；阅读锚点恢复改在 `scrollToMessageIndex(targetIdx, 'start', onSettled)` 回调内施加 `savedAnchor.topOffsetPx` 并释放 `programmaticScrollRef`）；回归测试：`tests/r1-f2b-renderer-chat-composer-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `ChatPane.tsx:662-695,1483-1493,3936-3978,4345-4360,7564` 工具输出/Checkpoint 搜索自动展开、全局跳转水合门控与阅读锚点 `onSettled` 恢复三项闭环；回归单测通过。

### RV-066：[P1-Core][D4] 看门狗「强制中止」`handleAbortTurn` 缺异常兜底，审批批量拒绝与看门狗恢复/重试存在跨会话锁污染

- **位置**：`src/renderer/components/ChatPane.tsx:2405, 2863, 2872-2873, 4521-4633, 5601-5606, 5650-5788, 7174, 7505`
- **触发条件**：
  1. 看门狗横幅点击「强制中止」（L7505）时 `abortTurn` IPC 抛出异常；
  2. 在会话 A 触发「全部拒绝审批」（`handleDenyAllApprovals`）或看门狗「中止并恢复/重试」期间切换至会话 B（或快速双击）。
- **实际后果与源码证据**：
  - `ChatPane.tsx:5601-5606` 的 `handleAbortTurn` 及 L7505 `onClick={() => void handleAbortTurn()}` 均无 `try/catch`，传输异常时直接产生未捕获 Promise Rejection 且无错误反馈。
  - `denyingAllApprovals`（L2405）、`restartingStalledMode`（L2872）与 `retryingLastPrompt`（L2873）均为单一全局布尔状态，缺同步 `ref` 锁且在切会话时强制清零；会话 A 先结束会在 `finally` 解锁会话 B 的禁用态，且 `showChatNotice`/`isNearBottomRef` 串写至新会话；L5694-5695 与 L5760-5761 在 `await` 后仍读取旧闭包 `activeSession.mode/model`。
- **修复方向**：
  - 为 `handleAbortTurn` 补 `try/catch` 与错误提示；将 `denyingAllApprovals`/`restartingStalledMode`/`retryingLastPrompt` 改为按 `sessionId` 维护的状态 + `ref` 锁，移除切会话强清逻辑，异步完成后从 store 读取最新 session 并在 `activeSessionIdRef.current === sessionId` 时再操作提示/滚底。
- **修复记录**：`R1.F2b` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/components/ChatPane.tsx`（为 `handleAbortTurn` 补 `try/catch` 与错误反馈；将 `denyingAllApprovals`/`restartingStalledMode`/`retryingLastPrompt` 重构为按 `sessionId` 维护的状态 Map + 同步 `ref` 锁并移除切会话强清逻辑；异步完成后从 store 读取最新 session 并在 `activeSessionIdRef.current === sessionId` 时再触发 `showChatNotice`/`isNearBottomRef`）；回归测试：`tests/r1-f2b-renderer-chat-composer-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `ChatPane.tsx:4743-4780,5774-5995` 已补全 `handleAbortTurn` 异常捕获，审批批量拒绝与看门狗恢复/重试全面按 `sessionId` 隔离并读取最新会话态；回归单测通过。

### RV-067：[P1-Core][D5] `chatStoreFactory` 会话缓存与 `attachmentPreviewCache` 缺清理/字节上限及清空代际守卫，长程运行持续涨内存

- **位置**：`src/renderer/utils/chatStoreFactory.ts:224-255`; `src/renderer/utils/attachmentPreviewCache.ts:9-13, 19-29, 72-101`
- **触发条件**：长期运行桌面端浏览/删除大量历史会话，或跨会话加载多张接近 20MB 的图片附件，或在预览加载在途时触发清缓存/切主机。
- **实际后果与源码证据**：
  - `chatStoreFactory.ts:224-255` 维护 20+ 个 `*BySession` 记录（含每条完整 `ChatMessage[]` 与最高 32KB 的 `outputPreview`）及 5 个闭包 `Map`/`Set`，全接口仅提供全清 `reset()`，无删会话逐项清理（`evictSession`）或非活跃会话消息 LRU 淘汰，长期使用内存单调增长。
  - `attachmentPreviewCache.ts:9-29, 72-101` 仅限条数 `120` 无字节上限（单张 20MB 原图 Base64 约 27MB，极端上限超 2GB），`clearSessionAttachmentPreviewCache()` 全仓零调用点且缺少递增 `cacheEpoch` 守卫（清缓存后在途 `reader` 返回仍在 L83 回写旧主机/已失效预览），亦未对潜在 `blob:` URL 执行 `URL.revokeObjectURL`。
- **修复方向**：
  1. 在 `chatStoreFactory` 增加 `evictSessions(removedIds)`（在删会话/prune 时调用）与非活跃会话 `messagesBySession` 有界 LRU 裁剪；
  2. 为 `attachmentPreviewCache` 增加 `cacheEpoch`、近似总字节上限（如 64MB）与 `evictSessionAttachmentPreviews(sessionId)`，并在 `resetAllWorkspaceStores` 与删会话时接入清理；补充回归单测。
- **修复记录**：`R1.F2b` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/utils/chatStoreFactory.ts`（新增 `evictSessions`/`pruneSessions` 清理全部会话态与闭包 Map/Set，并为非活跃 `messagesBySession` 增加默认 40 会话有界 LRU 淘汰且保护活跃/待审批会话）、`src/renderer/utils/attachmentPreviewCache.ts`（新增 64MB 总字节上限、`blob:` URL `revokeObjectURL` 回收、`cacheEpoch` + `sessionEpochs` 防清缓存/删会话后在途加载回写与 `evictSessionAttachmentPreviews`）、`src/renderer/stores/remoteHostStore.ts` + `src/renderer/components/ChatPane.tsx`（切主机重置调用 `clearSessionAttachmentPreviewCache()`，删会话同步调用 `useChatStore.pruneSessions` 与 `evictSessionAttachmentPreviews`）；回归测试：`tests/r1-f2b-renderer-chat-composer-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `chatStoreFactory.ts:360-434`、`attachmentPreviewCache.ts:9-190`、`remoteHostStore.ts:44` 与 `ChatPane.tsx:2956-2959` 均已闭环内存有界淘汰、blob URL 释放、跨代回写拦截与删会话联动清理；回归单测通过。

### RV-068：[P1-NonCore][D7] `ModelPickerPopover` 与 `ComposerPlusMenu`/`PromptComposer` 弹窗键盘 `Enter` 拦截越界

- **位置**：`src/renderer/components/ModelPickerPopover.tsx:296-353`; `src/renderer/components/ComposerPlusMenu.tsx:228-255`; `src/renderer/components/PromptComposer.tsx:1115-1144`
- **触发条件**：
  1. 焦点位于 `ModelPickerPopover` 的 Portal 浮出档位子菜单、Codex 速度/思考摘要芯片或头部按钮上按 `Enter`；
  2. 打开工具栏 `+` 菜单或权限模式面板后直接点击 `composer-shell` 内 `<textarea>` 输入文本并按 `Enter` 发送。
- **实际后果与源码证据**：
  - `ModelPickerPopover.tsx:318-323` 在根容器 `onKeyDown`（Portal 按 React 树冒泡至此）无条件拦截 `Enter` 并触发父分组 `directSelectId`，破坏子菜单变体与各芯片按钮的键盘操作；
  - `PromptComposer.tsx:1119` 认为点击 `shellRef` 内目标不关闭 `openPopover`，按 `Enter` 发送未 `stopPropagation()` 且 `window` 级监听（`PromptComposer.tsx:1123` 与 `ComposerPlusMenu.tsx:231`）缺 IME 守卫和文本域焦点判断，导致发送消息同时误触发 `+` 菜单项或切权限模式；`ComposerPlusMenu` 的 `highlightIdx` 在 `items` 缩减时亦未同步修正。
- **修复方向**：
  - `ModelPickerPopover` 仅在焦点位于主列表选项或搜索框时拦截 `Enter`；`PromptComposer` 在 `<textarea>` `onFocus`/`onClick` 关闭 `openPopover`，为 `window` 级监听补 IME 守卫与可编辑区隔离，并随 `items` 修正 `ComposerPlusMenu` 的 `highlightIdx`。
- **修复记录**：`R1.F2b` 已顺手修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/components/ModelPickerPopover.tsx`（根 `Enter` 仅对搜索框与主列表行生效，放行 Portal 子菜单/档位芯片/工具按钮）、`src/renderer/components/ComposerPlusMenu.tsx`（随 `items` 同步修正 `highlightIdx`，`window` 键盘监听补 IME 与可编辑区隔离）、`src/renderer/components/PromptComposer.tsx`（`<textarea>` 聚焦/点击关闭 `openPopover`，模式弹出层 `window` 监听补 IME 与可编辑区隔离）；回归测试：`tests/r1-f2b-renderer-chat-composer-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证三处弹窗键盘拦截范围、可编辑区隔离、IME 守卫与 `highlightIdx` 同步修正全部落地；回归单测通过。

### RV-069：[P1-NonCore][D1] 运行中 Steer 模式未将工作台斜杠命令分流至追问队列，且队列单条模型选择器未解析 `<model>::<effort>`

- **位置**：`src/renderer/components/PromptComposer.tsx:1903, 1935, 3250-3258, 3508-3546, 4396`
- **触发条件**：
  1. Codex 默认 Steer 运行态下，在输入框提交 `/compact ` 或 `/readonly `（尾部带空格使 `activeToken` 关闭）；
  2. Codex 会话已选非默认推理档位（`session.model` 为 `<model>::<effort>`）时，打开追问队列某条的模型配置面板。
- **实际后果与源码证据**：
  - `PromptComposer.tsx:1903, 1935, 4396` 直接调用 `onSteer?.()` 而未通过 `parseQueuedSlashCommand(value)` 分流，导致 `/readonly`、`/compact` 被当作普通文本注入当前回合；
  - `PromptComposer.tsx:3250-3251, 3508-3509` 用 `models.find((m) => m.id === (item.model ?? session.model))` 精确比对而未调用 `resolveSelectedModelOption`，无法匹配带 `::effort` 后缀的 `session.model`，导致思考档 `<select>` 消失且切回「跟随会话模型」时误清空 `item.thoughtLevel`。
- **修复方向**：
  - Steer 提交前检测 `parseQueuedSlashCommand(value)` 命中工作台命令时强制转入 `onEnqueue?.()`；队列模型面板改用 `resolveSelectedModelOption` 解析基础模型与 `thoughtLevels`。
- **修复记录**：`R1.F2b` 已顺手修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/components/PromptComposer.tsx`（新增 `dispatchSteerOrSlashQueue` 将 Steer 路径命中 `parseQueuedSlashCommand(value)` 的工作台命令自动分流至 `onEnqueue`；队列单条模型面板改用 `resolveSelectedModelOption` 解析 `<model>::<effort>` 恢复 Codex 思考档下拉并避免误清）；回归测试：`tests/r1-f2b-renderer-chat-composer-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `PromptComposer.tsx:1723-1731,1962,2010,3318,3578,4472` 三处 Steer 入口统一分流工作台斜杠命令，队列单条模型解析复用 `resolveSelectedModelOption`；回归单测通过。

### RV-070：[P1-NonCore][D4] `SwitchEngineModal` 确认/提交与 `ChatPane` 分叉/导出缺少并发防重入与跨会话守卫

- **位置**：`src/renderer/components/SwitchEngineModal.tsx:202-245`; `src/renderer/components/ChatPane.tsx:6115-6139, 6203-6219, 6398-6430`
- **触发条件**：
  1. `SwitchEngineModal` 弹出重新生成确认期间切会话/关窗后确认，或 `loading` 期/快速连击提交，或 `onSwitched` 先关窗后 `refreshWorkspace`/`selectSession` 失败；
  2. 快速双击分叉或导出按钮，或在异步完成前切换会话。
- **实际后果与源码证据**：
  - `SwitchEngineModal.tsx:205-214` 等待 `confirmAction` 后无条件调旧闭包 `loadPreview()` 串写旧会话摘要；L217 `handleConfirm` 缺 `loading || submitting` 与同步 ref 守卫；`ChatPane.tsx:6203` 提前 `setSwitchModalOpen(false)` 使后续异常写入已隐藏弹窗的 `error` 状态而不可见；
  - `ChatPane.tsx:6402, 6411` 分叉缺同步 `forkingRef` 锁且异步结束后无条件 `selectSession` 强切走用户当前会话；L6115-6139 导出无并发锁可弹出重复原生保存窗，且 `showChatNotice` 泄漏至新会话。
- **修复方向**：
  - 分别为重新生成、切引擎提交、分叉与导出补齐同步防重入锁与会话/开窗状态守卫，并在关窗后错误改走 `pushToast`。
- **修复记录**：`R1.F2b` 已顺手修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/components/SwitchEngineModal.tsx`（补齐 `regeneratingRef`/`submittingRef`/`openRef`/`sessionIdRef` 并发与过期守卫，关窗后异常改走 `pushToast`）、`src/renderer/components/ChatPane.tsx`（`handleEngineSwitched` 在刷新切会话后再关窗；`handleExport` 加 `exportingRef` 锁与跨会话通知分流；`handleForkFromMessage` 加 `forkingRef` 锁且切离原会话后不强切当前视图）；回归测试：`tests/r1-f2b-renderer-chat-composer-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `SwitchEngineModal.tsx:91-285` 与 `ChatPane.tsx:6407-6644` 并发锁、过期守卫与跨会话反馈分流全部落地；回归单测通过。

### RV-071：[P1-NonCore][D5] `extractThinkingPreview` 流式思考期 $O(N^2)$ 全文分割退化，`followUpQueueStore` 延迟标记 `observedRunningSessions` 遗留脏态

- **位置**：`src/renderer/utils/chatProcessSummary.ts:46-58`; `src/renderer/utils/followUpQueueStore.ts:813-818, 951-955, 1020-1026`
- **触发条件**：
  1. 模型流式输出长思考链（数万至数十万字符），每个 `thinking.delta` 均调用 `extractThinkingPreview(thinking)`；
  2. `dispatchQueuedItem` 等待 `await deps.sendQueuedPrompt` 期间回合已快速完成并通过 `turn.completed` 清除了 `observedRunningSessions`。
- **实际后果与源码证据**：
  - `chatProcessSummary.ts:50-56` 对整段 `thinking` 全量 `.split(/\r\n|\n/).map(...).filter(Boolean)` 却仅取最后一行，随文本长度累积形成 $O(N^2)$ CPU 与 GC 抖动；
  - `followUpQueueStore.ts:817` 在 `await deps.sendQueuedPrompt` 之后才 `observedRunningSessions.add(sessionId)`，会在空闲会话上写回脏运行态，导致后续 `interruptAndSendItem`（L1021）对空闲会话误调 `abortTurn`。
- **修复方向**：
  - `extractThinkingPreview` 改为从末尾反向扫描截取最后一条非空行（均摊 $O(1)$）；`dispatchQueuedItem` 改为发送前预标记运行态（失败则删除）或仅在 `deps.isSessionSending(sessionId)` 仍为真时标记。
- **修复记录**：`R1.F2b` 已顺手修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/utils/chatProcessSummary.ts`（`extractThinkingPreview` 改为末尾反向行扫描，由 $O(N^2)$ 降至均摊 $O(1)$）、`src/renderer/utils/followUpQueueStore.ts`（`dispatchQueuedItem` 发送前预标记 `observedRunningSessions` 并在失败/异常时清理，杜绝快回合完成残留脏运行态）；回归测试：`tests/r1-f2b-renderer-chat-composer-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `chatProcessSummary.ts:46-70` 反向扫描兼容 CRLF/LF/空行/列表前缀达均摊 $O(1)$，`followUpQueueStore.ts:840-852` 预标记并在失败/异常分支清理；回归单测通过。

### RV-072：[P2][D7] 对话中栏组件次级交互与状态卫生汇总（`SideChatDrawer`、`PromptComposer`、`ChatPane`、`AgentQuestionDock`、`TurnMinimapRail`、`ComposerCompletionPopup`）

- **位置**：`src/renderer/components/{SideChatDrawer,PromptComposer,ChatPane,AgentQuestionDock,TurnMinimapRail,ComposerCompletionPopup}.tsx`
- **触发条件与源码证据**：
  1. `SideChatDrawer.tsx:318-331, 497-526`：`handleToggleMode` 后端失败未回滚乐观模式；`handlePromoteToMain` 在 `refreshWorkspace`/`selectSession` 前提前 `resetThread`；
  2. `PromptComposer.tsx:915-917, 955-959, 1530-1543, 2139, 3273-3293, 3788-3793`：`composer-stash-pop-btn` 未设 `disabled={stagingCount > 0}`；`handleCopyLightboxImage` 定时器未保存清理；队列内联编辑缺 `onBlur` 重置 `queueEditComposingRef`；`prevNonPlanModeRef` 未随 `session.id` 重置；`updateCaretToken` 在 `setActiveToken` updater 内调 `setAtLoading`/`setAtMatches`；
  3. `ChatPane.tsx:247-297, 3137-3171, 4679-4700, 5128-5130, 6468-6477, 8194-8211`：代码块复制按钮 1.5s 内连击永久改文案为 `'已复制 ✓'` 且漏清定时器；外链 `https://` 图片灯箱显示必然失败的「复制图片」按钮；render 阶段直接写入 `sessionRateLimitUpdatedAtRef`；`executeSend` `!ok` 分支漏调 `releaseSubmittingAttachments`；流式长文每 80ms 全量重解析；
  4. `AgentQuestionDock.tsx:161-164`：在 `setAnswersById` 状态更新器内调度 `setTimeout`；
  5. `TurnMinimapRail.tsx:176-183`：`Escape` 未 `stopPropagation()` 可能连带关闭 `SideChatDrawer`；
  6. `ComposerCompletionPopup.tsx:273-276`：`onMouseDown` 缺少组件内 `if (item.disabled) return` 防御。
- **修复方向**：发布后或收口余量阶段按需逐项精修。
- **修复记录**：`deferred-p2`（低频边角交互与工程卫生汇总，不阻断发版）。
- **独立复审结论**：—

### RV-073：[P2][D1] 对话辅助工具边界与防御卫生汇总（`safeMarkdown`、`markdownLinkHelpers`、`contextBreakdownHelpers`、`chatPaneHelpers`、`outputTrim`、`virtualList`、`sideChatStore`、`followUpQueueStore`、`agentQuestionHelpers`、`composerCompletionHelpers`、`composerHelpers`）

- **位置**：`src/renderer/utils/{safeMarkdown,markdownLinkHelpers,contextBreakdownHelpers,chatPaneHelpers,outputTrim,virtualList,sideChatStore,followUpQueueStore,agentQuestionHelpers,composerCompletionHelpers,composerHelpers}.ts`
- **触发条件与源码证据**：
  1. `safeMarkdown.ts:580, 858, 920-937` & `markdownLinkHelpers.ts:119-125`：含字面 `%` 的中文/空格路径致 `decodeURIComponent` 抛错回退；`codespan` 对已转义 `token.text` 二次 `escapeHtml` 破坏含 `&` 文件名；`renderSafeMarkdownHtml` 缺空值入口守卫；
  2. `contextBreakdownHelpers.ts:189-198, 237-243`：`autoCompact.contextRatio <= 0.6` 时预警阈值反超压缩阈值，且 `usageSummary` 缺 `Number.isFinite` 校验；
  3. `chatPaneHelpers.ts:567-577, 1063`：`aborted` 重试判断漏判 `!hasSteps`；`searchChatMessages` 未搜索 `tc.argsPreview`；
  4. `outputTrim.ts:40, 115` & `virtualList.ts:114-188`：`formatCollapsibleOutput` 冗余全量 `.split()` 计行、`trimTailByUtf8Bytes` 未防御 `maxBytes=NaN`；`computeVariableVirtualRange` 每滚动帧重建 `Float64Array`；
  5. `sideChatStore.ts:253-254, 287-302`：`writePersistedThreads` 覆写全量 `updatedAt` 且按插入序截断；`readPersistedThreads` 未排除 JSON 数组；
  6. `followUpQueueStore.ts:472-475`：`updateItemOptions` 仅改模型时丢弃非内置 `isSlashCommand` 且改文本后残留已删 `@file` 引用；
  7. `agentQuestionHelpers.ts:72, 130-138, 377`：`isQuestionAnswered` 未校验选项索引越界、缺 `id` 去重与 `parseQuestionsFromToolArgs` 漏解 `isSecret`；
  8. `composerCompletionHelpers.ts:24, 65, 539-544` & `composerHelpers.ts:633-634, 666, 671`：`caret=NaN` 索引传播异常；Codex `/` 面板按裸名去重隐藏同名 `$skill`。
- **修复方向**：发布后或收口余量阶段按需逐项精修。
- **修复记录**：`deferred-p2`（低频边界防御卫生汇总，不阻断发版）。
- **独立复审结论**：—

### RV-074：[P1-Core][D7] 隐藏保活 `TerminalPanel` 未按 `visible` 释放 `modalEscapeStack` 劫持全工作台快捷键，且存在已销毁 xterm 访问、PTY 未捕获拒绝与并发缺锁

- **位置**：`src/renderer/components/TerminalPanel.tsx:131-134, 193-217, 402, 442, 683-701, 735-738, 869-882, 934-973, 1156-1179, 1319-1332`（联动 `src/renderer/components/RightWorkbench.tsx:3742-3758`）
- **触发条件**：
  1. 在右侧终端标签按 `Ctrl+F` 打开终端搜索条，不关闭搜索条直接切换至 Diff / 文件树 / VCS 标签、切换项目或折叠右侧工作台；
  2. 剪贴板异步读写返回前终端已关闭/卸载，或远端断链/PTY 刚退出瞬间触发终端输入与 `ResizeObserver` 自适应缩放；
  3. 快速双击「新建」「重启」「关闭」终端按钮，或在重命名输入框按 `Escape` 取消。
- **实际后果与源码证据**：
  - `RightWorkbench.tsx:3742-3758` 对所有访问过的项目永久保活挂载 `<TerminalPanel visible={isWorkbenchVisible && isTerminalVisible} />`；但 `TerminalPanel.tsx:735-738` 的 `useEffect` 仅判断 `if (!searchOpen) return`，未纳入 `visible` 条件。隐藏态终端仍将回调长期留在全局 `modalEscapeStack` 中，既劫持全应用 `Esc`，更直接导致 `CodeMirrorDiffView.tsx:320`、`ReadOnlyCodePreview`（`RightWorkbench.tsx:1527`）与 `RightWorkbench.tsx:2207` 的 `getModalEscapeStackSize() > ownLayers` 恒判存在阻塞弹窗，**令整个工作台的 `Ctrl+Z`（Diff Undo）、`Alt+Enter`/`Alt+Backspace`、`F7`、`Tab`、`Ctrl+F`/`Ctrl+G`、`Ctrl+W`/`Ctrl+Tab` 快捷键全盘瘫痪**。
  - `TerminalPanel.tsx:196-216`：`copySelection` 与 `pasteClipboard` 异步返回后未核对 `xtermRef.current === term`，对已销毁 xterm 调用 `clearSelection()`/`paste()` 抛错（`copySelection` 缺 `.catch`）；L402 `transport.resizeTerminal` 与 L442 `transport.writeTerminal` 均无 `.catch(() => {})`，断链/退出瞬间触发大量未处理 Promise Rejection；L131-134 `dispatchGlobalTerminalEvent` 未做订阅者异常隔离。
  - `TerminalPanel.tsx:685-697` 在 React `setFontSize` 更新器内直接写 `localStorage` 与发 `updateSettings` IPC（StrictMode 重复副作用）；L935 `handleCreateTerminal`、L1157 `handleRestartTerminal` 仅查 React 状态缺同步 ref 锁，L951 `handleCloseTerminal` 无防重入锁且 `finally` 缺 `mountedRef` 保护；L1319 `onBlur` 提交重命名未与 L1330 `Escape` 取消隔离；L869-882 因 `state?.terminals ?? []` 每次新建数组在空态每渲染均执行 prune。
- **修复方向**：
  1. 将 `TerminalPanel.tsx:735-738` 改为 `if (!searchOpen || !visible) return`（并在 `!visible` 时按需收起搜索或解绑 Escape 栈）；
  2. 为 `TerminalSessionHost` 增加 `disposed` 校验保护异步 `copySelection`/`pasteClipboard`，为 `writeTerminal`/`resizeTerminal` 补 `.catch(() => {})`，并在 `dispatchGlobalTerminalEvent` 对回调加快照与 `try/catch`；
  3. 将 `updateFontSize` 持久化副作用移出 `setFontSize` 更新器，为新建/重启/关闭补同步 ref 锁与 `mountedRef` 保护，为重命名输入补 `skipBlurCommitRef`，并用稳定空数组常量稳定 `terminals` 引用；补充回归单测。
- **修复记录**：`R1.F3` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/components/TerminalPanel.tsx`（`modalEscapeStack` 注册与搜索框自动聚焦均纳入 `visible` 门控；`dispatchGlobalTerminalEvent` 改为快照遍历 + `try/catch` 隔离；`copySelection`/`pasteClipboard`/`performFit` 核验 `xtermRef.current === term` 并为 `copySelection`/`resizeTerminal`/`writeTerminal` 补 `.catch`；持久化字号副作用移出 `setFontSize` 更新器；新增 `creatingRef`/`restartingRef`/`closingIdsRef`/`skipBlurCommitRef` 与 `mountedRef` 保护；以模块级 `EMPTY_TERMINALS` 稳定空数组引用）；回归测试：`tests/r1-f3-renderer-workbench-diff-vcs-terminal-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `TerminalPanel.tsx:104-143,203-241,421-470,714-780,994-1022` 已将 `modalEscapeStack` 与聚焦收口至 `visible`、全量隔离事件广播与异步 xterm/PTY 调用、移出字号更新器副作用并补齐并发 ref 锁与稳定空数组；回归单测通过。

### RV-075：[P1-Core][D4] `RightWorkbench` 对 `CodeMirrorDiffView` 与 `ReadOnlyCodePreview` 仅用无项目前缀的 `activeTab.id` 作 `key`，跨项目同名文件切换串用滚动位与未保存批注草稿

- **位置**：`src/renderer/components/RightWorkbench.tsx:1088-1092, 1246-1333, 3048, 3106, 3174`; `src/renderer/components/CodeMirrorDiffView.tsx:459, 619-627, 708-741`
- **触发条件**：项目 A 与项目 B 均在右侧工作台打开并激活同名相对路径的预览或 Diff 标签（如 `package.json`、`README.md`、`AGENTS.md`、`src/index.ts`），用户在左栏于项目 A 与项目 B 间切换。
- **实际后果与源码证据**：
  - `workbenchStore.ts:990, 1087` 生成的 `tabId` 为 `preview:${relPath}` / `diff:${relPath}`，不含 `projectId`；`RightWorkbench.tsx:3048`（`ReadOnlyCodePreview`）、L3106（Commit Diff）与 L3174（Live Diff）均仅传 `key={activeTab.id}`。
  - 跨项目切换至同名活跃标签时 React 复用同一组件实例，不执行卸载与重建：
    - `CodeMirrorDiffView` 保留项目 A 的 `latestScrollRef`（不恢复项目 B 的 `initialScrollTop`，并在下一次滚动/卸载时把项目 A 的滚动位写回项目 B）；L619-627 的重置效应仅依赖 `[relPath, view.baselineSource]` 而无 `projectId`，导致项目 A 的未保存 `commentComposer`（含项目 A 的代码片段与批注正文）、`actionError`、`findQuery` 与 `activeHunkIndex` 完整泄漏至项目 B——若用户此时点击保存（L723-730），将把项目 A 的代码片段与批注错误写入项目 B 的审阅批注；
    - `ReadOnlyCodePreview` 的挂载 `useEffect(..., [tab.id])`（L1333）不重跑，`latestScrollRef`、`jumpConsumedNonceRef`（L1088）、`findOpen`/`findQuery` 与 `csvViewMode` 全部跨项目污染。
- **修复方向**：
  - 在 `RightWorkbench.tsx:3048, 3106, 3174` 将组件 `key` 统一改为 `` `${selectedProject.id}:${activeTab.id}` ``（同时在 `CodeMirrorDiffView` 的重置效应依赖中补入 `projectId` 作为纵深防御），并补充跨项目同名文件切换回归单测。
- **修复记录**：`R1.F3` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/components/RightWorkbench.tsx`（`ReadOnlyCodePreview`、Commit Diff 与 Live Diff 三处挂载均改用 `` key={`${selectedProject.id}:${activeTab.id}`} ``）、`src/renderer/components/CodeMirrorDiffView.tsx`（重置效应依赖补入 `projectId` 并同步清空 `actionError`）；回归测试：`tests/r1-f3-renderer-workbench-diff-vcs-terminal-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `RightWorkbench.tsx:3212,3270,3338` 三处组件挂载均采用 `${selectedProject.id}:${activeTab.id}` 复合键，`CodeMirrorDiffView.tsx:656-665` 重置效应依赖包含 `projectId` 且清空 `actionError`；回归单测通过。

### RV-076：[P1-Core][D1] `CodeMirrorDiffView` 批注编辑每键重推 `modalEscapeStack` 抢焦点且 IME `Esc` 误删草稿，隐藏/浮层态快捷键越界且确认类高危操作缺并发锁

- **位置**：`src/renderer/components/CodeMirrorDiffView.tsx:646-656, 1011-1032, 1295-1314, 1344-1398, 1474-1544, 2180-2189, 2236-2251, 2759-2772`; `src/renderer/components/RightWorkbench.tsx:1426-1446`
- **触发条件**：
  1. 在 Diff 行内批注输入卡片连续打字，或使用 Windows 中文/日文 IME 组合选词时按 `Esc` 取消候选框；
  2. 打开「待发批注」浮层（`reviewPopoverOpen`）时按 `Ctrl+PageDown`/`Ctrl+PageUp`，或在右侧工作台折叠（`.right-collapsed`）时在主对话区按 `F7`/`Ctrl+PageDown`；
  3. 双击「全部回撤」或「采纳当前磁盘为新基线」按钮，或在确认弹窗打开期间文件视图刷新后再确认；
  4. 在 Diff 视图或只读代码预览中搜索高亮更新（React 19 StrictMode / 并发渲染）。
- **实际后果与源码证据**：
  - `CodeMirrorDiffView.tsx:646-656` 将整个 `commentComposer` 对象作为 `useEffect` 依赖，而 L2236 每键 `onChange` 均生成新对象，导致每次按键都反复注销重推 `modalEscapeStack`、调度 `rAF` 强焦输入框，同时触发 L1344-1567（L1544 依赖 `commentComposer`）每键解绑重绑全局 `window.keydown`；L2239 遇到 IME 态（`isComposing`/`keyCode===229`）仅 `return` 未 `stopPropagation()` 且缺 `onCompositionStart`/`End` ref 追踪，Windows IME 按 `Esc` 会冒泡触发 `modalEscapeStack` 直接清空未保存批注草稿。
  - `CodeMirrorDiffView.tsx:1363-1390`（`next-file`/`prev-file`）与 L1506-1536（`F7`/`next-hunk`/`prev-hunk`）未校验 `isDiffRootVisible(rootRef.current)`（`App.tsx:990-992` 在右侧栏折叠时仍保持 `RightWorkbench` 挂载），隐藏态 Diff 持续劫持全局 `F7`/`Ctrl+PageDown`；L1364 与 L1396 漏检 `!reviewPopoverOpen && !commentComposer`，在待发批注弹窗打开时按 `Ctrl+PageDown` 直接切走文件。
  - L2180-2189（「采纳当前磁盘为新基线」）与 L2759-2772（「全部回撤」）在 `await confirmAction(...)` 之前未检查 `busy || actionInFlightRef.current`，且未校验确认后当前 `relPath`/`view` 仍未变化，存在双重确认与过期闭包写回风险；L1297/L1307/L1482/L1495 在进入 `runAction` 并发守卫前即覆写 `pendingRemovedHunkRef`/`pendingAdvanceHunkRef`。
  - `CodeMirrorDiffView.tsx:1022-1031` 与 `RightWorkbench.tsx:1436-1445` 均在 `setFindActiveIndex((prev) => ...)` React 状态更新器内部直接调用 `editorView.dispatch(...)` 产生 DOM/事务副作用。
- **修复方向**：
  1. 将 L646-656 与 L1344-1567 改为依赖布尔态 `isCommentComposerOpen = Boolean(commentComposer)`（仅打开/切换编辑目标时聚焦），为批注文本框补 `composingRef` 并在 IME 态按 `Esc` 时 `stopPropagation()` 阻断穿透 `modalEscapeStack`；
  2. 为 `handleKeyDown` 的切文件与 `F7` 分支补 `isDiffRootVisible(rootRef.current)` 守卫，并在 `diffNavAction`/`Tab`/`Escape` 补 `!reviewPopoverOpen && !commentComposer`；
  3. 将 `confirmAction` 纳入同步 `actionInFlightRef` 防重入保护并通过最新 ref/代际校验防过期闭包写回，仅在进入 `runAction` 后设置 pending hunk ref；
  4. 将两处 `editorView.dispatch(...)` 移出 `setFindActiveIndex` 状态更新器；补充回归单测。
- **修复记录**：`R1.F3` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/components/CodeMirrorDiffView.tsx`（以 `isCommentComposerOpen` 与 `commentComposerTargetKey` 拆分 Escape 栈与聚焦效应；新增 `commentComposingRef` 与 IME `Escape` 双层阻断；在 `handleKeyDown` 入口加 `isDiffRootVisible` 守卫并在切文件/Tab/Esc/F7 分支加 `!reviewPopoverOpen && !isCommentComposerOpen`；新增 `runConfirmedAction` 将 `confirmAction` 纳入 `actionInFlightRef` 并核验 `projectId`/`relPath`/`baselineSource`/`baselineSha256`/`diskSha256` 最新态；为 `runAction` 增 `onStart` 回调延后写入 pending hunk ref；将 `editorView.dispatch` 移出 `setFindActiveIndex` 更新器）、`src/renderer/components/RightWorkbench.tsx`（`ReadOnlyCodePreview` 将 `editorView.dispatch` 移出 `setFindActiveIndex` 更新器）；回归测试：`tests/r1-f3-renderer-workbench-diff-vcs-terminal-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `CodeMirrorDiffView.tsx:549-552,684-706,1346-1392,1469-1635,2322,2375-2400,2910` 与 `RightWorkbench.tsx:1471-1489` 已完整闭环稳定 Escape 栈、IME `Escape` 双重拦截、隐藏/弹窗态快捷键隔离、两处高危确认操作 `runConfirmedAction` 并发与过期校验及消除更新器 `dispatch` 副作用；回归单测通过。

### RV-077：[P1-Core][D4] Diff 审阅批注跨窗回发存在「先删后插」丢批注竞态与 `localStorage` 覆写，同窗回发缺结果反馈与并发锁，且缺主机隔离与清零确认

- **位置**：`src/renderer/utils/diffReviewCommentsStore.ts:4, 184, 236-349, 368-372`; `src/renderer/components/RightWorkbench.tsx:633-644, 2034-2111, 2945-2954`; `src/renderer/components/CodeMirrorDiffView.tsx:743-767, 1820-1830`; `src/renderer/components/DetachedWorkbenchShell.tsx:66-116`（联动 `src/main/ipc/registerIpc.ts:608-629`、`src/renderer/App.tsx:708-735`、`src/renderer/components/ChatPane.tsx:2535-2611`）
- **触发条件**：
  1. 在独立审阅窗点击「插入主窗」，主窗 `selectSession` 失败/目标会话被删/主窗 `ChatPane` 未挂载，或在回发间隙另一窗口新增了批注；
  2. 同窗下会话正忙（`sending`/`compacting`）时在 Diff 待发批注浮层点击「一键发送」，或在文件树变更视图 / `diff-hub` 空态双击「待发批注」胶囊按钮；
  3. 切换远程主机/远端登出，或误点批注弹窗「清空全部」。
- **实际后果与源码证据**：
  - **跨窗 `insert` 丢批注与双窗写覆写**：`registerIpc.ts:608-629` 仅异步向主窗发送 `diff-review.dispatch` 即返回 `{ delivered: true }`，独立窗（`RightWorkbench.tsx:2062` 与 `DetachedWorkbenchShell.tsx:96`）随即删除全部 `commentIds`；主窗 `App.tsx:709-734` 若 `selectSession` 抛错（被 `.catch(() => {})` 吞掉）或 `ChatPane` 找不到目标会话，批注即永久丢失。正常链路下独立窗与主窗（`ChatPane.tsx:2559-2561`）还会并发将各自的旧内存 `byProject` 整包覆盖写回 `DIFF_REVIEW_COMMENTS_STORAGE_KEY`，覆盖另一窗口间隙新增的批注。
  - **同窗回发无送达回执、并发双发与吞错**：`RightWorkbench.tsx:2091-2098` 仅将动作写入单槽 `pendingComposerAction`（`diffReviewCommentsStore.ts:184, 340`）即返回 `true`，即使 `ChatPane.tsx:2571` 因会话忙拒绝发送，`CodeMirrorDiffView.tsx:759` 仍提前关闭浮层；`CodeMirrorDiffView.tsx:745-764` 用 React 状态 `dispatchingComments` 缺同步 ref 锁且 `try/finally` 无 `catch`；`RightWorkbench.tsx:638, 2949` 两个「待发批注」胶囊按钮无任何 `disabled`/防重入锁，双击直接向 Agent 重复发送两轮完全相同的审阅 Prompt。
  - **缺主机隔离、登出清理与误清确认**：`diffReviewCommentsStore` 未接入 `subscribeDraftClear` 且无 `reset()`/主机命名空间（含源码片段的批注在远端登出或切主机后残留暴露）；`CodeMirrorDiffView.tsx:1825`「清空全部」无 `confirmAction` 二次确认，单次误点即不可逆清空整项目全部批注。
- **修复方向**：
  1. 跨窗 `insert` 仅由主窗实际写入草稿成功后执行 `removeCommentsByIds`（独立窗仅依赖 `storage` 事件同步，不再提前盲删），并在 `diffReviewCommentsStore` 每次落盘前基于最新 storage 做增量合并而非整包覆写；
  2. 为 `pendingComposerAction` 改为队列或附送达回执 Promise，为 `CodeMirrorDiffView` / `RightWorkbench` / `DetachedWorkbenchShell` 所有批注回发入口补同步 ref 防重入锁、`disabled` 态与 `catch` 提示；
  3. 为 `diffReviewCommentsStore` 接入 `subscribeDraftClear` 与主机命名空间隔离，为「清空全部」补 `confirmAction` 二次确认；补充回归单测。
- **修复记录**：`R1.F3` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/utils/diffReviewCommentsStore.ts`（所有写操作基于最新 storage 增量合并避免双窗覆写；新增 FIFO 队列 + `dispatchComposerAction`/`resolveComposerAction` 异步回执与超时保护；接入 `resolveHostScopedStorageKey`/`subscribeHostStorageNamespaceChange`/`subscribeDraftClear` 与 `reloadFromStorage`/`reset`）、`src/renderer/components/DetachedWorkbenchShell.tsx` + `src/renderer/components/RightWorkbench.tsx`（跨窗 `insert` 不再提前盲删，由主窗写入草稿后删除并通过 storage 同步；同窗改走 `dispatchComposerAction` 按真实结果返回；文件树与 diff-hub 胶囊按钮加 `disabled` 与 `dispatchingCommentsRef` 防重入锁）、`src/renderer/App.tsx`（主窗 `insert` 定位会话失败弹警告 Toast）、`src/renderer/components/ChatPane.tsx`（所有分支调用 `resolveComposerAction` 回传结果并补 `try/catch`）、`src/renderer/components/CodeMirrorDiffView.tsx`（回发补 `dispatchingCommentsRef` + `catch` Toast；「清空全部」补 `confirmAction` 二次确认与 `clearingCommentsRef` 锁）；回归测试：`tests/r1-f3-renderer-workbench-diff-vcs-terminal-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证跨窗 `DetachedWorkbenchShell.tsx:106-118` → `App.tsx:709-743` → `ChatPane.tsx:2587-2690` → `diffReviewCommentsStore.ts:380-515` 全链路形成增量合并、主窗落盘后再删、同窗回执队列、并发锁与「清空全部」二次确认闭环，且 `DIFF_REVIEW_COMMENTS_STORAGE_KEY` 与主机命名空间/登出清理一致；回归单测通过。

### RV-078：[P1-Core][D4] `RightWorkbench` 按需恢复 `rehydrateDiffTab` 随任意会话更新反复重触发请求风暴，且实时 Diff 自动刷新缺取消守卫与外层异常捕获

- **位置**：`src/renderer/components/RightWorkbench.tsx:1999-2006, 2127-2173, 2416-2492`
- **触发条件**：
  1. 右侧工作台激活了一个已 LRU 淘汰/恢复态的 Diff 或预览标签，该文件已被删除或首次恢复报错（或原归属会话已删处于 `downgradedToVcs` 失败态），同时工作区内任意会话状态/活跃时间发生更新；
  2. Agent 运行中触发 `LIVE_DIFF_REFRESH_DEBOUNCE_MS` 实时 Diff 刷新，`refreshStoreSessionDiffs` 尚在飞行时用户切换会话/项目或切主机。
- **实际后果与源码证据**：
  - `RightWorkbench.tsx:1999-2006` 的 `validProjectSessionIds` 依赖完整 `sessions` 数组，工作区任意会话的任何字段变更（`lastActiveAt`/`status`/`unread`）都会生成新 `Set` 实例。
  - L2416-2492 的按需恢复 `useEffect` 将 `validProjectSessionIds`、`projectState?.diffViewByKey`、`projectState?.fileContentByPath` 全部作为依赖且入口无条件 `setRehydrateError(null)`，又未检查已有错误态或飞行态。结果：文件恢复报错后，每次任意会话更新都会清空错误提示并再次触发 `rehydrateDiffTab`/`rehydratePreviewTab` RPC 造成闪烁与持续报错风暴；正常恢复期间若相邻操作更新了 `diffViewByKey`，`cleanup` 置 `cancelled = true` 后又立刻重发第二笔相同 RPC。
  - `RightWorkbench.tsx:2127-2173` 中 `triggerRefresh` 的 `refreshStoreSessionDiffs(...).then(...)` 既未在 `useEffect` 清理时设 `cancelled = true` 拦截过期 `.then` 回调（切会话/切项目后仍对旧项目触发 `refreshDiffTab`），也缺少外层 `.catch(() => {})`。
- **修复方向**：
  1. 以当前项目排序会话 ID 签名字符串稳定 `validProjectSessionIds` 引用，在按需恢复效应中仅在目标标签变化或用户显式点击「重试」（`rehydrateNonce`）时清空 `rehydrateError` 并避免因无关 `diffViewByKey` 变更重复重发在途请求；
  2. 为 L2127-2173 自动刷新效应增加 `let cancelled = false` 守卫（cleanup 置 `true`）与 `.catch(() => {})`；补充回归单测。
- **修复记录**：`R1.F3` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/components/RightWorkbench.tsx`（以 `selectedProjectSessionIdsKey` 稳定 `validProjectSessionIds` 引用；提取 `activePreviewReady`/`activeDiffReady`/`rehydrateTargetKey`/`rehydrateAttemptKey` 与 `failedRehydrateAttemptRef`，去除整个 `fileContentByPath`/`diffViewByKey` 依赖杜绝报错风暴与在途重复重发；实时 Diff 自动刷新补 `let cancelled = false` 清理守卫与外层 `.catch(() => {})`）；回归测试：`tests/r1-f3-renderer-workbench-diff-vcs-terminal-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `RightWorkbench.tsx:2054-2064,2235-2287,2531-2659` 已稳定 `validProjectSessionIds`、基于 `rehydrateAttemptKey` 与 `failedRehydrateAttemptRef` 消除失败重拉风暴，并为实时 Diff 自动刷新补齐 `cancelled` 守卫与外层 `.catch()`；回归单测通过。

### RV-079：[P1-Core][D3] `VcsPanel` 批量 Undo 在首项缺 `trashPath` 时直接抛错锁死后续有效备份恢复，核心写操作缺并发锁，且 Undo 未受远端策略门禁

- **位置**：`src/renderer/components/VcsPanel.tsx:1055-1154, 1361-1375, 1588`（联动 `src/renderer/utils/vcsUiHelpers.ts:508-510`、`src/renderer/components/CodeMirrorDiffView.tsx:1432, 2731`）
- **触发条件**：
  1. 批量 Discard 出现部分失败，`lastDiscardBackups` 中靠前条目 `trashPath` 为空、后续条目持有有效 `trashPath`，用户点击持久 Undo 条「Undo 还原」；
  2. SVN 提交或安全 Discard 确认弹窗弹出前/弹出期双击按钮或连按 `Ctrl+Enter`，或 Git 提交同帧双击；
  3. 远端只读策略（`canDiscardOrRevert === false`）下存在已有 Undo 态，或在 Windows 中文 IME 组合期于提交说明输入框按 `Ctrl+Enter`。
- **实际后果与源码证据**：
  - `vcsUiHelpers.ts:508-510` 定义 `hasRestorableDiscardBackups` 为 `backups.some((b) => Boolean(b.trashPath))`，但 `VcsPanel.tsx:1139-1145` 顺序遍历 `lastDiscardBackups` 并在首项 `!b.trashPath` 时直接 `throw new Error(...)` 终止循环且未移出该坏项——导致其余全部拥有有效 `trashPath` 的文件永久无法经 UI 还原。
  - `VcsPanel.tsx:1055-1083`（`handleCommit`）、L1085-1132（`requestSafeDiscard`）在 `await confirmAction(...)` 之前尚未 `setBusy(true)`，且三处写操作（含 `handleUndoDiscard` L1134-1154）均无同步 `ref` 锁与 `mountedRef` 校验，连击可打开多重确认框并触发并发提交/回撤（后发回撤还会覆盖 `lastDiscardBackups`）。
  - `VcsPanel.tsx:1135, 1370` 的 Undo 按钮与处理器未校验 `caps.canDiscardOrRevert`；`CodeMirrorDiffView.tsx:1432, 2731` 对 Session Diff Undo 亦仅按 `view.baselineSource === 'vcs' && !allowRevert` 门控（与 `RV-036` 收归 `undoDiffAction` 至 `allowRemoteDiscard` 的后端策略不一致）；`VcsPanel.tsx:1588` 仅检 `e.nativeEvent.isComposing`，缺失 `e.keyCode === 229` IME 守卫。
- **修复方向**：
  1. `handleUndoDiscard` 优先跳过无 `trashPath` 条目继续还原所有有效备份，记录缺备份项汇总错误并仅保留真正未还原的有效备份；
  2. 为 `handleCommit`/`requestSafeDiscard`/`handleUndoDiscard` 增加同步 `inFlightRef` 并发锁（覆盖 `confirmAction` 阶段）与 `mountedRef` 保护；
  3. 将 `VcsPanel` Undo 与 `CodeMirrorDiffView` Session Diff Undo 统一对齐 `!allowRevert` / `!caps.canDiscardOrRevert` 策略门禁，并为提交框补 `composingRef` + `keyCode === 229` 守卫；补充回归单测。
- **修复记录**：`R1.F3` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/utils/vcsUiHelpers.ts`（新增纯异步编排 `runUndoDiscardBackups` 跳过无 `trashPath` 条目继续还原有效备份并仅保留未还原有效项）、`src/renderer/components/VcsPanel.tsx`（接入 `runUndoDiscardBackups`；新增 `writeActionInFlightRef` 覆盖 `confirmAction` 与 `mountedRef` 守卫；Undo 按钮与处理器接入 `caps.canDiscardOrRevert` 策略门禁；提交框补 `commitComposingRef` + `e.keyCode === 229` IME 守卫）、`src/renderer/components/CodeMirrorDiffView.tsx`（Session/VCS Undo 快捷键、`runUndoAction` 与底栏按钮统一收口至 `!allowRevert` 门禁）；回归测试：`tests/r1-f3-renderer-workbench-diff-vcs-terminal-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `vcsUiHelpers.ts:524-567`、`VcsPanel.tsx:1360-1445,1649-1665` 与 `CodeMirrorDiffView.tsx:1394-1402,1551` 完整实现缺 `trashPath` 跳过续还、写操作同步锁与卸载守卫、前后端远端 Undo 策略对齐（匹配 `RV-036`）及提交框 IME 守卫；回归单测通过。

### RV-080：[P1-Core][D6] `codeMirrorShared.normalizeDocNewlines` 未规范化独立 `\r`，导致含 `\r` 文件在 CM6 Diff/预览中反复触发伪增量替换与查找行号错位

- **位置**：`src/renderer/utils/codeMirrorShared.ts:10-17, 76-86`; `src/renderer/components/CodeMirrorDiffView.tsx:590-598, 956-985`; `src/renderer/components/RightWorkbench.tsx:1228-1235, 1349-1364`
- **触发条件**：在右侧 Diff 视图或只读代码预览中打开包含独立 `\r`（旧版 CR 换行或命令行进度输出日志）的文本文件，并触发视图更新、查找或 `Ctrl+G` 跳行。
- **实际后果与源码证据**：
  - `codeMirrorShared.ts:10-17` 的 `normalizeDocNewlines` 与 `stripBomAndNormalizeNewlines` 仅执行 `.replace(/\r\n/g, '\n')`，保留独立 `\r`；而 CodeMirror 6 `Text` 在建档与更新时按 `/\r\n?|\n/` 切行并将全部 `\r` 转为 `\n`，因此 `editorView.state.doc.toString()` 永远只含 `\n`。
  - `CodeMirrorDiffView.tsx:956-985` 与 `ReadOnlyCodePreview`（`RightWorkbench.tsx:1349-1364`）每次重跑增量同步效应时，对比 `prevDisk`/`prevText`（`\n`）与 `nextDisk`/`nextText`（含 `\r`）恒判定不相等，反复派发无意义 `editorView.dispatch` 替换事务并触发滚动恢复跳动；`findTextMatchesInDoc`（`codeMirrorShared.ts:77`）与 `totalDocLines`（`CodeMirrorDiffView.tsx:595`、`RightWorkbench.tsx:1232`）仅计 `charCode === 10`（`\n`），导致查找匹配行号与 `Ctrl+G` 行号上限与 CM6 行号槽不一致。
- **修复方向**：
  - 将 `normalizeDocNewlines` 与 `stripBomAndNormalizeNewlines` 统一改为 `.replace(/\r\n?/g, '\n')`，并补充含独立 `\r` 与混合换行文件的单测覆盖。
- **修复记录**：`R1.F3` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/utils/codeMirrorShared.ts`（`normalizeDocNewlines` 与 `stripBomAndNormalizeNewlines` 统一改为 `.replace(/\r\n?/g, '\n')`，`findTextMatchesInDoc` 行号扫描亦兼容独立 `\r`）；回归测试：`tests/r1-f3-renderer-workbench-diff-vcs-terminal-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `codeMirrorShared.ts:10-17,76-82` 完整规范化独立 `\r` 与 `\r\n`，与 CM6 内部行切分语义及查找行号计数完全一致；回归单测通过。

### RV-081：[P1-NonCore][D1] `ReadOnlyCodePreview` 从 Markdown/CSV 渲染态跳行切回源码态遗漏行高亮脉冲，且相对 Markdown 链接按项目根解析并静默吞错

- **位置**：`src/renderer/components/RightWorkbench.tsx:1145-1183, 1216-1222, 1368-1423, 1719-1735`
- **触发条件**：
  1. 在 Markdown 渲染预览态或 CSV 表格态收到带 `startLine` 的新跳行请求（如点击对话区 `[README.md](README.md#L120)`），或在源码态打开 `Ctrl+F` 后切至渲染/表格态再切回源码态；
  2. 在 `docs/specs/01-foo.md` 的 Markdown 渲染预览中点击相对路径链接（如 `[Roadmap](../Roadmap.md)` 或 `[02-PoC](02-bar.md)`）。
- **实际后果与源码证据**：
  - `RightWorkbench.tsx:1368-1423` 在首次 `isSourceView === false` 时提前返回，且依赖数组（L1423）遗漏 `isSourceView`；待 L1171-1183 切回 `'source'` 后仅 L1145-1168 执行无高亮滚动并消费 `jumpNonce`，目标行高亮与 1.2s 脉冲永不出现；切换至非源码态亦未关闭 `findOpen`，返回源码态会意外弹出查找条。
  - `RightWorkbench.tsx:1216-1222` 直接调用 `handleMarkdownLink(e, projectId, ...)` 而未基于当前文档 `file.relPath` 所在目录解析 `./`/`../` 相对链接，并在 `catch {}` 静默吞错导致文档内相对跳转无响应。
- **修复方向**：
  - 将 `isSourceView` 加入 L1368-1423 效应依赖（避免与 L1145-1168 重复消费 nonce），切离源码态时复位 `findOpen`；为预览内相对 Markdown 链接基于 `file.relPath` 所在目录规范化后再交给 `resolveWorkspaceLink`，失败时给轻量提示。
- **修复记录**：`R1.F3` 已顺手修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/utils/markdownLinkHelpers.ts` + `src/renderer/hooks/markdownLink.ts`（新增 `resolveRelativeMarkdownHref` 与 `baseFileRelPath` 选项，优先按当前文档目录解析相对链接并对非显式相对路径回退项目根）、`src/renderer/components/RightWorkbench.tsx`（`ReadOnlyCodePreview` 提取共享 `applyPreviewJumpAndPulse` 使非源码态切回源码态完整触发 1.2s 脉冲高亮并保留既有 P6 依赖守卫；切离源码态自动关闭 `findOpen` 清高亮；Markdown 点击传 `baseFileRelPath` 且失败弹警告 Toast）；回归测试：`tests/r1-f3-renderer-workbench-diff-vcs-terminal-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `markdownLinkHelpers.ts` 相对目录解析与根回退路径规范（禁止越出仓库根）、`RightWorkbench.tsx:1168-1318` 切源码保留 1.2s 脉冲高亮且切离源码关闭查找条、链接失败弹警告 Toast；回归单测通过。

### RV-082：[P1-NonCore][D7] `RightWorkbench` 与 `VcsPanel` 多处打开预览/Diff 与刷新目录树调用缺失错误捕获反馈

- **位置**：`src/renderer/components/RightWorkbench.tsx:421-427, 2845-2865, 2973-2977, 3069-3080, 3112-3117, 3181-3186, 3195-3200`; `src/renderer/components/VcsPanel.tsx:1546-1551, 1770-1775`
- **触发条件**：在文件树、变更总览、`diff-hub` 或 VCS 面板点击刚被外部删除/无权限读取的文件，或在远端断网瞬间点击打开预览/Diff 或刷新文件树。
- **实际后果与源码证据**：
  - `VirtualizedFileTree.handleRefresh`（`RightWorkbench.tsx:424` `void onRefreshTree().finally(...)`）以及上述 9 处 `void openFilePreview(...)` / `void openDiffTab(...)` 调用均未挂载 `.catch(...)`（对比同文件 `loadFileHistoryAndBlame` 均已弹 error toast），失败时静默无反馈并抛出未处理 Promise Rejection。
- **修复方向**：
  - 封装统一的带错误 Toast 兜底的 `safeOpenPreview` / `safeOpenDiff` 回调，并为 `handleRefresh` 补 `.catch(...)` 提示。
- **修复记录**：`R1.F3` 已顺手修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/components/RightWorkbench.tsx`（`VirtualizedFileTree.handleRefresh` 补 `.catch` Toast 与 `mountedRef` 保护；封装 `safeOpenFilePreview`/`safeOpenDiffTab` 覆盖全部预览/Diff 入口）、`src/renderer/components/VcsPanel.tsx`（封装 `handleOpenWorkingDiff` 统一为 Status 与 Blame 入口补 `.catch` Toast）；回归测试：`tests/r1-f3-renderer-workbench-diff-vcs-terminal-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `RightWorkbench.tsx:2191-2219` 及各预览/Diff 入口与 `VcsPanel.tsx:1616,1843` 均经统一 `.catch` Toast 兜底；回归单测通过。

### RV-083：[P2][D5] 右侧工作台与 Diff/VCS 辅助模块次级性能与边界卫生汇总（`RightWorkbench`、`VcsPanel`、`CodeMirrorDiffView`、`codeMirrorShared`、`diffTabLru`）

- **位置**：`src/renderer/components/{RightWorkbench,VcsPanel,CodeMirrorDiffView}.tsx`; `src/renderer/utils/{codeMirrorShared,diffTabLru}.ts`
- **触发条件与源码证据**：
  1. `RightWorkbench.tsx:2320-2370, 3742-3758`：`mountedTerminalProjectIds` 无最大保活项目数 LRU 上限，依次在大量项目打开终端会常驻全部 xterm DOM/Canvas；`vcsInitLoadedRef`（L2387-2392）在切远程主机或首次加载失败后不重置；
  2. `RightWorkbench.tsx:279-293` & `VcsPanel.tsx:948-962`：「展开全部」二次确认弹窗等待期间若过滤条件变化，确认后回写旧闭包 `totalCount`/`totalFilteredCount`；`VcsPanel.tsx:1223-1254` `handleOpenFileHistoryCommit` 缺同步 ref 锁；
  3. `RightWorkbench.tsx:1246-1333, 1863-1878`：`ReadOnlyCodePreview` 在 CSV 表格/Markdown 渲染态下仍提前构建并隐藏完整 CM6 `EditorView`；
  4. `CodeMirrorDiffView.tsx:259, 1275, 2287-2294`：本文件批注条「插入输入框」文案未说明汇总全项目批注；`runAction` 结束 `rAF(restoreDiffFocusIfLost)` 卸载时未取消；`renderInlineHunkBarDOM` 在 `projectId === null` 时仍展示「批注」按钮；
  5. `codeMirrorShared.ts:63-88`：`findTextMatchesInDoc` 在大小写不敏感模式对 Unicode 长度变体字符（如 `İ` → `i\u0307`）存在索引偏移；`diffTabLru.ts:132-135` `parseUnifiedPatchHunks` 遇 hunk 内部无前导空格的空行仅 `flushRun()` 未递增 `curOld`/`curNew`。
- **修复方向**：发布后或收口余量阶段按需逐项精修。
- **修复记录**：`deferred-p2`（低频性能与边界卫生汇总，不阻断发版）。
- **独立复审结论**：—

### RV-084：[P1-Core][D5] `SettingsModal` Doctor 环境自检失败触发无限循环 CLI 探针风暴，且「快速验证 SVN」临时改写持久化 `settings.json` 存在并发覆写风险

- **位置**：`src/renderer/components/SettingsModal.tsx:498-507, 600-639, 881, 1027-1178, 1180-1256, 1332-1372, 1405-1598, 2791-2796, 3196-3210`
- **触发条件**：
  1. 打开「设置 → 审阅与终端」，本机 `transport.runDoctorDiagnostics()` 因瞬时错误、IPC 异常或诊断失败抛出拒绝；
  2. 在 SVN 路径输入框填写未保存草稿并点击「快速验证」，同时点击底部「保存设置」、关闭窗口或主进程异常退出；
  3. 仅修改「项目默认会话配置」未点「保存此项目默认配置」直接关窗，或在有未保存设置时点击「首启向导」/「导入 CLI 历史」，或在审批白名单输入框用中文输入法按 Enter 选词。
- **实际后果与源码证据**：
  - `SettingsModal.tsx:634-639`：`useEffect` 监听 `[settingsOpen, settingsTab, isReadOnlyRemote, doctorReport, doctorLoading, runDoctorCheck]` 并在 `!doctorReport && !doctorLoading` 时自动调用 `runDoctorCheck()`。一旦 `runDoctorDiagnostics()` 抛出异常，`doctorReport` 仍为 `null` 而 `doctorLoading` 在 `finally` 复位为 `false`，触发 `useEffect` 无限循环重调 `runDoctorCheck()`（后端每次都会 spawn 多个 CLI 探针与执行 SQLite `quick_check`），瞬间形成 CPU/进程风暴。
  - `SettingsModal.tsx:1332-1372`：`handleQuickVerifySvn` 为探测未保存 `candidateSvnPath`，竟直接调用 `transport.updateSettings({ svnPath: candidateSvnPath })` 写盘，再在 `finally` 中写回 `prevSvnPath`；既绕过 `useWorkspaceStore.updateSettings` 又未与 `handleSave` 互斥，若探测期间用户点击保存，则 `finally` 反手将刚保存的新路径覆写回旧值；若写回失败或中断，未保存草稿将被永久落盘。
  - `SettingsModal.tsx:541-617`：`loadCacheStats`/`loadBackupData`/`refreshIdePresets`/`runDoctorCheck` 缺少请求 `seq`/卸载/切主机守卫；`handleSave`/`handleRestoreBackup`/`handleCleanup`/`handleClearProjectApprovalRules`/`handleRequestClose`/`handleSelectTab` 在 `await confirmAction(...)` 前无同步 `inFlightRef` 锁；`isProjectDefaultsDirty`（L498）未纳入 `hasAnyDirty`（L881），L3205 点「首启向导」直接 `setSettingsOpen(false)` 绕过脏确认；`handleBrowseSvn`/`handleBrowseIdeExecutable`/`handleJumpPendingSession` 缺 `try/catch`；审批白名单输入框（L2791）缺 `isComposing || keyCode === 229` IME 守卫。
- **修复方向**：
  1. 为自动 Doctor 自检增加 `doctorAttemptedRef`（或在 `!doctorError` 时才自动触发），打开失败后仅允许用户点击「重新自检」手动重试，彻底消除死循环；
  2. 为 `ProbeService` / `refreshProbe` 增加只读候选 `svnPathOverride` 参数（或独立只读验证方法），禁止「快速验证 SVN」临时修改持久化 `settings.json`；
  3. 为异步加载补 `seq` + `mountedRef` 守卫，为保存/恢复/清理/确认弹窗补同步 `inFlightRef` 锁；将 `isProjectDefaultsDirty` 纳入 `hasAnyDirty` 并在跳转向导/导入前检查脏状态；补全 `try/catch` 与审批输入框 IME 守卫及回归单测。
- **修复记录**：`R1.F3b` 已修复（置 `fixed-pending-verify`）。变更文件：`src/shared/transport.ts`、`src/core/services/PatchbayCore.ts`、`src/core/gateway/LocalGatewayServer.ts`（为 `probeEnvironment` 增加向后兼容只读 `svnPathOverride` 且在远端网关剥离参数防越权）、`src/renderer/transport/{ElectronIpcTransport,WebSocketTransport}.ts`、`src/renderer/components/SettingsModal.tsx`（增加 `doctorAttemptedRef` + `!doctorError` 切断 Doctor 失败重试风暴；「快速验证 SVN」改走只读 `probeEnvironment({ svnPathOverride })` 零写盘；为加载链路补 `seq`/`mountedRef`/主机切换守卫；补全保存/恢复/清理/审批规则/切换导航/浏览同步 `inFlightRef` 锁与错误捕获；`isProjectDefaultsDirty` 纳入 `hasAnyDirty` 并保护向导/导入跳转；审批规则输入框补 `ruleComposingRef` + `keyCode===229` IME 守卫）；回归测试：`tests/r1-f3b-renderer-modals-mobile-css-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证端到端链路：`registerIpc.ts:31,817` 透传本地 `probeEnvironment(options)`、`LocalGatewayServer.ts:412-413` 强制剥离远端参数防任意路径探针、`PatchbayCore.ts:864-871` 只读探测零写盘、`SettingsModal.tsx:739-744,991,1507-1552,1585-1865,3056-3068` 彻底切断 Doctor 失败循环并补齐并发锁/脏保护/IME 守卫；回归单测通过。

### RV-085：[P0][D7] `pluginDockHelpers.validatePluginEntryInput` 对 `file://` URL 调用 `decodeURIComponent` 缺异常保护导致渲染白屏崩溃，且放行 `file:////` UNC 与弹窗操作缺并发/脏保护（R1.8 由 `P1-Core` 上调，命中 Spec 1.1 `P0.3`）

- **位置**：`src/renderer/utils/pluginDockHelpers.ts:132, 183-192`; `src/renderer/components/GlobalPluginDock.tsx:455-458, 506-552, 598-637, 750-753`
- **触发条件**：
  1. 在「全局插件栏管理」表单入口地址输入框键入含裸 `%` 的 `file://` URL（如 `file:///C:/100%.html` 或键入 `%20` 途中）；
  2. 输入 `file:////192.168.1.10/share/panel.html` 形式 UNC URL；
  3. 编辑插件表单存在未保存修改时点击列表中其他插件的「唤醒」按钮，或连点删除/保存休眠策略。
- **实际后果与源码证据**：
  - `pluginDockHelpers.ts:187` 直接执行 `decodeURIComponent(parsed.pathname || '')` 且无 `try/catch`，而 `GlobalPluginDock.tsx:455-458` 在 `useMemo` 中随每次输入实时调用该函数；畸形百分号转义会在 React 渲染阶段抛出未捕获 `URIError: URI malformed`，叠加缺少根级 `ErrorBoundary`（`RV-048`）直接导致渲染进程白屏崩溃。
  - `pluginDockHelpers.ts:132, 183-192` 的 `UNC_PATH_REGEX` 仅校验原始输入前缀，`file:////server/share/a.html` 经 WHATWG `new URL` 解析得 `hostname === ''` 与 `pathname === '//server/share/a.html'`，绕过前端校验被误判为合法本地 HTML。
  - `GlobalPluginDock.tsx:506-552, 598-637`：`handleRequestClose`/`handleDeletePlugin`/`handleMove`/`handleSaveIdleSetting`/`handleBrowseHtml` 均缺少同步 `inFlightRef` 并发锁或 `try/catch`（保存休眠失败将抛出未捕获 Rejection，连点删除可弹出双确认框）；L750-753 点击「唤醒」直接调用 `onClose()` 绕过 `handleRequestClose()` 未保存表单确认。
- **修复方向**：
  1. 在 `validatePluginEntryInput` 中以 `try/catch` 包裹 `decodeURIComponent` 并拦截 `parsed.pathname.startsWith('//')` 的 `file:////` UNC 变体；
  2. 在 `PluginManageModal` 中为所有异步操作补同步锁与错误处理反馈，「唤醒」前若 `isFormDirty` 经由 `handleRequestClose()` 确认；补充 `URIError` 与 `file:////` 回归单测。
- **修复记录**：`R1.F3b` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/utils/pluginDockHelpers.ts`（`validatePluginEntryInput` 用 `try/catch` 包裹 `decodeURIComponent` 杜绝 `URIError` 崩溃，并在解码前后双重拦截 `file:////` / `\\` UNC 变体）、`src/renderer/components/GlobalPluginDock.tsx`（为关闭确认/删除/移动/提交/浏览/保存休眠策略/行操作补 `actionInFlightRef` + `mountedRef` 与错误反馈；「唤醒」走 `handleWakePlugin` 先经脏表单确认）；回归测试：`tests/r1-f3b-renderer-modals-mobile-css-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `pluginDockHelpers.ts:187-208` 彻底兜住畸形百分号 `URIError` 并双重拒绝 `file:////` 与解码后 `\\` UNC 变体，`GlobalPluginDock.tsx:511-751` 全量补齐 `actionInFlightRef`/`mountedRef`/错误反馈与 `handleWakePlugin` 脏表单确认；回归单测通过。

### RV-086：[P1-Core][D4] `RemoteGatewaySettings` 混用非响应式传输判断、首挂载双发无 `seq`/卸载守卫、配对发码/启停/吊销缺并发锁且外部更新覆写未保存草稿

- **位置**：`src/renderer/components/RemoteGatewaySettings.tsx:138, 180-198, 235-290, 360-498`
- **触发条件**：
  1. 进入「设置 → 远程访问」页面（首挂载触发 L275 与 L281 两个 `useEffect`），或在列表/隧道探测返回前关闭设置页或执行吊销/停网关；
  2. 快速连击「生成一次性配对码与二维码」、「停止本地网关」或「一键吊销」；
  3. 修改端口/隧道 URL 未保存期间，后台设置中任意其他网关字段变化触发 `useEffect`。
- **实际后果与源码证据**：
  - `RemoteGatewaySettings.tsx:138` 调用非响应式同步函数 `getTransportMode() === 'remote-ws'`（应使用 `useRemoteCapabilities().isRemote`）；L275-284 首次挂载即双发 `refreshAll()`，且 `refreshAll`/`refreshTunnels`/`refreshAudit`（L235-273）均缺请求 `seq` 与 `mountedRef` 守卫，慢返回可覆盖刚吊销设备或刚停止网关的状态。
  - `handleToggleGateway`（L360-417，在 `await confirmAction` 前无锁且停止时先写 `enabled: false` 再调 `stopGateway()`，若停止异常则配置与运行态分裂）、`handleCreatePairingCode`（L437-471，仅检 React state `busy` 缺同步 `inFlightRef`，连点可并发生成两张一次性配对码并令先发码立即失效）、`handleRevokeDevice`（L473-498，未检 `busy` 且按钮未禁用）均缺同步并发锁。
  - `RemoteGatewaySettings.tsx:180-198` 在单个 `currentCfg.*` 字段变更时无条件重置全部 8 个表单草稿状态，覆写用户尚未保存的其他字段修改。
- **修复方向**：
  1. 改用响应式 `useRemoteCapabilities().isRemote`，合并首挂载 `useEffect` 并为 `refreshAll`/`refreshTunnels`/`refreshAudit` 增加单调 `seq` 与 `mountedRef` 守卫；
  2. 为启停网关/保存策略/生成配对码/吊销设备引入同步 `inFlightRef` 并发锁，停止网关先 `stopGateway()` 成功后再同步 `enabled: false`；
  3. 仅在字段非脏或基准切换时同步草稿字段，避免覆写用户未保存输入；补充并发发码与状态同步单测。
- **修复记录**：`R1.F3b` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/components/RemoteGatewaySettings.tsx`（改用响应式 `useRemoteCapabilities().isRemote`；以 `prevCfgRef` 做字段级增量同步避免覆写未保存草稿；合并首挂载双发并为 `refreshAll`/`refreshTunnels`/`refreshAudit` 补 `seq` + `mountedRef`；启停/保存/发码/吊销加 `actionInFlightRef` 同步锁且吊销按钮绑定 `disabled={busy}`；停网关改为先 `stopGateway()` 成功后再写 `enabled: false`）；回归测试：`tests/r1-f3b-renderer-modals-mobile-css-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `RemoteGatewaySettings.tsx:139,195-355,424-606` 响应式模式判定、字段级防覆写同步、首挂载单发 + `seq`/`mountedRef`、统一 `actionInFlightRef` 锁及先 `stopGateway()` 后持久化 `enabled: false` 全部闭环；回归单测通过。

### RV-087：[P1-Core][D4] 副机配对无前端超时可锁死 `RemoteHostConnectView`，且提交/移除缺并发锁与异常捕获、重命名缺 IME 守卫（注：`remoteHostStoreFactory.ts:366-432` 回滚项已归并至 `RV-050`）

- **位置**：`src/renderer/components/RemoteHostConnectView.tsx:96-131, 149-171, 197, 297-309, 353, 637, 701`; `src/renderer/utils/remoteHostHelpers.ts:276-344`
- **触发条件**：
  1. 副机桌面端输入不可达或黑洞隧道地址点击「配对并连接远程主机」；
  2. 副机快速连按 Enter 提交配对表单、连点「移除」主机，或在重命名主机别名时使用中文输入法按 Enter/Esc。
- **实际后果与源码证据**：
  - `remoteHostHelpers.ts:276-344` 的桌面副机 `exchangePairingCode` 缺少超时与 `AbortController` 保护（对比 `mobileCredentials.ts:543` 已有 `12_000ms` 超时；且叠加 `RV-007` 主进程 `remoteHostPair` 无超时），网络挂起时 `busy` 永久保持 `true`，`ModalShell`（`RemoteHostConnectView.tsx:177`）禁用 `Esc` 与关闭按钮导致弹窗永久卡死。
  - `RemoteHostConnectView.tsx:96-131` `handleSubmitPair` 未在入口校验 `busy`/同步 `inFlightRef`（重复提交消耗一次性配对码并触发限流计数），L149-171 `handleRemoveProfile` 确认前无锁且 `removeProfile` 缺 `try/catch`，L197/353/637/701 直接 `void switchToLocal(...)` 缺异常兜底，L297-309 内联重命名 `onKeyDown` 缺 `e.nativeEvent.isComposing || e.keyCode === 229` IME 守卫。
- **修复方向**：
  1. 为 `remoteHostHelpers.exchangePairingCode` 增加 `AbortController` + `12s` 超时控制（与 `RV-007` 主进程超时对齐）；
  2. 为 `handleSubmitPair`/`handleRemoveProfile`/`switchToLocal` 按钮调用补同步 `inFlightRef` 锁与错误捕获，为别名重命名框补 IME 守卫与 `modalEscapeStack` 集成；补充超时与并发锁回归单测。
- **修复记录**：`R1.F3b` 已修复（置 `fixed-pending-verify`；原 `remoteHostStoreFactory.ts:366-432` 回滚项已由 `R1.F2` 随 `RV-050` 修复）。变更文件：`src/renderer/utils/remoteHostHelpers.ts`（`exchangePairingCode` 新增 `AbortController` + `12_000ms` `Promise.race` 双路径超时与统一中文超时报错）、`src/renderer/components/RemoteHostConnectView.tsx`（补 `submitInFlightRef`/`removeInFlightRef`/`switchInFlightRef` 并发锁与异常提示，内联重命名补 `renameComposingRef` + `keyCode===229` IME 守卫与 `pushModalEscape` 集成）；回归测试：`tests/r1-f3b-renderer-modals-mobile-css-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `remoteHostHelpers.ts:291-353` 对 `fetch` 与 `desktopPair` 双路径均实施 `12_000ms` `Promise.race` + `AbortController` 超时保护，`RemoteHostConnectView.tsx:92-235,354-376,658-785` 并发锁、切回本地错误兜底与重命名 IME/Esc 栈全部落地；回归单测通过。

### RV-088：[P1-Core][D6] 移动端 `MobileChatTab` 纯图片发送按钮被错误禁用、`waiting-approval` 态缺强停入口且操作缺并发锁；`MobileChangesTab` 加载中折叠致 `diffLoading` 永久卡死

- **位置**：`src/renderer/mobile/MobileChatTab.tsx:491-512, 600-602, 796-876, 1085, 1426, 1438-1472`; `src/renderer/mobile/MobileChangesTab.tsx:119, 286-298, 344-387`; `src/renderer/mobile/MobilePwaShell.tsx:168-171`; `src/renderer/mobile/RemotePairingGate.tsx:114-129, 327-368`
- **触发条件**：
  1. 手机端在 `MobileChatTab` 从相册选择截图，不输入文字直接点击「发送」；
  2. 远程会话停留在 `waiting-approval`（如刷新/断线重连后 `sendingBySession` 为 `false` 且主机底层审批或子进程卡死）需要强杀恢复；
  3. 在 `MobileChangesTab` 点击一个大文件开始加载 Diff（`diffLoading === true`），返回前立即再次点击折叠收起该文件或切换「会话基线 / 工作区 VCS」；
  4. 手机端退出远程连接或设备被主机吊销后检查浏览器 `localStorage`。
- **实际后果与源码证据**：
  - `MobileChatTab.tsx:825` 支持仅发图片附件（自动回退默认文案 `'请查看附带的图片'`），但 L1466 发送按钮写为 `disabled={!draft.trim() || readOnlyDegraded}`（遗漏 `&& attachments.length === 0`），导致纯图片消息根本无法点击发送。
  - `MobileChatTab.tsx:600-602, 1438-1461`：`isSending` 未包含 `activeSession?.status === 'waiting-approval'`（或 `approvals.length > 0`），导致审批僵死态隐藏了「停止 / 强停 Force Stop」按钮；同时 `handleApproval`（L796-818，切会话未清 `approvalBusyId`）、`handleSend`（L820-845）、`handleAbortTurn`/`handleForceStop`（L847-876）均缺同步 `inFlightRef` 锁；L1426 `textarea` 缺 `keyCode === 229` IME 守卫；L1085 `resumeSession` 与 `MobilePwaShell.tsx:169` `selectSession` 缺 `.catch()`；L491-512 `handleForkFromMessage` 切会话后返回强行抢切当前会话。
  - `MobileChangesTab.tsx:286-298, 346-354`：收起正在加载的文件或切换范围/子标签时递增 `diffReqCounter.current++` 却未执行 `setDiffLoading(false)`，旧请求 `finally`（L383）因 `reqId` 不相等跳过复位，`diffLoading` 永久卡死为 `true` 并禁用「展开完整内容」按钮（L119）。
  - `RemotePairingGate.tsx:114-129, 327-368`：`teardownTransport` 登出/吊销仅清理 `clearStoredMobileCredential()` 与 `clearPersistedDrafts()`，遗漏清理队列/暂存箱/侧聊/批注的 `localStorage` 残留（联动 `RV-064`/`RV-077`）；`handleSubmitPairing` 缺同步 `inFlightRef` 锁，重复提交会冲击一次性配对码。
- **修复方向**：
  1. 将 `MobileChatTab.tsx:1466` 改为 `disabled={(!draft.trim() && attachments.length === 0) || readOnlyDegraded}`；在 `waiting-approval` 态亦暴露强停 Force Stop 入口；为发送/审批/强停/配对补同步 `inFlightRef` 锁、IME 守卫与错误捕获，分叉增加会话归属校验；
  2. 在 `MobileChangesTab.tsx:287, 347` 递增 `diffReqCounter` 取消在途请求时同步执行 `setDiffLoading(false)`；
  3. 在 `RemotePairingGate.teardownTransport` 中统一清理所有本地业务持久化草稿/缓存键；补充移动端纯图发送、折叠复位 `diffLoading` 与强停可用性回归单测。
- **修复记录**：`R1.F3b` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/mobile/MobileChatTab.tsx`（发送按钮改判 `(!draft.trim() && attachments.length === 0) || readOnlyDegraded`；新增 `canStopTurn` 覆盖 `waiting-approval` 与待审批态暴露强停入口；补 `sendInFlightRef`/`approvalInFlightRef`/`abortInFlightRef`/`forceStopInFlightRef`/`forkInFlightRef`、切会话清 `approvalBusyId`、`keyCode===229` IME 守卫、`resumeSession` `.catch` 与分叉归属校验）、`src/renderer/mobile/MobileChangesTab.tsx`（切范围/折叠文件同步 `setDiffLoading(false)`，折叠提交同步清理 `commitDiffLoadingRev`）、`src/renderer/mobile/MobilePwaShell.tsx`（`selectSession` 补 `.catch`）、`src/renderer/mobile/RemotePairingGate.tsx`（`handleSubmitPairing` 补 `submittingRef` 锁）与 `src/renderer/utils/composerHelpers.ts`（`clearPersistedDrafts` 统一清除全部 5 类业务缓存键及其主机命名空间变体）。`R2.F2` 补齐（置 `fixed-pending-verify`）：在 `src/renderer/utils/composerHelpers.ts` 集中定义并导出 5 个规范业务存储键常量（`DRAFT_STORAGE_KEY`、`FOLLOW_UP_QUEUE_STORAGE_KEY`、`PROMPT_STASH_STORAGE_KEY`、`SIDE_CHAT_THREADS_STORAGE_KEY`、`DIFF_REVIEW_COMMENTS_STORAGE_KEY`）供 `PERSISTED_BUSINESS_STORAGE_KEYS` 同源引用，并由 `followUpQueueStore.ts`/`promptStashStore.ts`/`sideChatStore.ts`/`diffReviewCommentsStore.ts` 单向导入重导出（零循环依赖、100% 保持原导出契约）；替换 `tests/r1-f3b-renderer-modals-mobile-css-fixes.test.ts` 中的同义反复断言，直接导入 5 个 Store 导出键校验 1:1 相等，并通过 5 个真实 Store 工厂写入本地与多远端主机命名空间数据后验证 `clearPersistedDrafts()`（含非可枚举 `StorageLike`）零残留清除。
- **独立复审结论**：`R1.V2` 对抗复审**打回 `open`**（缺口位于零残留登出清缓存链路与回归测试）。`MobileChatTab.tsx`、`MobileChangesTab.tsx`、`MobilePwaShell.tsx` 与 `RemotePairingGate.tsx` 的移动端交互/并发/折叠修复均已核验通过；但 `src/renderer/utils/composerHelpers.ts:409-415` 中 `PERSISTED_BUSINESS_STORAGE_KEYS` 硬编码错了 5 个持久化键中的 3 个——写为 `'patchbay.followUpQueues.v1'`（真实键 `FOLLOW_UP_QUEUE_STORAGE_KEY = 'patchbay.composer.followupQueue.v1'`）、`'patchbay.promptStashes.v1'`（真实键 `PROMPT_STASH_STORAGE_KEY = 'patchbay.composer.promptStash.v1'`）与 `'patchbay.sideChatThreads.v1'`（真实键 `SIDE_CHAT_THREADS_STORAGE_KEY = 'patchbay.sideChat.threads.v1'`），导致 `clearPersistedDrafts()` 无法直接清除上述 3 类键及其所有 `::*` 主机命名空间残留（若对应 store 模块未初始化或存在历史多主机键将滞留于 `localStorage`）。同时 `tests/r1-f3b-renderer-modals-mobile-css-fixes.test.ts:199-235` 遍历 `PERSISTED_BUSINESS_STORAGE_KEYS` 自证形成同义反复假绿。**待 Round 2 补修**：将 `PERSISTED_BUSINESS_STORAGE_KEYS` 修正为 5 个真实键名，并在回归测试中直接导入各 Store 导出的 5 个 `*_STORAGE_KEY` 常量校验 1:1 相等与登出全清。

### RV-089：[P1-Core][D7] CSS 堆叠上下文锁死与特异性冲突：输入区弹出层被上方浮层遮挡、模型子菜单 `z-index:9999` 越级、强停红底被 `:hover` 抹除及 8 处未定义暗色变量失效

- **位置**：`src/renderer/styles.css:150, 190, 4740-4749, 5380, 5884-5886, 8537, 16331, 20677, 20714, 20745, 21389-22019, 23142-23144, 23212, 23287-23304`; `src/renderer/components/RemoteGatewaySettings.tsx:602`; `src/renderer/mobile/mobile.css:1732, 1928-1962`
- **触发条件**：
  1. 在对话输入区打开 `@`/`/`/`$` 补全菜单、模型/权限选择器或 Context/Token 速度浮层，且与上方滚动区浮层（TurnMinimapRail、回到底部按钮、选中文本工具栏或窄屏侧聊抽屉）区域重叠；
  2. 打开模型选择器二级子菜单期间触发系统确认框、Toast 或右键菜单；
  3. 在移动端点击「强停」进入二次确认 `is-armed` 态并处于鼠标悬停或触屏粘滞 `:hover`；
  4. 查看中等风险审批卡、Doctor 告警状态/问题列表、高消耗模型警告徽章或远程网关「防休眠：待网关启动」徽章。
- **实际后果与源码证据**：
  - `styles.css:4741, 4748`：`.composer-shell` 与 `.composer-card` 声明 `container-type: inline-size` 却未设 `z-index`，在 `.chat-pane-main` 内创建 `z-index: 0` 独立堆叠上下文，将内部 `.composer-picker-popover`（`66`）、`.composer-context-popover`/`speed-popover`（`65`）、`.composer-popup`/`send-menu`（`60`）锁死在 `0` 层，被兄弟元素 `.turn-rail-anchor`（`65`）、`.scroll-to-bottom-btn`（`20`）、`.chat-selection-toolbar`（`65`）与窄屏 `.side-chat-drawer`（`65`）直接遮挡。
  - `styles.css:5886`：Portal 至 `document.body` 的 `.model-picker-submenu` 硬编码 `z-index: 9999`，高于 `--z-menu`（`1200`）、`--z-toast`（`1150`）与 `--z-confirm`（`960`），会反盖系统确认框与右键菜单。
  - `styles.css:150` `button:hover:not(:disabled)`（特异性 `(0,2,1)`）高于 `styles.css:23300` `.mobile-force-stop-btn.is-armed`（特异性 `(0,2,0)`），在悬停/触屏点击粘滞 `:hover` 时将红色危险确认背景与边框覆写回灰底 `--bg-3`。
  - `:root`（`styles.css:1-59`）未定义 `--yellow`（L8537 `.approval-row.risk-medium` `border-left` 整条失效无竖条）、`--tone-warning-text/bg/border`（应为 `--tone-warn-*`，L23142-23144/23212 Doctor 警告徽章与问题列表 + `RemoteGatewaySettings.tsx:602` 全部透明失色）、`--amber-soft`（L20677/20714/20745 高消耗模型徽章失底色）、`--font-mono`（L5380 应为 `--mono`）、`--radius-xs`（7 处退化 `0px`）、`--text-3`（3 处）。
- **修复方向**：
  1. 为 `.composer-dock`/`.composer-shell` 提升合理堆叠层级（如在浮层打开或容器层设置高于滚动区控件、低于抽屉/模态的 `z-index`）或将输入区弹层 Portal 至顶层，避免被上方滚动区浮层遮挡；
  2. 将 `.model-picker-submenu` 的 `z-index` 收敛至令牌体系（低于 `--z-modal`/`--z-confirm`/`--z-menu`，如 `calc(var(--z-popover) + 5)` 或 `70`）；
  3. 提高 `.mobile-force-stop-btn.is-armed` 与 `:hover` 规则特异性（如 `button.mobile-force-stop-btn.is-armed, button.mobile-force-stop-btn.is-armed:hover:not(:disabled)`），保护危险二段确认高亮态；
  4. 统一修正全部未定义 CSS 变量引用（`--yellow` → `--amber`、`--tone-warning-*` → `--tone-warn-*`、`--font-mono` → `--mono`，并在 `:root` 补齐 `--text-3`、`--radius-xs`、`--amber-soft`）；新增 CSS 变量完整性与 z-index/特异性单测守卫。
- **修复记录**：`R1.F3b` 已修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/styles.css`（`.composer-dock` 提至 `calc(var(--z-popover) + 2)`、窄屏 `.side-chat-drawer` 提至 `calc(var(--z-popover) + 10)`、`.model-picker-submenu` 收敛为 `calc(var(--z-popover) + 15)`；提升 `button.mobile-force-stop-btn.is-armed` 及 `:hover:not(:disabled)` 特异性；`:root` 补齐 `--text-3`/`--amber-soft`/`--radius-xs` 并修正 `--yellow`→`--amber`、`--font-mono`→`--mono`、`--tone-warning-*`→`--tone-warn-*`）、`src/renderer/components/RemoteGatewaySettings.tsx`（修正 `--tone-warning-text`→`--tone-warn-text`）；回归测试：`tests/r1-f3b-renderer-modals-mobile-css-fixes.test.ts`（含全量无未定义 CSS 变量守卫）。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `styles.css:49-56` `--z-popover: 65`，堆叠序清晰为 `.scroll-to-bottom-btn(20) < .turn-rail-anchor/.chat-selection-toolbar(65) < .composer-dock(67) < 窄屏 .side-chat-drawer(75) < .model-picker-submenu(80) < --z-drawer(850)/--z-modal(900)/--z-confirm(960)/--z-toast(1150)/--z-menu(1200)`；`button.mobile-force-stop-btn.is-armed:hover:not(:disabled)` 特异性胜过全局 `button:hover:not(:disabled)`；全仓 `.css`/`.tsx`/`.ts` 零未定义暗色变量（单测全量扫描通过）。

### RV-090：[P1-Core][D8] 核心安全与主进程测试守卫存在严重覆盖盲区与假绿风险：`security-and-build-smoke` 漏检 `sandbox:true` 且无构建产物静默早退、主进程/IPC 零运行时单测、`terminal-manager` 覆测极薄

- **位置**：`tests/security-and-build-smoke.test.ts:408-414, 435-443, 455-496`; `tests/fixtures/round1/main.cjs:98-102`; `tests/terminal-manager.test.ts:1-35`; `tests/p7-approval-rules.test.ts:603-605`
- **触发条件**：执行 `npm run test:run` 进行发布门禁与安全回归验证。
- **实际后果与源码证据**：
  - `tests/security-and-build-smoke.test.ts:435-443` 仅断言 `contextIsolation: true` 与 `nodeIntegration: false`，漏检 `sandbox: true` 且未禁止 `sandbox: false`；同时 `tests/fixtures/round1/main.cjs:98-99` 在夹具内自行硬编码 `sandbox: true`，导致生产窗口 `src/main/index.ts:262` 的 `sandbox: false` 漏洞（`RV-001`）与主窗缺 CSP/缺 `will-redirect` 在测试门禁下全绿放行。
  - `tests/security-and-build-smoke.test.ts:460-463` 在 `out/main/index.js` 不存在时直接 `return` 跳过全部构建产物断言，在干净检出只跑 `npm run test:run` 时形成构建校验假绿。
  - `src/main/ipc/registerIpc.ts`（712 行）与 `src/main/index.ts`（719 行）在全仓 94 个 Vitest 测试文件中 **0 次运行时导入**，所有 IPC 安全校验（`evt.sender`/`mainFrame`、`remoteSocket*` 跨窗所有权与销毁竞态、`openExternalUrl` 协议校验）仅靠静态源码字符串 grep 兜底，导致 `RV-005`/`RV-006` 漏检。
  - `tests/terminal-manager.test.ts` 全文仅 35 行 1 个用例且调同步 `disposeAll()` 未等待 `disposeAllAsync()` 验子进程退出，漏测 `resize(NaN)`、自然 `onExit` 与异常分支；`tests/p7-approval-rules.test.ts:603-605` 漏测 `ApprovalAuditLogger` 轮转与坏行跳过；此外 `SettingsModal`/`GlobalPluginDock`/`RemoteGatewaySettings`/`RemoteHostConnectView`/`UsageReportModal`/`OnboardingWizardModal` 等核心弹窗组件均无真实渲染行为测试（全靠纯 helper + `readFileSync`）。
- **修复方向**：
  1. 在 `tests/security-and-build-smoke.test.ts` 强制断言 `src/main/index.ts` 启用 `sandbox: true`（且零 `sandbox: false`）并覆盖 CSP/`will-redirect`；为无构建产物场景改用显式环境门控或独立构建校验步骤，杜绝静默早退假绿；
  2. 为 `registerIpcBridge` 补充基于 mock Electron `ipcMain`/`BrowserWindow` 的真实运行时单测（覆盖发送方/mainFrame 拒绝、socket 跨窗隔离与销毁态保护、`openExternalUrl` 恶意协议拒绝）；
  3. 扩充 `tests/terminal-manager.test.ts`（`disposeAllAsync`、`NaN` 缩放、`onExit`、未知 ID 安全降级）与 `ApprovalAuditLogger` 轮转/坏行测试，并在 `round1-browser.test.ts` 或行为测试中补齐高危弹窗核心交互回归。
- **修复记录**：`R1.F1` + `R1.F1d` 已联合收口（`fixed-pending-verify`）：`tests/security-and-build-smoke.test.ts` 强制校验 `sandbox: true`/CSP/`will-redirect` 与 `electron-builder.yml` 打包契约并支持 `PATCHBAY_REQUIRE_BUILD_ARTIFACTS=1` 强验且校验构建产物无 `sandbox:false`；`tests/r1-f1-main-ipc-security.test.ts` 补齐 `registerIpcBridge` 非法 `sender`/`mainFrame`/非白名单方法与 `remoteSocket*`/`openExternalUrl`/`remoteHostPair` 运行时单测；`tests/terminal-manager.test.ts` 补齐 `disposeAllAsync`、`NaN` 缩放钳制（同步修复 `TerminalManager.resize` `Number.isFinite` 守卫）与未知 ID 降级单测；`tests/p7-approval-rules.test.ts` 补齐 `ApprovalAuditLogger` 3 文件轮转、坏行跳过与 EPERM 容错单测。高危渲染组件/CSS 守卫测试按归属随 `R1.F2`/`R1.F3`/`R1.F3b` 对应条目落地。
- **独立复审结论**：`R1.V1` 核验通过（`verified-closed`）。实证 `tests/security-and-build-smoke.test.ts:435-516`（含实跑 `PATCHBAY_REQUIRE_BUILD_ARTIFACTS=1` 6/6 通过）、`tests/r1-f1-main-ipc-security.test.ts`（真实导入 `registerIpcBridge` 运行时验证）、`tests/terminal-manager.test.ts` 与 `tests/p7-approval-rules.test.ts` 均消除零断言假绿并真实覆测主进程与核心边界。

### RV-091：[P1-NonCore][D4] `UsageReportModal` 报表与配额共用 `Promise.all` 易被配额失败拖垮，无效日期早退未作废在途请求且切主机残留筛选

- **位置**：`src/renderer/components/UsageReportModal.tsx:130, 168-220, 424-463`
- **触发条件**：打开全局用量报表时本机或远端配额查询超时/报错；或在加载中途切至无效自定义日期范围；或关闭报表后切换远程主机再重开；或连点导出 CSV/JSON。
- **实际后果与源码证据**：
  - `UsageReportModal.tsx:178-181` 将 `getUsageReport` 与 `getEngineQuotas` 绑定在同一 `Promise.all`，任一配额探针失败即抛出进入 `catch`，阻断本已成功的 SQLite 账本数据展示；且每次翻页/换筛选都会重调配额接口。
  - L170-173 校验 `dateRangeError` 提前返回时未递增 `requestSeqRef.current`，前序在途请求回来会覆写报错并渲染旧筛选数据；`UsageAnalyticsContent` 在 `active=false` 时仍挂载，切主机不重置 `knownEngineModels`/`projectId`/`sessionId`/`report`；L424 `handleExport` 缺同步 `inFlightRef` 锁与卸载守卫。
- **修复方向**：
  - 改用 `Promise.allSettled` 将报表账本与配额刷新彻底解耦（仅首次打开或手动刷新时重拉配额）；无效日期分支递增 `requestSeqRef`；监听主机切换重置筛选与模型列表；为 `handleExport` 补同步锁。
- **修复记录**：`R1.F3b` 已顺手修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/components/UsageReportModal.tsx`（以 `Promise.allSettled` 与 `quotasLoadedRef` 将配额探测与 SQLite 账本解耦；无效日期分支递增 `requestSeqRef` 并复位 `loading`；监听 `hostSessionKey` 切换重置筛选/模型表/缓存；`handleExport` 补 `exportInFlightRef` 锁与 `mountedRef`）；回归测试：`tests/r1-f3b-renderer-modals-mobile-css-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `UsageReportModal.tsx:155-296` 已解耦配额与账本、无效日期作废在途请求、切主机清筛选与模型缓存并保护导出并发；回归单测通过。

### RV-092：[P1-NonCore][D1] `CliHistoryImportModal` 筛选与提交范围不一致、关窗未作废扫描；`OnboardingWizardModal` IDE 探测竞态覆写手选预设与向导跳转异常

- **位置**：`src/renderer/components/CliHistoryImportModal.tsx:190-198, 221-227, 255-355, 370`; `src/renderer/components/OnboardingWizardModal.tsx:77-90, 120-137, 175-181, 213-219, 266-311, 317, 662`
- **触发条件**：
  1. `CliHistoryImportModal` 扫描自动勾选后按引擎或关键词筛选，再点「批量导入已选」；或扫描中按 Esc 关窗；或导入后点击已归档会话「查看会话」；
  2. `OnboardingWizardModal` 后台 IDE 探测慢于用户手动选择，或「打开完整设置中心」时 `handleSkip()` 保存失败，或本机已配置 `cursor` 预设。
- **实际后果与源码证据**：
  - `CliHistoryImportModal.tsx:170-177, 221-227, 286-296`：「全选」只作用于 `visibleImportable`，但提交按全量 `selectedHashes` 执行，会误导入被筛选隐藏的候选会话；关闭弹窗（L191）未递增 `scanSeqRef` 且重开保留旧 `scanResult`/`query`；`handleImportSelected` 与选路径缺 `inFlightRef` 锁，L338 导入后重扫未受 `scanSeqRef` 守卫；L348 `handleOpenImportedSession` 缺 `try/catch` 且按当前复选框决定是否展开已归档栏。
  - `OnboardingWizardModal.tsx:77-90`：`loadIdePresets` 无 `seq`/用户触碰标记，慢返回会覆写手选 `idePreset`；L303-306 `handleOpenFullSettings` 在 `handleSkip()` 失败时仍调用 `setSettingsOpen(true)` 叠开两个弹窗；L175/213 浏览按钮缺 `try/catch` 与防连点；L317 `ModalShell` 未传 `probing` 允许探测期与 `handleSkip` 并发改设置；L122 遗漏 `'cursor'` 预设卡且 L662 文案写「设置 → 常规」（实际入口在「设置 → 审阅与终端」）。
- **修复方向**：
  - `CliHistoryImportModal` 将提交范围对齐可见已选项（或显式提示隐藏已选数并允许一键清空）、关窗作废 `scanSeqRef` 并重置筛选、补同步锁与 `try/catch`；
  - `OnboardingWizardModal` 为 IDE 探测补 `seq` 与 `ideTouched` 守卫、`handleSkip` 返回成功布尔控制设置中心打开、补 `cursor` 卡片与正确文案。
- **修复记录**：`R1.F3b` 已顺手修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/components/CliHistoryImportModal.tsx`（`selectedCandidates` 对齐 `visibleImportable`；关窗递增 `scanSeqRef` 并重置筛选与缓存；补 `pickInFlightRef`/`importInFlightRef` 与导入后重扫 `scanSeqRef` 守卫；`handleOpenImportedSession` 补 `try/catch` 并按实际会话归档态展开）、`src/renderer/components/OnboardingWizardModal.tsx`（补 `ideSeqRef`/`ideTouchedRef` 防止慢探测覆写手选预设；补 `cursor` 预设卡；`handleSkip` 返回成功布尔控制 `setSettingsOpen(true)`；浏览按钮补锁与 `try/catch`；`ModalShell` 传 `busy={saving || probing}`；修正指引文案为「设置 → 审阅与终端」）；回归测试：`tests/r1-f3b-renderer-modals-mobile-css-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `CliHistoryImportModal.tsx:199-420` 与 `OnboardingWizardModal.tsx:85-370` 筛选范围对齐、扫描作废、IDE 探测防覆写、跳过失败不叠开设置与 `cursor` 卡片/文案修正均已落地；回归单测通过。

### RV-093：[P1-NonCore][D6] 移动端 PWA 软键盘视口与灯箱安全区适配不足、窄屏聊天二级头溢出、`manifest.webmanifest` 锁竖屏冲突及多处触屏 `:hover` 粘滞

- **位置**：`src/renderer/mobile/mobile.css:7, 301, 401, 870-913, 945, 953, 1345, 1750, 1887, 1928-1962`; `src/renderer/styles.css:4964, 5009, 5014, 8179-8208`; `src/renderer/public/manifest.webmanifest:8, 11-24`
- **触发条件**：在 iOS Safari / 320–375px 窄屏手机或安装为 Android Standalone PWA 横屏旋转时操作对话与图片灯箱。
- **实际后果与源码证据**：
  - `mobile.css:7, 301` 仅依赖 `100dvh` 而无 `visualViewport.height` 动态变量回退（iOS Safari 软键盘弹出不收缩 `100dvh` 易遮挡底部输入框/按钮）；`ModalShell` 与图片灯箱（`styles.css:4964, 5009, 5014, 8200`）仍用 `vh` 且缺 `env(safe-area-inset-*)`。
  - `mobile.css:870-913` `.mobile-chat-header-sub` 缺 `flex-wrap: wrap` 或横向滚动，320–375px 窄屏下 3 个模式按钮 + 上下文 badge 会右侧裁切；`.mobile-composer`（L1345）与 `.mobile-tabbar`（L1750）双重叠加 `env(safe-area-inset-bottom)` 产生冗余底部留白。
  - `manifest.webmanifest:8` 硬编码 `"orientation": "portrait-primary"`，与 `mobileViewport.ts:27` 横屏保活及 `mobile.css:1741` 横屏安全区适配冲突；图标仅含 `256x256` PNG 与 SVG（缺 `192x192`/`512x512` 与 `maskable`）。
  - `mobile.css:1928-1962` 的 `@media (hover: none)` 遗漏 `.mobile-net-retry-btn`/`.mobile-load-earlier-btn`/`.mobile-scroll-bottom-btn`/`.mobile-sheet-btn` 与多处 `.ghost` 按钮，触屏点击后残留 `:hover` 背景色。
- **修复方向**：
  - 将 `manifest.webmanifest:8` 调整为 `"orientation": "any"`（或移除硬锁定），补齐窄屏 `.mobile-chat-header-sub` 换行/滚动与条件安全区留白，扩展 `@media (hover: none)` 覆盖全部移动端按钮，并为灯箱/模态框迁移 `dvh` 与安全区内边距（视口适配同步接入 `visualViewport` 监听）。
- **修复记录**：`R1.F3b` 已顺手修复（置 `fixed-pending-verify`）。变更文件：`src/renderer/mobile/mobileViewport.ts`（新增 `bindMobileVisualViewportHeight` 同步 `--mobile-vvh`）并接入 `MobilePwaShell.tsx`/`RemotePairingGate.tsx`、`src/renderer/mobile/mobile.css`（`.mobile-gate`/`.mobile-shell` 接入 `var(--mobile-vvh, 100dvh)`、`.mobile-chat-header-sub` 补 `flex-wrap: wrap`、条件化 `.mobile-shell.is-tabbar-hidden .mobile-composer` 底部安全区避免双倍留白、扩展 `@media (hover: none)` 覆盖全部移动按钮）、`src/renderer/styles.css`（`.modal-backdrop`/`.modal-card`/灯箱迁移 `dvh`/`--mobile-vvh` 与 `safe-area-inset-*`）、`src/renderer/public/manifest.webmanifest`（`orientation` 改为 `any` 并补 `maskable` 图标声明）；回归测试：`tests/r1-f3b-renderer-modals-mobile-css-fixes.test.ts`。
- **独立复审结论**：`R1.V2` 核验通过（`verified-closed`）。实证 `mobileViewport.ts:83-109`、`MobilePwaShell.tsx:122,227`、`RemotePairingGate.tsx:120-125`、`mobile.css`、`styles.css` 与 `manifest.webmanifest` 软键盘视口变量绑定/卸载清理、窄屏换行、条件安全区、触屏 hover 覆盖与横屏策略全部一致；回归单测通过。

### RV-094：[P2][D5] 弹窗、图表与辅助工具次级性能及边界卫生汇总（`TokenSpeedChart`、`tokenSpeedHelpers`、`settingsHelpers`、`usageReportHelpers`、`remoteHostHelpers`、`qrSvg`、`webview.d.ts`）

- **位置**：`src/renderer/components/{TokenSpeedChart,RemoteHostConnectView,OnboardingWizardModal}.tsx`; `src/renderer/utils/{tokenSpeedHelpers,settingsHelpers,usageReportHelpers,remoteHostHelpers,pluginDockHelpers,qrSvg}.ts`; `src/renderer/types/webview.d.ts`
- **触发条件与源码证据**：
  1. `TokenSpeedChart.tsx:124, 144, 167, 207-210`：空闲态（`!isSending`）每帧渲染调用 `Date.now()` 击穿 `snapshot`/`series` 两个 `useMemo` 缓存，鼠标悬停柱图每帧重算整段历史消息速度；`avgLinePct` 未校验 `avgTokensPerSec` 为有限正数；
  2. `tokenSpeedHelpers.ts:900-907` & `usageReportHelpers.ts:161-169`：时长格式化在 `59_950ms` / `119_600ms` 存在进位溢出（输出 `"60.0s"` / `"1m60s"`）；
  3. `settingsHelpers.ts:196, 249, 467-476, 505, 527-576, 584-621`：`parseOverridesJsonText`/`rowsToOverridesRecord`/`sortKeysDeep` 未拦截 `__proto__` 键且 JSON 模式对 trim 后重复键静默覆写；`contextRatio` 小数回显被 `Math.round` 舍入；`overridesRecordToRows` 未防 `null` 损坏项；`computeCacheBarSegments` 与 `usageReportHelpers.ts:194-303, 469-497, 648-650` 多处缺少 `Number.isFinite` 防 `NaN` 穿透；`triggerBrowserBlobDownload`（L612-614）在 `click()` 异常时遗留临时 `<a>` DOM；
  4. `qrSvg.ts:515-543`：`renderQrSvg`（当前未接外部输入）未校验/转义 `darkColor`/`lightColor`/`quietZone`/`pixelSize`；`pluginDockHelpers.ts:71, 330, 352` 字典索引未用 `Object.hasOwn`；
  5. `remoteHostHelpers.ts:358, 399-405`：`deriveDefaultHostAlias` 漏判 `[::1]`、`sortProfiles` 未防非有限时间戳；`RemoteHostConnectView.tsx:649-658` 浏览器桌面视图「退出远程连接」缺二次确认；`OnboardingWizardModal.tsx:308, 326` 切至 Remote Host 未标 `onboardingCompleted`、硬编码 `v0.1.0`；`webview.d.ts:33` 将 `allowpopups` 声明为 `string`（HTML 布尔属性传 `"false"` 亦视为真）。
- **修复方向**：发布后或收口余量阶段按需逐项精修。
- **修复记录**：`deferred-p2`（次级性能与边界卫生汇总，不阻断发版）。
- **独立复审结论**：—

### RV-095：[P1-Core][D2] `forkSessionFromMessage` 缺失 `targetEngine` 白名单校验，远端可写入非法引擎名破坏会话持久化与删除/还原流程

- **位置**：`src/core/gateway/RemotePolicyGuard.ts:245-249`; `src/core/services/PatchbayCore.ts:3324-3329`; `src/core/handoff/HandoffPackService.ts:308,338`
- **触发条件**：已配对远端设备调用 `L1` RPC `forkSessionFromMessage({ sourceSessionId, upToMessageId, targetEngine: 'invalid-engine' })`（或 `__proto__` 等非 `'agy' | 'codex'` 字符串）。
- **实际后果与源码证据**：
  - `RemotePolicyGuard.ts:215` 对 `createSession` 校验了 `engine !== 'codex' && engine !== 'agy'`、`360` 对 `switchEmptySessionEngine` 校验了合法引擎、`HandoffPackService.ts:246` 对 `switchSessionEngine` 调用了 `assertValidSwitchTarget`；但 `forkSessionFromMessage` 在 `RemotePolicyGuard.ts:245-249`、`PatchbayCore.ts:3324` 与 `HandoffPackService.ts:308,338` 三层均遗漏 `targetEngine` 校验（且 `Database.ts:254` `sessions.engine` 列无枚举约束）。
  - 传入非法 `targetEngine` 时 `canTryNative` 为 `false`，直接落入 `HandoffPackService.forkSessionFromMessage` 写入非法 `engine` 至 SQLite；此后对该会话调用 `sendPrompt`/`setSessionMode`/`deleteSession`（`PatchbayCore.ts:1361`）乃至全库 `restoreBackupArchive`（`PatchbayCore.ts:3550`）访问 `this.adapters[session.engine]` 均将抛出 `TypeError: Cannot read properties of undefined`，导致毒会话无法正常删除甚至破坏全库维护流程。
- **修复方向**：
  1. 在 `src/core/gateway/RemotePolicyGuard.ts:245-249` 校验 `input.targetEngine == null || input.targetEngine === 'codex' || input.targetEngine === 'agy'`；
  2. 在 `src/core/services/PatchbayCore.ts:3324` 与 `src/core/handoff/HandoffPackService.ts:308` 强制校验 `targetEngine === 'agy' || targetEngine === 'codex'`，非法值立即抛错拒绝；
  3. 补充远端与 Core 层非法 `targetEngine` 分叉被拦截的回归单测。
- **修复记录**：`R2.F1` 已修复（`fixed-pending-verify`）：在 `RemotePolicyGuard.ts`（`forkSessionFromMessage` 远端策略层）、`PatchbayCore.ts`（`forkSessionFromMessage` 及 `createSession` 入口，并对 `deleteSession`/`restoreBackupArchive` 适配器索引加引擎枚举防卫）与 `HandoffPackService.ts`（`forkSessionFromMessage` 持久化前）三层统一强制白名单校验 `targetEngine === 'agy' || targetEngine === 'codex'`；回归测试：`tests/r1-f1d-core-gateway-diff-vcs-fixes.test.ts`（`RV-095 (R2)`）。
- **独立复审结论**：—
