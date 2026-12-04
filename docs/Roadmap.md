# Patchbay Roadmap

> 本文档为全项目进度总控与细节路线图：包含**大阶段全景规划（P0–P3 首版闭环 + P4 远期扩展）**、**可执行细粒度子阶段拆解（`P0.1`–`P4.3`）**、**核心痛点覆盖映射**与**文档路由**。
> 跨阶段稳定契约见 [architecture.md](architecture.md)；单阶段代码级施工细则见 `docs/specs/`。

## 当前状态与下一步指针

- **当前阶段**：`P0 与 P1 代码实现及自动化验证完成` → **待人工交互验收（GUI 实操 / SVN 实机）与进入 `P2.1`**
- **最新交接**：[handoff/2026-12-04-立项定稿交接.md](handoff/2026-12-04-立项定稿交接.md)
- **下一步直接执行**：运行 `npm run dev` 完成桌面端手工交互验收（双引擎 2 轮对话、中文路径与 Diff/VCS 实操），随后按需起草 `docs/specs/05-P2编排与插件施工图.md`。

---

## 一、大阶段全景规划（Macro Roadmap）

| 阶段 | 阶段主题 | 目标周期 | 核心交付目标 | 前置依赖 | 退出门禁（Exit Gate） | 对应施工图 |
|---|---|---|---|---|---|---|
| **立项** | 背景定稿与协议 PoC | 已完成 | 明确 15 项痛点、产品边界、双 CLI 协议实测与三层文档基座 | 无 | 架构与协议基线文档定稿 | [01-背景与需求边界](specs/01-背景与需求边界.md) · [02-CLI协议PoC实测基线](specs/02-CLI协议PoC实测基线.md) |
| **P0** | 底座与双引擎协议闭环 | 第 1 周 | Electron + React 19 + TS 工程启动（含 `src/core/` 零 Electron 解耦与 `IPatchbayTransport` 预留）、SQLite 7 表落库、驱动 `agy` 与 `codex` 完成多轮流式对话、审批与 Token 入库 | 立项定稿 | `typecheck` + `test` 通过；`src/core/` 无 Electron 依赖；双引擎各完成 2 轮实测对话、Context 进度条与 `usage_records` 准确落库 | [03-P0底座施工图](specs/03-P0底座施工图.md) |
| **P1** | 核心工作台、内联 Diff 与双 VCS | 第 2–4 周 | 15 项核心痛点全部闭环（固定左栏+单层项目/对话分组+跨项目看板、模式锁+中文路径拦截、独立右栏+终端、CM6 全文内联 Diff、Git/SVN 视图与历史、双阈值压缩+TTL） | P0 验收通过 | 达到日常主力替代官方客户端门槛；无会话独立操作右栏；Git/SVN 中文路径与逐 Hunk Diff/Undo 实测无异常 | [04-P1工作台与Diff施工图](specs/04-P1工作台与Diff施工图.md) |
| **P2** | 跨 Agent 编排、全局插件与报表 | 第 5–6 周 | 声明式跨 Agent 流水线、会话切引擎交接包、Global Plugin Dock、多维 Token/缓存报表、外部 IDE 一键跳转 | P1 验收通过 | 跑通「`agy` 实现 → `codex` 只读 Review」流水线；全局插件跨项目常驻不丢态；多维账单报表与外部 IDE 定位可用 | 待 P1 收口创建 `specs/05-P2编排与插件施工图.md` |
| **P3** | 性能治理、加固与开源首版 | 第 7 周 | 内存压测达 `250–350MB` 基线、边界与回归测试覆盖、Windows 安装包/便携版构建、CI 与 `v0.1.0` 开源发布 | P2 验收通过 | 多会话并发内存达标、无孤儿进程、CI 全绿、Windows 干净环境安装包可启动运行 | 待 P2 收口创建 `specs/06-P3打磨与开源发布施工图.md` |
| **P4** | 远程访问与多端协同 *(远期扩展)* | 首版后按需 | 本地 `127.0.0.1` HTTP/WS 安全网关与设备配对鉴权、零信任隧道集成（Tailscale / Cloudflare Tunnel / frp）、手机轻量 PWA 审批/看板视图与副机 Remote Host 模式 | P3 开源首版稳定 | 手机通过私有隧道安全审批与追问、弱网断线按 `seq` 无损追帧；副机可免配本地环境直连主力机工作台 | 待 P3 收口创建 `specs/07-P4远程访问与多端施工图.md` |

