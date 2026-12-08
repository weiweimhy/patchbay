# Patchbay Roadmap（薄索引）

> 本文档遵循三层文档结构，同时完全兼容 `roadmap-runner` 自动推进器解析规范：
> - 全局契约：[architecture.md](architecture.md)
> - 默认验证命令：`npm run typecheck && npm run test:run`
> - 各阶段功能模块级任务、目录落点与定向验证统一沉淀在 `docs/specs/` 对应施工图；跨会话交接见 `docs/handoff/`。

## 当前状态与下一步指针

- **当前阶段**：`待启动 R1.1（P0–P7 自动阶段已全部闭环，进入发布前全量代码审查与质量收敛循环 R）`
- **最新交接**：[handoff/P7.8-multi-window-and-p7-closure.md](handoff/P7.8-multi-window-and-p7-closure.md)（发布审查施工图见 [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md)，问题台账见 [reviews/release-review-ledger.md](reviews/release-review-ledger.md)）
- **下一步直接执行**：启动 `roadmap-runner` 自动推进 `R1.1`（全仓 8 维度代码审查 → 落盘问题台账 → 按台账修复并补回归测试 → 独立对抗复审 → 未达标自动循环直至满足发布标准）。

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
| `M-P6.1` | P6.9 | P6 桌面端全链路核验：折右栏自动展开与 ``Ctrl+` `` 终端直达、左栏行级拖拽与分组排序、中栏会话内搜索/流式长代码实时可见/回到底部稳固吸底、右栏会话变更总览/文件内搜索与跳行/折叠未改行/切 Tab 保滚、300px 窄宽 Blame 与终端 `Ctrl+F`/字号持久、设置与报表防呆 | 待手测 |
| `M-P6.2` | P6.9 | P6 移动端真机核验：配对页软键盘完整可滚与零草稿残留退出、横屏看 Diff 锁定移动态、二段确认琥珀色不丢高亮、切 Tab 保活待发图片与滚动位、输入直点发送无漂移及审批浮层折叠 | 待真机实测 |
| `M-P7.1` | P7.8 | P7 运行守护实机核验：运行中关窗保护弹窗与托盘最小化/恢复、窗口失焦 OS 原生通知点击直达与 DND 静默、追问队列连续发送与异常暂停、看门狗告警与 Workflow 预算熔断、长会话轮次大纲跳转与项目审批白名单放行/高危拦截 | 待手测 |
| `M-P7.2` | P7.8 | P7 数据与多窗实机核验：`.patchbay-backup.json.gz` 导出与安全还原往返、扫描导入本机真实 `codex`/`agy` 历史且零脏文本泄漏、右键新窗口打开项目与独立弹出审阅窗双屏并行互不干扰 | 待手测 |
| `M-R.FINAL` | R.FINAL | 发布前最终人工签收：审阅 `docs/reviews/release-readiness-report.md` 已知局限清单，在干净 Windows 环境运行 `dist:win` 生成的 NSIS/便携版安装包并抽检双引擎核心链路，确认后打 Tag 发版 | 待终审实机 |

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
| **P6** | 深度体验升级与状态稳定性治理 | 按需连续推进 | 9 / 9 *(待 M-P6.1/6.2)* | 根除全仓并发竞态/卸载丢状态/焦点穿透与窄宽截断；补齐会话内与文件/终端内搜索、桌面端会话变更总览、CM6 折叠未改行、左栏分组排序、Workflow 实时耗时、设置/报表防呆与移动端保活零残留（零新依赖、零 Schema 变更） | `typecheck` + `test` + `build` 全绿、既有 42 套与 P6 新增单测零回归、完成桌面与移动真机核验 | [09-P6深度体验升级与状态稳定性施工图](specs/09-P6深度体验升级与状态稳定性施工图.md) |
| **P7** | 防事故守护、长程运行效率与多窗审阅闭环 | 按需连续推进 | 8 / 8 *(待 M-P7.1/7.2)* | 基于主流 AI 客户端社区痛点补齐关窗保护与系统托盘、OS 原生通知/DND、运行中追问队列、Thinking 假死看门狗与 Workflow 预算熔断、长会话轮次大纲与外部手改回撤强护栏、项目/会话级审批白名单与高危硬拦截、本地轮转备份与安全还原、本机 CLI 历史干净导入及多窗口/独立审阅窗（零新依赖、零 Schema 变更） | `typecheck` + `test` + `build` 全绿、既有全部静态与功能单测零回归、完成 P7 实机核验 `M-P7.1`/`M-P7.2` | [10-P7防事故守护与长程运行效率施工图](specs/10-P7防事故守护与长程运行效率施工图.md) |
| **R** | 发布前全量代码审查与质量收敛循环 | 发布前自动收敛 | 0 / 15 *(未达标自动循环，上限 4 轮)* | 由 `agy` 按 8 大维度（正确性/安全/数据恢复/并发/资源性能/Windows跨端/交互/发布工程）全量审查全仓代码，发现写入台账、按台账修复并补回归测试、独立对抗复审，未达标自动循环直至清零 `P0` 与 `P1-Core` | `Open P0 == 0`、`Open P1-Core == 0`、`fixed-pending-verify == 0`、`P1-NonCore` 豁免 `≤ 3`、`typecheck` + `test:run` + `build` + `pack:dir` 全绿、11 条系统不变量零违背、产出发布总评并经 `R.FINAL [CHECKPOINT]` 交人工终审 `M-R.FINAL` | [11-发布前全量代码审查与收敛施工图](specs/11-发布前全量代码审查与收敛施工图.md) |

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

### P6：全工作台深度体验升级、状态稳定性治理与高频审阅效率闭环 *(零新增依赖 / 零 Schema 变更)*

- [x] **P6.1** 桌面壳层、全局反馈原语与跨面板联动加固（`ModalShell` Portal/双周期焦点、`ToastHost` 避让与双暂停优先级、`ContextMenuHost` 外部不回抢焦点、模态态拦截快捷键、``Ctrl+` `` 终端直达、`ensureRightVisible` 联动与 TitleBar 待审批胶囊） | Spec: [09-P6深度体验升级与状态稳定性施工图.md](specs/09-P6深度体验升级与状态稳定性施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P6.1-shell-primitives-and-shortcuts.md](handoff/P6.1-shell-primitives-and-shortcuts.md)
- [x] **P6.2** `LeftSidebar` 左侧总控栏拖拽/筛选/批量治理与并发加固（项目拖拽下沉行级与 `onDragLeave`、筛选态临时折叠不写库、Remote `neverExpire` 门禁、批量幽灵裁剪/可见全选与 `unpin`/`unarchive`/`remove-tag`、`workspaceSyncSeq` 防覆盖、分组排序接线与 `:focus-within`/看板/单项目折叠打磨） | Spec: [09-P6深度体验升级与状态稳定性施工图.md](specs/09-P6深度体验升级与状态稳定性施工图.md) | 验收: `npm run typecheck && npm run test:run` | 交接: [P6.2-left-sidebar-governance.md](handoff/P6.2-left-sidebar-governance.md)
- [x] **P6.3** `ChatPane` 虚拟滚动稳固吸底、会话内搜索与流式渲染稳定性升级（`loadSession` 序号防竞态、两段式追底与会话滚动锚点记忆、流式未闭合代码块保护与展开态跨卸载记忆、流式节流与图片自适应、轻量 `Ctrl+F` 会话内搜索及 Quick Launcher 防丢草稿） | Spec: [09-P6深度体验升级与状态稳定性施工图.md](specs/09-P6深度体验升级与状态稳定性施工图.md) | 验收: `npm run typecheck && npm run test:run` | 交接: [P6.3-chat-scroll-search-streaming.md](handoff/P6.3-chat-scroll-search-streaming.md)
- [x] **P6.4** `ChatPane` 审批/工具/压缩/导出与链接链路闭环（`/compact` 防重入与窗口状态重置、`<ApprovalRowCard>` memo 与安全「全部拒绝」、工具报错直展与复制、GFM 自适应围栏导出、`mailto:`/`#anchor` 链接修复、远端 `auto` 降级提示、不可恢复红卡可关与 IME/剪贴板加固） | Spec: [09-P6深度体验升级与状态稳定性施工图.md](specs/09-P6深度体验升级与状态稳定性施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P6.4-chat-approvals-export-and-links.md](handoff/P6.4-chat-approvals-export-and-links.md)
- [x] **P6.5** `PromptComposer`、`WorkflowCanvas`、`SwitchEngineModal` 与 `HandoffDrawer` 交互完整性修复（回滚保图、`@file` 加载防误发、模型搜索 IME 与浮窗接入 `modalEscapeStack`、历史提示词种子化与多行翻页；Workflow 实时耗时/展开复制/续跑确认/会话隔离；SwitchEngine 自定义模型防闪退与竞态；HandoffDrawer 切文档清旧与选字防误关） | Spec: [09-P6深度体验升级与状态稳定性施工图.md](specs/09-P6深度体验升级与状态稳定性施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P6.5-composer-workflow-switch-handoff.md](handoff/P6.5-composer-workflow-switch-handoff.md)
- [x] **P6.6** `RightWorkbench` 与 `CodeMirrorDiffView` 高效审阅闭环与缺陷清零（修复跳行脉冲取消、切 Tab 滚动归零、已删会话 Rehydrate 死锁、纯换行/BOM 横幅与二进制空编辑器；新增桌面端会话变更总览与上下文件切换、零依赖只读 `Ctrl+F`/`Ctrl+G`、CM6 折叠未改行与自动换行、Tab 重名消歧/固定内置 Tab/轻量持久化与深层搜索菜单） | Spec: [09-P6深度体验升级与状态稳定性施工图.md](specs/09-P6深度体验升级与状态稳定性施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P6.6-workbench-diff-search-and-tabs.md](handoff/P6.6-workbench-diff-search-and-tabs.md)
- [x] **P6.7** `VcsPanel` 与 `TerminalPanel` 窄宽/状态保活与高频操作升级（修复 325px Blame 遮死正文、VCS 状态上移防切 Diff 丢草稿与锁死 History、SVN 未跟踪拦截与不可逆提交确认、过滤可见全选与智能批量 Discard；修复 `TerminalPanel` 闭包失效与清屏防复活、字号持久与重置、自动聚焦、标签重命名/重启保位、零依赖 `Ctrl+F` 输出搜索与单处重启） | Spec: [09-P6深度体验升级与状态稳定性施工图.md](specs/09-P6深度体验升级与状态稳定性施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P6.7-vcs-and-terminal-upgrade.md](handoff/P6.7-vcs-and-terminal-upgrade.md)
- [x] **P6.8** `GlobalPluginDock`、配置/向导、用量报表与远程连接弹窗全链路加固（五大弹窗初始焦点；插件栏状态清理/防 `Esc` 劫持/拖拽预算与键盘 ARIA；向导防重测洗白与固定底栏；设置 SVN 验测防落盘/接入远程脏保护/补默认引擎模式与非法覆写拦截；网关发码防并发与审计全字段；报表竞态/分页越界/Blob 导出与上下文列；远程换票即清废码与协议补全） | Spec: [09-P6深度体验升级与状态稳定性施工图.md](specs/09-P6深度体验升级与状态稳定性施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P6.8-dock-settings-usage-remote-hardening.md](handoff/P6.8-dock-settings-usage-remote-hardening.md)
- [x] **P6.9** [CHECKPOINT] 移动端 PWA 与 `RemotePairingGate` 全面加固及 P6 全工作台回归收口（配对页溢出可滚/去 `maxLength` 防截断/12s 超时/零草稿残留退出、修复全局 hover 冲掉移动端二段确认高亮、Tab 隐藏保活与横屏锁移动态、Chat 防失焦漂移/弱网防串草稿/显附件/审批折叠、Changes 重试保完整与动态省流缓存、Board 状态同步） *(收口暂停见 `M-P6.1` / `M-P6.2`)* | Spec: [09-P6深度体验升级与状态稳定性施工图.md](specs/09-P6深度体验升级与状态稳定性施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P6.9-mobile-pwa-hardening-and-p6-closure.md](handoff/P6.9-mobile-pwa-hardening-and-p6-closure.md)

