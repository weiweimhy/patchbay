# Patchbay Roadmap（薄索引）

> 本文档遵循三层文档结构，同时完全兼容 `roadmap-runner` 自动推进器解析规范：
> - 全局契约：[architecture.md](architecture.md)
> - 默认验证命令：`npm run typecheck && npm run test:run`
> - 各阶段功能模块级任务、目录落点与定向验证统一沉淀在 `docs/specs/` 对应施工图；跨会话交接见 `docs/handoff/`。

## 当前状态与下一步指针

- **当前阶段**：`P5 已完成代码与自动化全量收口（P5.1–P5.9 全部 10/10 绿灯，暂停待人工实机验收 M-P5.1 / M-P5.2）`
- **最新交接**：[handoff/P5.9-mobile-pwa-and-pairing-gate.md](handoff/P5.9-mobile-pwa-and-pairing-gate.md)（P5 逐面板审计与施工图见 [08-P5全工作台面板体验精修施工图.md](specs/08-P5全工作台面板体验精修施工图.md)）
- **下一步直接执行**：在 `P5.9 [CHECKPOINT]` 开展桌面端（`M-P5.1`）与移动端真机（`M-P5.2`）人工验收，核销后即可规划下一里程碑或发布新版本。

### 人工实机核验清单（不进入 `roadmap-runner` 自动阶段队列）

> 以下项依赖真实桌面 GUI 交互或外部工具安装，由人工择机完成核销，不以 `- [ ] **ID**` 形式阻塞自动流水线：

| 核验编号 | 所属阶段 | 人工核验内容 | 状态 |
|---|---|---|---|
| `M-P0.5.3` | P0.5 | 运行 `npm run dev` 完成 `agy` 与 `codex` 各 1 次 2 轮对话、只读拦截弹窗与冷重启数据核验 | 待手测 |
| `M-P1.1.5` | P1.1 | 多项目并发下验证左栏拖拽固定排序不跳动、跨组移动与状态灯/徽标辨识度 | 待手测 |
| `M-P1.4.6` | P1.4 | 多文件 CM6 内联 Diff Tab 切换、逐块接受/回撤、Undo 与强确认弹窗手感核验 | 待手测 |
| `M-P1.5.6` | P1.5 | 本机安装/配置 `svn.exe` 后针对真实 SVN 工作副本验证 Status / Log / Blame / 安全 Discard | 待实机 |
| `M-P2.5` | P2.5 | P2 收口 `[CHECKPOINT]` 人工 GUI 验收：真实双引擎编排、全局插件跨项目常驻内存与本机外部 IDE 跳转 | 待手测 |
| `M-P3.3` | P3.3 | P3 收口 `[CHECKPOINT]` 人工实机验收：3+ 项目常态内存实测（`250–350MB`）、干净 Windows 安装运行 NSIS/便携版与 `v0.1.0` 发版推送 | 待实机 |
| `M-P4.3b` | P4.3b | P4 收口 `[CHECKPOINT]` 人工真机验收：手机 PWA 与副机 Remote Host 经私网隧道端到端实测与吊销演练 | 待真机实测 |
| `M-P5.1` | P5.9 | P5 桌面端实机验收：`1080px`/`1280x720`/`1920x1080` 四区防裁切、TitleBar/Remote 状态条防重叠、左栏右键与拖拽、中栏虚拟滚动与审批预览、右栏 CM6 Diff 增量更新/Hunk 导航/保活终端与设置/报表/插件栏手感 | 待手测 |
| `M-P5.2` | P5.9 | P5 移动端真机验收：iOS/Android 真机配对 8 位格式化与连通测试、`16px` 防缩放与相册选图、退出二次确认、固定审批浮层二段防误点与 Diff 行号横滚高亮 | 待真机实测 |

---

## 一、大阶段全景规划（Macro Roadmap）