### 阶段推进原则

1. **垂直切片闭环**：每个子阶段（`Px.y`）均可在 1–2 次会话内独立交付并验证，严禁跨阶段混改无关模块。
2. **只读边界与不变量**：全程严守 [AGENTS.md](../AGENTS.md) 中的系统不变量——绝不往用户业务仓落盘临时文件、绝不手改 `codex/generated/`、绝不做全能编辑器/LSP/内置重型浏览器。
3. **施工图按需就绪**：仅在上一大阶段收口验收后编写下一大阶段的代码级施工图，避免提前写死尚未验证的内部 API。

---

## 二、细节子阶段路线图（Detail Roadmap）

### 立项准备（已完成）

- [x] **Pre.1** 痛点全景核实与产品范围边界定稿（[specs/01-背景与需求边界.md](specs/01-背景与需求边界.md)）
- [x] **Pre.2** 本机 `agy acp` 与 `codex app-server` / `exec --json` 协议 PoC 实测（[specs/02-CLI协议PoC实测基线.md](specs/02-CLI协议PoC实测基线.md)）
- [x] **Pre.3** 全局架构与核心契约定稿（[architecture.md](architecture.md)）
- [x] **Pre.4** 项目目录、`README.md`、`AGENTS.md` 与三层 `docs/` 基座初始化

---

### P0：底座与双引擎协议闭环（第 1 周）

> 详细施工与文件结构见 [specs/03-P0底座施工图.md](specs/03-P0底座施工图.md)。本阶段暂不做 CM6 Diff、完整 VCS 视图、编排器与插件栏。

- [x] **P0.1 仓库与 Electron + Vite 工程骨架（含 Core 解耦预留）**
  - **交付物**：Git 初始化与 `.gitignore`；`npm` + `electron-vite` + React 19 + TypeScript + Zustand + Vitest 骨架；`src/core/` 纯 Node.js 业务核心目录（严禁引入 `electron`）；`contextIsolation=true` 强类型 Preload IPC 薄桥接层；`src/shared/` 跨进程共享契约（含 `EventEnvelope`）与前端 `IPatchbayTransport` / `ElectronIpcTransport` 抽象。
  - **验收**：`npm run typecheck`、`npm run test:run`、`npm run build` 与 Electron 45 ABI 加载校验通过；单测确认 `src/core/` 零 `electron` 依赖；实测命令已回填至 [AGENTS.md](../AGENTS.md)。

- [x] **P0.2 Codex 契约同步脚本与 CLI 健康探针**
  - **交付物**：`scripts/sync-codex-types.ps1`（执行 `codex app-server generate-ts` 至只读 `src/core/adapters/codex/generated/` 并跑 `typecheck`）；启动期环境探针（检测 `agy --version`、`codex app-server --print-startup-config`、`git --version` 与可选 `svn.exe` 路径）。
  - **验收**：脚本幂等执行生成 806 个 TS 文件且类型检查零报错；探针返回结构化就绪/缺失诊断对象，缺失 `svn.exe` 时降级提示不阻断启动。