### P7：防事故守护、长程运行效率与多窗审阅闭环 *(零新增依赖 / 零 Schema 变更)*

- [x] **P7.1** 运行中关窗保护、系统托盘驻留与桌面原生通知 / 免打扰（`TrayAndCloseGuard` 活跃任务拦截与记住选择、系统托盘状态摘要与安全退出、`DesktopNotificationService` 失焦分事件防抖推送点击直达、Web Audio 轻量提示音、TitleBar DND 开关与设置页集成） | Spec: [10-P7防事故守护与长程运行效率施工图.md](specs/10-P7防事故守护与长程运行效率施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P7.1-tray-close-guard-and-notifications.md](handoff/P7.1-tray-close-guard-and-notifications.md)
- [x] **P7.2** 运行中追问队列（Follow-up Queue）全链路闭环（按会话隔离 `followUpQueueStore` 持久化、`PromptComposer` 运行态入队/编辑/调序/删改/插队、`ChatPane` 仅在正常完成且无待审批无报错时单次安全出队与异常/主动中止自动暂停防死锁） | Spec: [10-P7防事故守护与长程运行效率施工图.md](specs/10-P7防事故守护与长程运行效率施工图.md) | 验收: `npm run typecheck && npm run test:run` | 交接: [P7.2-followup-queue.md](handoff/P7.2-followup-queue.md)
- [x] **P7.3** Thinking 假死看门狗与 Workflow 预算/轮次熔断守卫（`TurnWatchdog` 流式心跳检测与审批态暂停、中栏非阻塞告警条与中止/一键 Resume、`WorkflowOrchestrator` `maxTotalTokens`/`maxStepsExecuted` 累计熔断跳过后续步及 `WorkflowCanvas`/`SettingsModal` 配置入口） | Spec: [10-P7防事故守护与长程运行效率施工图.md](specs/10-P7防事故守护与长程运行效率施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P7.3-watchdog-and-workflow-budget.md](handoff/P7.3-watchdog-and-workflow-budget.md)
- [x] **P7.4** 长会话轮次大纲（Turn Outline）与外部手改回撤强护栏（`turnOutline` 聚合与 `TurnOutlinePopover` 快筛/键盘跳转虚拟滚动脉冲定位、`CodeMirrorDiffView` 外部冲突态全部回撤高危强警告与「采纳当前磁盘为新基线」安全操作） | Spec: [10-P7防事故守护与长程运行效率施工图.md](specs/10-P7防事故守护与长程运行效率施工图.md) | 验收: `npm run typecheck && npm run test:run` | 交接: [P7.4-turn-outline-and-conflict-guard.md](handoff/P7.4-turn-outline-and-conflict-guard.md)
- [x] **P7.5** 项目与会话级审批白名单规则与高危命令硬拦截（`ApprovalRuleEngine` 不可绕过高危命令/凭证路径硬拦截、远端强制禁自动放行、`PatchbayCore` 自动放行与审计落盘、审批卡片快捷加白与 `SettingsModal` 规则管理及 `RemotePolicyGuard` 门禁） | Spec: [10-P7防事故守护与长程运行效率施工图.md](specs/10-P7防事故守护与长程运行效率施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P7.5-approval-rules-and-hard-guard.md](handoff/P7.5-approval-rules-and-hard-guard.md)
- [x] **P7.6** 本地数据自动轮转备份、SQLite 完整性自检与一键导出/还原（`PRAGMA quick_check`、`better-sqlite3` 热备轮转至私有 `backups/`、`.patchbay-backup.json.gz` 脱敏剔除 `remote_devices` 与 SHA256 校验、还原前拍 `pre-restore` 应急备份与 `SettingsModal` 管理卡片及远端禁止） | Spec: [10-P7防事故守护与长程运行效率施工图.md](specs/10-P7防事故守护与长程运行效率施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P7.6-data-backup-and-restore.md](handoff/P7.6-data-backup-and-restore.md)
- [x] **P7.7** 本机 CLI（`agy` / `codex`）历史会话只读扫描与干净导入（`CliHistoryImportService` 只读扫描与凭据黑名单跳过、剥离 `<system-reminder>`/`<environment_context>`/compaction 脏块、去重落库为只读参考会话及 `CliHistoryImportModal` 批量导入向导） | Spec: [10-P7防事故守护与长程运行效率施工图.md](specs/10-P7防事故守护与长程运行效率施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P7.7-cli-history-import.md](handoff/P7.7-cli-history-import.md)
- [x] **P7.8** [CHECKPOINT] 多窗口 / 独立弹出审阅窗口与 P7 全工作台回归收口（`WindowRegistry` 共享单一 `PatchbayCore` 多窗与安全事件广播、右键「在新窗口打开项目」与右栏「独立审阅窗」弹出、辅窗关闭不触发主窗退出及全量回归收口） *(收口暂停见 `M-P7.1` / `M-P7.2`)* | Spec: [10-P7防事故守护与长程运行效率施工图.md](specs/10-P7防事故守护与长程运行效率施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build` | 交接: [P7.8-multi-window-and-p7-closure.md](handoff/P7.8-multi-window-and-p7-closure.md)

### R：发布前全量代码审查、缺陷修复与收敛闭环 *(`agy` 8 维度全仓审计 → 落盘台账 → 按台账修复 → 独立复审 → 未达标自动循环至发布标准，上限 4 轮)*

- [ ] **R1.1** Round 1 全仓审查 1/7：只读审计 `src/shared/`、`src/main/`、`src/preload/`、打包配置、CI 与 `scripts/`，将核实发现写入 `docs/reviews/release-review-ledger.md` | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck`
- [ ] **R1.2** Round 1 全仓审查 2/7：只读审计 `src/core/` 引擎协议适配（不含 `codex/generated/`）、会话编排、SQLite 持久化与备份/导入模块，追加写入审查台账 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck`
- [ ] **R1.3** Round 1 全仓审查 3/7：只读审计 `src/core/` Diff/VCS、远端安全网关、审批规则、插件/文件/终端/压缩导出模块，追加写入审查台账 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck`
- [ ] **R1.4** Round 1 全仓审查 4/7：只读审计 `src/renderer/` 壳层、IPC/WS 传输、Zustand Stores、Hooks、左栏与全局交互原语，追加写入审查台账 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck`
- [ ] **R1.5** Round 1 全仓审查 5/7：只读审计 `src/renderer/` 对话中栏、输入编排、追问队列、Workflow、切引擎、流式渲染与 Markdown 链接模块，追加写入审查台账 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck`
- [ ] **R1.6** Round 1 全仓审查 6/7：只读审计 `src/renderer/` 右侧独立工作台、CM6 内联 Diff、VCS 与持久化终端模块，追加写入审查台账 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck`
- [ ] **R1.7** Round 1 全仓审查 7/7：只读审计 `src/renderer/` 设置/插件/报表/导入/远端弹窗、移动端 PWA、CSS 冲突与 `tests/` 覆盖盲区，追加写入审查台账 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck`
- [ ] **R1.8** Round 1 台账去重定级、执行 `npm run pack:dir` 打包校验原生模块完整性，并按修复体量核对后续修复队列 | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run build`
- [ ] **R1.F1** Round 1 缺陷修复 1/3：按台账修复 Main/Shared/Core/工程构建层全部 `open` 的 `P0` 与 `P1-Core` 缺陷，补回归单测并置为 `fixed-pending-verify` | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build`
- [ ] **R1.F2** Round 1 缺陷修复 2/3：按台账修复 Renderer 壳层/传输/状态/左栏/对话/编排层全部 `open` 的 `P0` 与 `P1-Core` 缺陷，补回归单测并置为 `fixed-pending-verify` | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build`
- [ ] **R1.F3** Round 1 缺陷修复 3/3：按台账修复 Renderer 右栏/Diff/VCS/终端/弹窗/移动端/样式层全部 `open` 的 `P0` 与 `P1-Core` 缺陷，补回归单测并置为 `fixed-pending-verify` | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build`
- [ ] **R1.V1** Round 1 独立复审 1/2：对抗式复核 Main/Shared/Core/工程层全部 `fixed-pending-verify` 修复与调用方回归，更新台账为 `verified-closed` 或打回 `open` | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run`
- [ ] **R1.V2** Round 1 独立复审 2/2：对抗式复核 Renderer/移动端/样式层全部 `fixed-pending-verify` 修复与跨面板回归，更新台账为 `verified-closed` 或打回 `open` | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run`
- [ ] **R1.G** Round 1 发布门禁总评与自动循环调度：核算 5 大发布标准与 `pack:dir`，达标放行至 `R.FINAL`，未达标则在 `R.FINAL` 前动态追加 `R2.*` 修复与复审循环（上限 4 轮） | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build`
- [ ] **R.FINAL** [CHECKPOINT] 发布就绪收口：冻结 `docs/reviews/release-readiness-report.md`、执行全量构建与 `pack:dir` 终验并停机等待最终发版签收 *(签收项见 `M-R.FINAL`)* | Spec: [11-发布前全量代码审查与收敛施工图.md](specs/11-发布前全量代码审查与收敛施工图.md) | 验收: `npm run typecheck && npm run test:run && npm run build`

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