| 阶段 | 阶段主题 | 目标周期 | 自动阶段进度 | 核心交付目标 | 退出门禁（Exit Gate） | 单阶段施工图 |
|---|---|---|---|---|---|---|
| **立项** | 背景定稿与协议 PoC | 已完成 | 4 / 4 | 15 项痛点、产品边界、双 CLI 协议实测与三层文档基座 | 架构与协议基线文档定稿 | [01-背景与需求边界](specs/01-背景与需求边界.md) · [02-CLI协议PoC实测基线](specs/02-CLI协议PoC实测基线.md) |
| **P0** | 底座与双引擎协议闭环 | 第 1 周 | 5 / 5 *(待 M-P0.5.3)* | Electron + React 19 + TS（`src/core/` 零 Electron + `IPatchbayTransport`）、SQLite 7 表、`agy`/`codex` 双引擎对话与入库 | `typecheck` + `test` + `build` 全绿；双引擎只读冒烟通过；完成人工 GUI 核验 | [03-P0底座施工图](specs/03-P0底座施工图.md) |
| **P1** | 核心工作台、内联 Diff 与双 VCS | 第 2–4 周 | 6 / 6 *(待 3 项手测)* | 固定单层分组左栏 + 看板、模式锁 + 中文链接拦截、独立右栏 + 终端、CM6 全文内联 Diff、Git/SVN 视图、双阈值压缩 + TTL | 自动化单测全绿；无会话独立操作右栏；Git/SVN 与 Diff/Undo 实测无异常 | [04-P1工作台与Diff施工图](specs/04-P1工作台与Diff施工图.md) |
| **P2** | 跨 Agent 编排、全局插件与报表 | 第 5–6 周 | 8 / 8 *(待 M-P2.5)* | 声明式跨 Agent 流水线、会话切引擎交接包、Global Plugin Dock、多维 Token/缓存报表、外部 IDE 一键定位 | 跑通「`agy` 实现 → `codex` 只读 Review」；全局插件跨项目常驻；账单与 IDE 定位可用 | [05-P2编排与插件施工图](specs/05-P2编排与插件施工图.md) |
| **P3** | 性能治理、加固与开源首版 | 第 7 周 | 5 / 5 *(待 M-P3.3)* | 虚拟滚动/懒回收内存达 `250–350MB`、防孤儿进程与恢复、Windows 边界硬化、NSIS/便携版打包、CI 与 `v0.1.0` | 多会话内存达标、零孤儿进程、CI 全绿、干净 Windows 安装运行 | [06-P3打磨与开源发布施工图](specs/06-P3打磨与开源发布施工图.md) |
| **P4** | 远程访问与多端协同 *(远期扩展)* | 首版后按需 | 5 / 5 *(待 M-P4.3b)* | `127.0.0.1` HTTP/WS 安全网关与设备配对吊销、零信任隧道 + `WebSocketTransport` 追帧、手机轻量 PWA 与副机 Remote Host | 手机经私网隧道安全审批、弱网按 `seq` 追帧；副机免配环境直连主力机 | [07-P4远程访问与多端施工图](specs/07-P4远程访问与多端施工图.md) |
| **P5** | 全工作台面板精修与视觉一致性 | 按需连续推进 | 10 / 10 *(待 M-P5.1/5.2)* | 统一 Obsidian Token 与 `ConfirmDialog`/`ModalShell`/`ToastHost` 原语、四区窄屏自适应防裁切与 TitleBar 防重叠、左/中/右/插件/弹窗/移动端逐面板 P0/P1 精修（零新依赖、零 Schema 变更） | 全仓零 `window.confirm`、`typecheck` + `test` + `build` 全绿、既有架构与浏览器集成测试零回归、完成桌面与移动真机抽检 | [08-P5全工作台面板体验精修施工图](specs/08-P5全工作台面板体验精修施工图.md) |

### 推进原则

1. **三层解耦 + 单阶段可自动执行**：`docs/Roadmap.md` 保持薄索引，每条待执行阶段均控制在单 Worker 10–15 分钟可完成且可通过确定性命令自证的垂直切片粒度；模块细项统一维护在 `docs/specs/`。
2. **先 `[PLAN]` 冻结再编码**：每个大阶段以 `[PLAN] [CHECKPOINT]` 起步，先由人工拍板依赖授权、SQLite Schema 迁移与互斥架构选项，避免自动 Worker 触发越权红线阻塞。
3. **严守系统不变量**：绝不往用户业务仓落盘临时文件、绝不手改 `src/core/adapters/codex/generated/`、绝不在 `src/core/` 引入 `electron`、绝不做全能编辑器/LSP/内置重型浏览器（详见 [AGENTS.md](../AGENTS.md)）。