- [x] **P0.3 私有数据目录、SQLite 与配置管理**
  - **交付物**：`%APPDATA%\patchbay\` 自动初始化（含 `sessions/`、`workflows/`）；`better-sqlite3` 迁移脚本与 7 张核心表 DAO（`project_groups`、`projects`、`session_groups`、`sessions`、`usage_records`、`diff_baselines`、`global_plugins`，含单层分组 `group_id` 与 `ON DELETE SET NULL` 约束）；`settings.json` 读写与默认双阈值压缩配置（`512000` / `0.7`）。
  - **验收**：单测验证建表、CRUD、删分组回退未分组与重启持久化；确认任何用户项目目录下零临时文件落盘。

- [x] **P0.4 双引擎协议适配层（`AgyAcpAdapter` & `CodexAppServerAdapter`）**
  - **交付物**：`IAgentAdapter` 统一抽象；`AgyAcpAdapter`（`agy acp --sandbox --process-per-session`）；`CodexAppServerAdapter`（`capabilities: { experimentalApi: false, requestAttestation: false }`、`configWarning` 降级为 `warning`）；统一映射三档模式、6 项 Token、`contextUsed/contextWindow`、审批回调、`EventEnvelope`（单调递增 `seq` + 短时环形缓冲）与退出清进程。
  - **验收**：两条只读集成冒烟测试（`PATCHBAY_LIVE_CLI_SMOKE=1`）均实测通过（分别验证本机 `agy acp` 与 `codex app-server` 事件流、`seq` 单调递增与 `UnifiedUsage` 归一化解析），退出无残留子进程。

- [x] **P0.5 极简对话闭环与 Token 落库联调**
  - **交付物**：左栏新增项目/建会话选引擎与模型；中栏流式 Markdown、工具调用折叠卡、审批允许/拒绝横幅、顶栏 Context 进度条与本会话累计 Token；`turn.completed` 自动写入 `usage_records`。
  - **验收**：核心编排与入库自动化测试通过（GUI 交互 2 轮实测与只读写入弹窗待 `npm run dev` 人工手测确认）。

---

### P1：核心工作台、内联 Diff 与双 VCS（第 2–4 周）

> 覆盖全部 15 项痛点中的核心高频项，达到**日常主力替代官方客户端**的可用标准。建议按 `P1.1` → `P1.6` 顺序串联推进（`P1.1` 与 `P1.3` 可并行，但 `P1.4` 依赖 `P1.3` Tab 壳，`P1.5` 复用 `P1.4` Diff 能力）。

- [x] **P1.1 多项目总控左栏、单层分组与会话治理** *(解决痛点 #2、#3、#12)*
  - **交付物**：单层**项目分组**与项目内单层**对话分组**（可折叠、自定义拖拽排序与跨组拖拽；未分组项默认平铺；删除分组仅解除归属不删项目/对话）；项目树固定自定义排序（拖拽更新 `sort_order`，默认绝不随活跃度跳动）；顶部跨项目活跃/Pinned 看板保持扁平且每项强制带 **`[项目徽标]` + 引擎图标 + 状态灯**（运行中/等审批/已完成未读/报错）+ 点击直达；会话 Tag 标签增删与筛选（与对话分组正交互补）、关键词搜索、多选批量归档/Pin/打标/移动分组/删除。
  - **验收**：后端 SQLite 单层分组 `ON DELETE SET NULL` 与批量操作单测通过；左栏完整 UI 已构建（交互拖拽与多项目并发视觉体验待人工 GUI 验收）。

- [x] **P1.2 增强对话中栏、模式锁与中文路径拦截** *(解决痛点 #4、#11、#15)*
  - **交付物**：底栏常驻三档模式锁（`🔒只读` / `✋审批` / `⚡自动`）并实时同步引擎权限；Markdown 链接统一拦截器（UTF-8 解码、中文与空格兼容、Windows 反斜杠规范化、`#L10-L20` 行号解析并在右栏站内打开，禁误跳外部浏览器）；输入框支持 `@文件` 路径补全与粘贴图片暂存 `sessions/<id>/tmp/`；一键导出整段会话为干净 GFM Markdown（可选思考/工具折叠块与 Token 汇总头）。
  - **验收**：中文/空格/Windows 反斜杠/`#L10-L20` 链接解析与 GFM Markdown 导出单测全部通过。

- [x] **P1.3 右栏独立工作台基础（文件树 + 只读预览 + 持久化终端）** *(解决痛点 #6)*
  - **交付物**：右栏状态彻底绑定「当前选中项目」而非「活跃会话」；多 Tab 容器骨架；懒加载项目文件树与只读代码查看器（支持行号高亮定位）；基于 `@lydell/node-pty` + `@xterm/xterm` 的项目级持久化多标签终端（切换会话不中断终端进程，应用退出回收 PTY）。
  - **验收**：`workbenchStore` 按 `projectId` 彻底解耦；`TerminalManager` 实测拉起本机 PowerShell PTY 输出、Resize 与退出回收全绿。

- [x] **P1.4 全文内联 Diff 与 Baseline 快照引擎** *(解决痛点 #5、#10)*
  - **交付物**：Baseline 快照管理器（Turn 开始前/文件首次变动快照原文件至 `sessions/<id>/baselines/`，绝不写用户工作区）；CodeMirror 6 `@codemirror/merge`（`unifiedMergeView`）单列全文内联 Diff，每改动文件独立 Tab；单 Hunk 接受/回撤、整文件全部接受/全部回撤（强二次确认）、操作 Undo 栈；外部程序改写磁盘的冲突检测与刷新；Tab 顶栏一键切换「Session Baseline」与「VCS `HEAD`/`BASE`」双基线；新建文件回撤先软删至 `sessions/<id>/trash/`，保留原编码与 CRLF/LF 行尾。
  - **验收**：针对修改/新增/中文路径/CRLF 文件、逐块 Accept/Revert、全部回撤、软删 `trash/` + Undo 与外部冲突检测均已自动化单测通过，且用户业务仓零临时文件。

- [x] **P1.5 Git & SVN 统一 VCS 视图与历史追溯** *(解决痛点 #8、#10)*
  - **交付物**：`IVcsProvider` 统一接口；`GitProvider`（强制 `-c core.quotepath=false -c i18n.logOutputEncoding=utf-8`）；`SvnProvider`（状态/日志/Blame 全走 `--xml` UTF-8 解析，支持设置页手动指定 `svn.exe`）；右栏 VCS Tab（改动文件列表、点击即开内联 Diff、选文件提交 Commit、**安全 Discard / Revert All 强制二次确认 + 先备份至 `trash/`**）；Commit Log 列表与单次 Commit 文件 Diff；单文件 History 时间线与 Blame 逐行追溯视图。
  - **验收**：临时 Git 仓中文文件名 Status/Commit/Log/Blame/安全 Discard+Undo 实测全绿；SVN `--xml` 中文与实体解析 Fixture 单测全绿（SVN 实机测试因本机未安装 `svn.exe` 待人工配置后验证）。

- [x] **P1.6 双阈值自动压缩、分级 TTL 清理与设置中心** *(解决痛点 #1、#13)*
  - **交付物**：Turn 结束安全边界触发可配置双阈值自动压缩（默认 `512k` 绝对值或 `70%` 窗口比例，支持全局与按引擎/模型覆盖）→ 生成 `checkpoints/ckpt-NNN.md` → 插入可展开 Checkpoint 卡片 → 调用底层压缩（`codex`: `thread/compact/start`；`agy`: `/compact` 或携文档起干净续接会话）；启动空闲期分级 TTL 清理任务（7/14/60 天 + `2GB` LRU 兜底，`Pinned`/`neverExpire` 豁免，`usage_records` 永久保留）；完整设置中心 UI（CLI 诊断、`svn.exe` 路径、双阈值压缩配置、缓存占用分布看板与一键清理）。
  - **验收**：双阈值触发、覆盖项、Checkpoint 编号落盘、分级 TTL 豁免与 `usage_records` 零误删均已自动化单测通过。

---

### P2：跨 Agent 编排、全局插件与可观测报表（第 5–6 周）

> 聚焦“跨 Agent 跳线盘”核心壁垒与重度工作流效率增强，各子阶段模块边界独立。

- [ ] **P2.1 声明式跨 Agent 编排器与 `CodexExecAdapter`**
  - **交付物**：实现 `CodexExecAdapter`（`codex exec --json` 经 stdin 写入 Prompt 并立即关闭 EOF）；编排调度器与步骤状态可视化画布；每步产出沉淀至 `sessions/<id>/handoff/`（如 `step-01-plan.md`、`step-02-review.md`）；内置 2 套开箱模板（**「`agy` 实现 → `codex` 只读独立 Review」**、**「双引擎架构方案对比」**）；支持 `%APPDATA%\patchbay\workflows\` 自定义 JSON/YAML 编排模板加载与运行。
  - **验收**：端到端跑通「`agy` 改代码 → `codex` 只读审查出清单」全流程，审查步骤全程严格只读，交接文档可回溯查看，不产生业务仓垃圾文件。

- [ ] **P2.2 会话中途手动切引擎与交接包流**
  - **交付物**：默认锁定会话所属引擎防止误切；提供显式「切换引擎继续」动作与二次确认弹窗（说明 KV Cache 无法跨 CLI 共享）；确认后自动汇总近期对话与改动状态写入 `handoff/`，并在新引擎下创建关联续接会话（保留父子溯源链接）。
  - **验收**：从 `agy` 会话手动切换至 `codex`（及反向）可顺利生成交接文档并延续任务，原会话历史与 Token 账单独立保留。

- [ ] **P2.3 最右侧 Global Plugin Dock（全局固定插件栏）** *(解决痛点 #7)*
  - **交付物**：四区架构最右侧常驻 Dock 栏（跨项目、跨会话永不卸载重排）；基于 `global_plugins` 表支持添加本地 HTML 工具或 Web URL、自定义图标、拖拽排序、固定/折叠与启停；使用受控 `WebContentsView` / `<webview>` 沙箱隔离并提供闲置挂起开关以控内存。
  - **验收**：在 Dock 固定自定义插件面板后，自由切换项目与会话时插件状态完整保持；关闭/卸载后无内存与进程泄漏。

- [ ] **P2.4 多维 Token 账本与配额观测报表** *(解决痛点 #9)*
  - **交付物**：独立报表视图，基于永久保留的 `usage_records` 提供多维聚合（单轮明细 / 单会话 / 单项目 / 引擎与模型对比 / 按日与按周趋势）；展示 6 项 Token 拆分与 **Prompt Cache 命中率**（`cachedReadTokens / inputTokens`）走势；聚合展示 Codex 实时 `rateLimits` 窗口进度与 `agy` 账号 Tier；支持导出 CSV / JSON 账单。
  - **验收**：报表汇总与 SQLite 原始表交叉核验零误差；TTL 缓存清理后历史报表数据完全不受影响。

- [ ] **P2.5 外部 IDE 一键精准定位** *(解决痛点 #14)*
  - **交付物**：设置页配置外部 IDE 预设与命令行模板（内置 VS Code、Antigravity IDE、Rider 常见定位参数，支持自定义路径）；文件树、Diff Tab 标题栏、代码行号与 Markdown 链接右键菜单支持「在外部 IDE 打开（定位 `file:line`）」。
  - **验收**：含中文与空格路径的文件均可准确唤起本机目标 IDE 并跳至指定行号。

---

### P3：性能治理、工程加固与开源首版（第 7 周）

> 面向长期日常重度使用与 GitHub 开源发布 `v0.1.0`。

- [ ] **P3.1 内存治理、长列表性能与进程健壮性** *(解决痛点 #13)*
  - **交付物**：对话流、文件树与 Commit Log 虚拟滚动；Diff Tab 按激活态懒加载与失活编辑器实例回收；子进程 stdout/stderr 环形缓存裁剪；CLI 进程异常崩溃检测与一键 `resume` 恢复；Electron 退出钩子确保所有 Agent 子进程与 PTY 零孤儿残留。
  - **验收**：挂 3+ 项目与多会话场景下常态内存稳定在 `250–350MB` 基准区间；强杀单个 CLI 子进程后主界面给出清晰错误提示并可无损恢复会话。

- [ ] **P3.2 端到端测试与 Windows 边界硬化**
  - **交付物**：核心逻辑高覆盖单元测试（Baseline Patch/Undo 状态机、Git/SVN 中文路径解析、双阈值压缩与分级 TTL、编排器状态机）；Electron 关键主流程冒烟回归测试；Windows 边界测试（空格/中文目录、深层路径、跨盘符、CRLF/LF 混排、`svn.exe` 缺失降级）。
  - **验收**：全量自动化测试套件在非 watch 模式下一次性全绿。

- [ ] **P3.3 桌面端打包、CI 流水线与 `v0.1.0` 开源发布**
  - **交付物**：`electron-builder` Windows NSIS 安装包与便携版配置（含 `better-sqlite3`、`node-pty` 原生依赖重建脚本）；GitHub Actions CI（`typecheck` + `test` + `build`）；选定开源许可证（MIT / Apache-2.0）、完善 `README.md`（功能演示图与快速上手）、`CONTRIBUTING.md` 与 `CHANGELOG.md`。
  - **验收**：在干净 Windows 环境安装运行 `v0.1.0` 产物，首次启动引导探测本机 CLI 并完成完整使用闭环。

---

### P4：远程访问与多端协同（远期扩展，首版后按需推进）

> 依托 `P0` 预留的 `src/core/` 无 Electron 解耦与 `IPatchbayTransport` / `EventEnvelope(seq)` 边界平滑扩展，不自建公网中继服务器，优先集成零信任私网与成熟隧道。

- [ ] **P4.1 本地安全网关与设备配对鉴权**
  - **交付物**：基于 `src/core/` 暴露仅监听 `127.0.0.1` 的本地 HTTP + WebSocket Server；实现一次性配对码/二维码设备绑定、长期设备 Token 颁布与一键吊销、操作审计日志与远端安全策略（可配置远端默认禁止高危 Discard 或强制走审批）。
  - **验收**：未授权请求 100% 拒绝；吊销设备后已有 WebSocket 连接立即断开；本地网关无公网默认裸露端口。

- [ ] **P4.2 隧道集成与跨端状态同步（`WebSocketTransport`）**
  - **交付物**：实现前端 `WebSocketTransport`（复用全部 `IPatchbayTransport` 契约）；基于 `EventEnvelope.seq` 实现弱网切后台/断线重连后的增量事件追帧与多端实时状态同步（电脑与手机同时查看同一会话）；提供设置页向导对接 **Tailscale（首选）/ Cloudflare Tunnel / frp** 隧道状态监测。
  - **验收**：模拟断网 30 秒恢复后消息流与审批状态自动追平无遗漏；本地与远端并行查看同一会话时审批与状态灯实时同步。

- [ ] **P4.3 手机轻量 PWA 与副机 Remote Host 模式**
  - **交付物**：面向小屏设计的轻量 Mobile PWA 视图（聚焦跨项目状态看板、实时对话流、审批推送与放行、简洁改动概览）；桌面端新增「Remote Host 连接模式」，允许其他电脑不装代码仓/SVN/CLI 直接连接主力机使用完整四区工作台与内联 Diff。
  - **验收**：手机浏览器可通过隧道完成查看进度、点允许/拒绝审批、追加指令闭环；另一台电脑通过 Remote Host 模式流畅浏览文件、审阅内联 Diff 与查看 VCS 状态。

---

## 三、15 项核心痛点与子阶段覆盖对照

| 痛点 # | 核心痛点摘要 | 落地子阶段 |
|---|---|---|
| #1 | 缺少清晰持续的 Context 上下文监控 | `P0.5`（顶栏进度条）+ `P1.6`（双阈值自动压缩联动） |
| #2 | 左侧项目树顺序跳动 | `P0.5`（排序落库）+ `P1.1`（固定自定义拖拽排序） |
| #3 | 跨项目会话易漏看、Pinned 无项目徽标 | `P1.1`（跨项目看板强制 `[项目徽标]` + 状态灯） |
| #4 | Markdown 链接跳转错误、中文路径异常 | `P1.2`（UTF-8 解码 + 站内右栏精准定位） |
| #5 | 代码对比缺少 IDE 风格全文内联逐块 Diff | `P1.4`（CM6 `unifiedMergeView` + Baseline + 逐 Hunk/Undo） |
| #6 | 无会话时右侧工作台无法打开 | `P1.3`（右栏绑定项目与会话彻底解耦） |
| #7 | 自定义插件无法全局固定 | `P2.3`（最右侧 Global Plugin Dock） |
| #8 | 写死 Git 不支持 SVN；缺少 Log/History/Blame | `P1.5`（Git & SVN `--xml` 统一抽象 + Log/History/Blame） |
| #9 | 缺少精细 Token 与缓存命中率统计 | `P0.3`/`P0.5`（永久入库）+ `P2.4`（多维可视化报表） |
| #10 | Discard 高危操作无二次确认 | `P1.4`（Diff 软删 Undo）+ `P1.5`（VCS Discard 强确认 + `trash/`） |
| #11 | 缺少一键只读模式锁 | `P0.4`（底层权限映射）+ `P1.2`（常驻三档模式锁） |
| #12 | 历史会话缺少标签与批量整理 | `P1.1`（Tag 标签体系 + 多选批量归档/操作） |
| #13 | 重型特性叠加导致高内存与卡顿 | `P1.6`（TTL 清理）+ `P3.1`（虚拟滚动、懒加载与 `250–350MB` 治理） |
| #14 | Worktree 隔离与外部 IDE 割裂 | 全程直连工作区 + 私有目录隔离 + `P2.5`（外部 IDE 一键定位） |
| #15 | 整段对话难以导出 Markdown | `P1.2`（干净 GFM Markdown 一键导出） |