---

## 二、可执行阶段队列（`roadmap-runner` 兼容格式）

### 立项准备（已完成）

- [x] **Pre.1** 痛点全景核实与产品范围边界定稿 | Spec: [01-背景与需求边界.md](specs/01-背景与需求边界.md)
- [x] **Pre.2** 本机 `agy acp` 与 `codex app-server` / `exec --json` 协议 PoC 实测 | Spec: [02-CLI协议PoC实测基线.md](specs/02-CLI协议PoC实测基线.md)
- [x] **Pre.3** 全局架构、四区布局与核心接口契约定稿 | Spec: [architecture.md](architecture.md)
- [x] **Pre.4** 项目目录、`README.md`、`AGENTS.md` 与三层 `docs/` 基座初始化

### P0：底座与双引擎协议闭环（代码与自动化已闭环）

- [x] **P0.1** 仓库与 Electron + Vite 工程骨架（含 Core 零 Electron 解耦与 `IPatchbayTransport`） | Spec: [03-P0底座施工图.md](specs/03-P0底座施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build`
- [x] **P0.2** Codex 契约同步脚本与 CLI 健康探针 | Spec: [03-P0底座施工图.md](specs/03-P0底座施工图.md) | 验收: `npm run typecheck && npm run test:run`
- [x] **P0.3** 私有数据目录、SQLite 7 表与配置管理 | Spec: [03-P0底座施工图.md](specs/03-P0底座施工图.md) | 验收: `npm run test:run -- tests/db-and-settings.test.ts`
- [x] **P0.4** 双引擎协议适配层（`AgyAcpAdapter` & `CodexAppServerAdapter`） | Spec: [03-P0底座施工图.md](specs/03-P0底座施工图.md) | 验收: `npm run typecheck && npm run test:run`
- [x] **P0.5** 极简对话闭环与 Token 落库联调（人工 GUI 抽检见 `M-P0.5.3`） | Spec: [03-P0底座施工图.md](specs/03-P0底座施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build`

### P1：核心工作台、内联 Diff 与双 VCS（代码与自动化已闭环）

- [x] **P1.1** 多项目总控左栏、单层分组与会话治理 *(痛点 #2、#3、#12；GUI 抽检见 `M-P1.1.5`)* | Spec: [04-P1工作台与Diff施工图.md](specs/04-P1工作台与Diff施工图.md) | 验收: `npm run typecheck && npm run test:run`
- [x] **P1.2** 增强对话中栏、模式锁与中文路径拦截 *(痛点 #4、#11、#15)* | Spec: [04-P1工作台与Diff施工图.md](specs/04-P1工作台与Diff施工图.md) | 验收: `npm run test:run -- tests/vcs-and-links.test.ts tests/compact-ttl-export.test.ts`
- [x] **P1.3** 右栏独立工作台基础（文件树 + 只读预览 + 持久化终端） *(痛点 #6)* | Spec: [04-P1工作台与Diff施工图.md](specs/04-P1工作台与Diff施工图.md) | 验收: `npm run test:run -- tests/terminal-manager.test.ts`
- [x] **P1.4** 全文内联 Diff 与 Baseline 快照引擎 *(痛点 #5、#10；GUI 抽检见 `M-P1.4.6`)* | Spec: [04-P1工作台与Diff施工图.md](specs/04-P1工作台与Diff施工图.md) | 验收: `npm run test:run -- tests/diff-and-baseline.test.ts`
- [x] **P1.5** Git & SVN 统一 VCS 视图与历史追溯 *(痛点 #8、#10；SVN 实机见 `M-P1.5.6`)* | Spec: [04-P1工作台与Diff施工图.md](specs/04-P1工作台与Diff施工图.md) | 验收: `npm run test:run -- tests/vcs-and-links.test.ts`
- [x] **P1.6** 双阈值自动压缩、分级 TTL 清理与设置中心 *(痛点 #1、#13)* | Spec: [04-P1工作台与Diff施工图.md](specs/04-P1工作台与Diff施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build`

### P2：跨 Agent 编排、全局插件与可观测报表

- [x] **P2.0** [PLAN] [CHECKPOINT] 基于已拍板决策（零依赖 JSON 模板 / `sessions` 增量迁移 / 受控 `<webview>` 沙箱），在 Spec 中定稿 P2 `IPatchbayTransport` 增量方法签名与事件契约（仅文档冻结，暂停待人工审阅） | Spec: [05-P2编排与插件施工图.md](specs/05-P2编排与插件施工图.md) | 验收: `npm run typecheck` | 交接: [P2.0-p2-contracts-freeze.md](handoff/P2.0-p2-contracts-freeze.md)
- [x] **P2.1a** 实现 `CodexExecAdapter`、编排模板加载器、`WorkflowOrchestrator` 状态机与 2 套内置模板（纯 `src/core/` + 单测） | Spec: [05-P2编排与插件施工图.md](specs/05-P2编排与插件施工图.md) | 验收: `npm run typecheck && npm run test:run` | 交接: [P2.1a-workflow-core-engine.md](handoff/P2.1a-workflow-core-engine.md)
- [x] **P2.1b** 打通编排 Transport/IPC 桥接、中栏 `WorkflowCanvas` 与交接文档抽屉 | Spec: [05-P2编排与插件施工图.md](specs/05-P2编排与插件施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P2.1b-workflow-transport-and-canvas.md](handoff/P2.1b-workflow-transport-and-canvas.md)
- [x] **P2.2** 会话引擎锁定、`sessions` 溯源迁移、`HandoffPackService` 与 `SwitchEngineModal` 双向切引擎续接 | Spec: [05-P2编排与插件施工图.md](specs/05-P2编排与插件施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P2.2-engine-switch-and-handoff.md](handoff/P2.2-engine-switch-and-handoff.md)
- [x] **P2.3a** 实现 `PluginService`（`global_plugins` 仓储/校验）与 Electron `will-attach-webview` 硬沙箱拦截及休眠状态契约 *(痛点 #7)* | Spec: [05-P2编排与插件施工图.md](specs/05-P2编排与插件施工图.md) | 验收: `npm run typecheck && npm run test:run` | 交接: [P2.3a-plugin-service-and-sandbox.md](handoff/P2.3a-plugin-service-and-sandbox.md)
- [x] **P2.3b** 实现最右侧常驻 `GlobalPluginDock`（四区布局、跨项目不卸载重排与管理弹窗） *(痛点 #7)* | Spec: [05-P2编排与插件施工图.md](specs/05-P2编排与插件施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P2.3b-global-plugin-dock-ui.md](handoff/P2.3b-global-plugin-dock-ui.md)
- [x] **P2.4** 多维 Token 账本聚合、`rateLimits`/Tier 缓存、CSV/JSON 导出与 `UsageReportModal` *(痛点 #9)* | Spec: [05-P2编排与插件施工图.md](specs/05-P2编排与插件施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P2.4-usage-analytics-and-report.md](handoff/P2.4-usage-analytics-and-report.md)
- [x] **P2.5** [CHECKPOINT] `ExternalIdeService` 预设/安全转义、全工作台右键接入与设置页集成 *(痛点 #14；收口暂停见 `M-P2.5`)* | Spec: [05-P2编排与插件施工图.md](specs/05-P2编排与插件施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P2.5-external-ide-deep-link.md](handoff/P2.5-external-ide-deep-link.md)

### P3：性能治理、工程加固与开源首版

- [x] **P3.0** [PLAN] [CHECKPOINT] 复核 P2 基线，在 Spec 中起草 P3 内存压测口径、`electron-builder` 依赖清单与开源许可证待拍板方案（仅文档提案，暂停待人工审批） | Spec: [06-P3打磨与开源发布施工图.md](specs/06-P3打磨与开源发布施工图.md) | 验收: `npm run typecheck` | 交接: [P3.0-p3-plan-and-proposals.md](handoff/P3.0-p3-plan-and-proposals.md)
- [x] **P3.1a** 对话流/文件树/Commit Log 零依赖虚拟滚动、CM6 Diff Tab 懒挂载回收与输出流裁剪 *(痛点 #13)* | Spec: [06-P3打磨与开源发布施工图.md](specs/06-P3打磨与开源发布施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P3.1a-render-perf-and-buffers.md](handoff/P3.1a-render-perf-and-buffers.md)
- [x] **P3.1b** Agent CLI 崩溃检测与一键 `resume` 恢复、Windows 进程树退出防孤儿清理及故障单测 *(痛点 #13)* | Spec: [06-P3打磨与开源发布施工图.md](specs/06-P3打磨与开源发布施工图.md) | 验收: `npm run typecheck && npm run test:run` | 交接: [P3.1b-crash-recovery-and-process-cleanup.md](handoff/P3.1b-crash-recovery-and-process-cleanup.md)
- [x] **P3.2** Windows 边界硬化专项（中文空格/长路径/跨盘符/CRLF/BOM/`svn.exe` 缺失）、核心高覆盖单测与安全架构门禁回归 | Spec: [06-P3打磨与开源发布施工图.md](specs/06-P3打磨与开源发布施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P3.2-windows-hardening-and-regression.md](handoff/P3.2-windows-hardening-and-regression.md)
- [x] **P3.3** [CHECKPOINT] `electron-builder` Windows NSIS/便携版配置、首启向导、GitHub Actions CI 与开源文档治理 *(收口暂停见 `M-P3.3`)* | Spec: [06-P3打磨与开源发布施工图.md](specs/06-P3打磨与开源发布施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P3.3-packaging-onboarding-ci-oss.md](handoff/P3.3-packaging-onboarding-ci-oss.md)

### P4：远程访问与多端协同 *(远期扩展)*

- [x] **P4.0** [PLAN] [CHECKPOINT] 复核 P3 稳定版状态，在 Spec 中起草 P4 安全威胁模型、WS 依赖与表迁移清单及网关/PWA 契约草案（仅文档提案，暂停待人工审批） | Spec: [07-P4远程访问与多端施工图.md](specs/07-P4远程访问与多端施工图.md) | 验收: `npm run typecheck` | 交接: [P4.0-p4-plan-and-security-proposals.md](handoff/P4.0-p4-plan-and-security-proposals.md)
- [x] **P4.1** `127.0.0.1` 本地 HTTP/WS 安全网关、一次性配对码与设备 Token 吊销、远端策略与审计日志及安全单测 | Spec: [07-P4远程访问与多端施工图.md](specs/07-P4远程访问与多端施工图.md) | 验收: `npm run typecheck && npm run test:run` | 交接: [P4.1-local-security-gateway.md](handoff/P4.1-local-security-gateway.md)
- [x] **P4.2** `WebSocketTransport` 实现、`EventEnvelope.seq` 断线追帧与审批幂等锁、零信任隧道探测向导及断网追帧单测 | Spec: [07-P4远程访问与多端施工图.md](specs/07-P4远程访问与多端施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P4.2-ws-transport-sync-and-tunnel-wizard.md](handoff/P4.2-ws-transport-sync-and-tunnel-wizard.md)
- [x] **P4.3a** 手机轻量响应式 PWA 视图（Manifest、看板、审批、对话与改动概览）与弱网分页降级 | Spec: [07-P4远程访问与多端施工图.md](specs/07-P4远程访问与多端施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P4.3a-mobile-pwa-and-weak-network.md](handoff/P4.3a-mobile-pwa-and-weak-network.md)
- [x] **P4.3b** [CHECKPOINT] 副机 Remote Host 连接模式（`RemoteHostConnectView` 复用四区工作台）与主机离线重连态 *(收口暂停见 `M-P4.3b`)* | Spec: [07-P4远程访问与多端施工图.md](specs/07-P4远程访问与多端施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P4.3b-remote-host-and-reconnect.md](handoff/P4.3b-remote-host-and-reconnect.md)

### P5：全工作台面板精修与 Obsidian 视觉交互一致性治理 *(零新增依赖 / 零 Schema 变更)*

- [x] **P5.1** 视觉 Token 统一、CSS 死代码与重复规则清理、全局 `ConfirmDialogHost`/`ToastHost`/`ModalShell` 原语与 `:focus-visible` 基线 | Spec: [08-P5全工作台面板体验精修施工图.md](specs/08-P5全工作台面板体验精修施工图.md) | 验收: `npm run typecheck && npm run test:run` | 交接: [P5.1-tokens-and-ui-primitives.md](handoff/P5.1-tokens-and-ui-primitives.md)
- [x] **P5.2** 四区桌面壳层自适应防裁切、TitleBar 与 `RemoteHostStatusBar` 防重叠、分栏 `<webview>` 拖拽保护与 `ContextMenuHost` 键盘/子菜单升级 | Spec: [08-P5全工作台面板体验精修施工图.md](specs/08-P5全工作台面板体验精修施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P5.2-layout-titlebar-and-context-menu.md](handoff/P5.2-layout-titlebar-and-context-menu.md)
- [x] **P5.3** `LeftSidebar` 左侧总控栏全面精修（清零 `window.confirm`、全量右键菜单、跨项目批量移组修复、过滤展开、看板状态灯、拖拽指示线与零抖动浮层） | Spec: [08-P5全工作台面板体验精修施工图.md](specs/08-P5全工作台面板体验精修施工图.md) | 验收: `npm run typecheck && npm run test:run` | 交接: [P5.3-left-sidebar-refinement.md](handoff/P5.3-left-sidebar-refinement.md)
- [x] **P5.4** `ChatPane` 中栏对话流精修（虚拟滚动零抖动与计时器抽离、审批卡片风险分级与原始负载预览、错误横幅语义修复、Markdown 宽表横滚/长代码折叠与空态优化） | Spec: [08-P5全工作台面板体验精修施工图.md](specs/08-P5全工作台面板体验精修施工图.md) | 验收: `npm run typecheck && npm run test:run` | 交接: [P5.4-chat-pane-refinement.md](handoff/P5.4-chat-pane-refinement.md)
- [x] **P5.5** `PromptComposer` 生成态与窄宽/草稿持久化打磨、`WorkflowCanvas` 与 `SwitchEngineModal` Obsidian 视觉统一及单一 `HandoffDrawer` 收口 | Spec: [08-P5全工作台面板体验精修施工图.md](specs/08-P5全工作台面板体验精修施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P5.5-composer-workflow-switch.md](handoff/P5.5-composer-workflow-switch.md)
- [x] **P5.6** `RightWorkbench`（Tab 滚轮/中键/批量关、文件树展开子目录并行刷新与搜索、只读语法高亮粘滞预览）与 `CodeMirrorDiffView`（CM6 增量更新、Commit Hunk 解析、`contentOmitted` 与 `F7` 块导航）精修 | Spec: [08-P5全工作台面板体验精修施工图.md](specs/08-P5全工作台面板体验精修施工图.md) | 验收: `npm run typecheck && npm run test:run` | 交接: [P5.6-workbench-tree-and-diff.md](handoff/P5.6-workbench-tree-and-diff.md)
- [x] **P5.7** `VcsPanel`（Git 三态分组/整行点开 Diff/Log 搜索与 loading/文件历史跳转/Blame 横滚与持久 Undo 条）与 `TerminalPanel`（切 Tab 保活 xterm/选区 `Ctrl+C` 复制与右键菜单/状态与 16 色主题）精修 | Spec: [08-P5全工作台面板体验精修施工图.md](specs/08-P5全工作台面板体验精修施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P5.7-vcs-and-terminal.md](handoff/P5.7-vcs-and-terminal.md)
- [x] **P5.8a** `GlobalPluginDock`（状态回传图标轨、崩溃重建沙箱、去白闪与即时校验）、`SettingsModal`（Dirty 保护、远程全禁、可视化 Context 覆写与 Cache 容量图）与 `RemoteGatewaySettings` 高危确认及交互精修 | Spec: [08-P5全工作台面板体验精修施工图.md](specs/08-P5全工作台面板体验精修施工图.md) | 验收: `npm run typecheck && npm run test:run` | 交接: [P5.8a-plugin-dock-and-settings.md](handoff/P5.8a-plugin-dock-and-settings.md)
- [x] **P5.8b** `UsageReportModal`（纯 CSS 柱状图根除 SVG 文字拉伸、堆叠占比防溢出与响应式降列）、`OnboardingWizardModal`（`Esc`/步骤条/CLI 复制命令）与 `RemoteHostConnectView`（修复重命名 `Esc` 冒泡与浏览器断线恢复）精修 | Spec: [08-P5全工作台面板体验精修施工图.md](specs/08-P5全工作台面板体验精修施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P5.8b-usage-onboarding-and-remote-host.md](handoff/P5.8b-usage-onboarding-and-remote-host.md)
- [x] **P5.9** [CHECKPOINT] 移动端 PWA 与 `RemotePairingGate` 全面精修（退出二次确认、固定审批浮层防误点、`16px` 防 iOS 缩放与相册选图、VCS Diff 截断/行号与配对防呆）及全工作台回归收口 *(收口暂停见 `M-P5.1` / `M-P5.2`)* | Spec: [08-P5全工作台面板体验精修施工图.md](specs/08-P5全工作台面板体验精修施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P5.9-mobile-pwa-and-pairing-gate.md](handoff/P5.9-mobile-pwa-and-pairing-gate.md)

---

## 三、15 项核心痛点与施工图任务对照

| 痛点 # | 核心痛点摘要 | 落地阶段与施工图模块编号 |
|---|---|---|
| #1 | 缺少清晰持续的 Context 上下文监控 | `P0.5`（`P0.5.2` 顶栏进度条）+ `P1.6`（`P1.6.1` 双阈值自动压缩联动） |
| #2 | 左侧项目树顺序跳动 | `P0.3`（`P0.3.2` 排序落库）+ `P1.1`（`P1.1.1`/`P1.1.3` 固定自定义拖拽排序） |
| #3 | 跨项目会话易漏看、Pinned 无项目徽标 | `P1.1`（`P1.1.2`/`P1.1.3` 跨项目看板强制 `[项目徽标]` + 状态灯） |
| #4 | Markdown 链接跳转错误、中文路径异常 | `P1.2`（`P1.2.1`/`P1.2.3` UTF-8 解码 + 站内右栏精准定位） |
| #5 | 代码对比缺少 IDE 风格全文内联逐块 Diff | `P1.4`（`P1.4.1`–`P1.4.4` CM6 `unifiedMergeView` + Baseline + 逐 Hunk/Undo） |
| #6 | 无会话时右侧工作台无法打开 | `P1.3`（`P1.3.1`–`P1.3.4` 右栏绑定项目与会话彻底解耦） |
| #7 | 自定义插件无法全局固定 | `P2.3a` + `P2.3b`（最右侧 Global Plugin Dock） |
| #8 | 写死 Git 不支持 SVN；缺少 Log/History/Blame | `P1.5`（`P1.5.1`–`P1.5.4` Git & SVN `--xml` 统一抽象 + Log/History/Blame） |
| #9 | 缺少精细 Token 与缓存命中率统计 | `P0.3`/`P0.5`（永久入库）+ `P2.4`（多维可视化报表） |
| #10 | Discard 高危操作无二次确认 | `P1.4`（Diff 软删 Undo）+ `P1.5`（VCS Discard 强确认 + `trash/`） |
| #11 | 缺少一键只读模式锁 | `P0.4`（底层权限映射）+ `P1.2`（常驻三档模式锁） |
| #12 | 历史会话缺少标签与批量整理 | `P1.1`（Tag 标签体系 + 多选批量归档/操作） |
| #13 | 重型特性叠加导致高内存与卡顿 | `P1.6`（TTL 清理）+ `P3.1a`/`P3.1b`（虚拟滚动、懒回收、防孤儿与 `250–350MB` 治理） |
| #14 | Worktree 隔离与外部 IDE 割裂 | 全程直连工作区 + 私有目录隔离 + `P2.5`（外部 IDE 一键定位） |
| #15 | 整段对话难以导出 Markdown | `P1.2`（`P1.2.2`/`P1.2.3` 干净 GFM Markdown 一键导出） |
