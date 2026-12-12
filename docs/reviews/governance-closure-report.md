# Patchbay 阶段 G 架构治理与性能重构终验报告（Governance Closure Report）

> 关联施工图：[14-G-架构治理与性能重构施工图.md](../specs/14-G-架构治理与性能重构施工图.md) · 体检源文档：[代码体检与优化清单.md](代码体检与优化清单.md) · 拆分源文档：[上帝文件分析与拆分方案.md](上帝文件分析与拆分方案.md) · 返回索引：[../Roadmap.md](../Roadmap.md)
> 冻结日期：2026-12-12 · 评估阶段：`G.FINAL [CHECKPOINT]`（最终冻结定稿，自动流水线正常停机，待人工完成 `M-G.1` / `M-G.2` 实机抽检）
> 冻结基线：`package.json` 版本 `v0.1.0` · `G0` 契约冻结提交 `809dddd` · 最后业务治理提交 `30a8af6`（`G5.2`，累计 `19` 个前置提交）

---

## 一、最终冻结门禁判定结论

- **最终判定状态**：`GOVERNANCE_CLOSED_READY_FOR_MANUAL_SIGN_OFF`（**已于 `G.FINAL` 冻结定稿**）
- **核心结论**：
  1. 两份源文档全部体检与治理目标 100% 闭环落地：`H1`–`H3`、`M1`–`M4`、`L1`–`L2` 及 6 个必拆上帝文件 + 5 个轻拆目标全部按 `G0` 授权契约收口，**明确不拆清单全部保持原样零强拆**。
  2. 全仓 `> 4,000` 行 TS/TSX 上帝文件由 **6 个降至 0 个**；11 个目标拆分文件主入口合计从 **46,237 行降至 14,216 行（`-69.3%` / `-32,021` 行）**；`ChatPane.tsx` 内置 React Hooks 从 **317 个降至 28 个**（`useState` `53 → 6`），`SettingsModal.tsx` `useState` 从 **92 个降至 3 个**；`PatchbayCore.ts` 全部 **135 个 `public` 方法签名 100% 零破坏**。
  3. 打包与渲染性能双双显著瘦身：`release/win-unpacked/resources/app.asar` 从 `G0` 基线 **25.32 MiB** 降至 **8.06 MiB（`-68.2%`）**、内部文件数由 **2,334 降至 114（`-95.1%`）**；渲染首屏主入口 JS 从 `G0` 单体 **5,558.1 kB** 降至 **2,422.07 kB（`-56.4%`）**，移动端 `mobile-shell`（`145.17 kB`）彻底剥离桌面 CM6/xterm 依赖。
  4. 自动化工程门禁、静态安全网与数据库索引实证 100% 全绿：`npm run lint`（0 errors, 0 warnings）、`npm run typecheck`、`npm run test:run`（`125 passed`，`1203 passed | 2 skipped`）、`npm run build`、`npm run pack:dir` 及 `PATCHBAY_REQUIRE_BUILD_ARTIFACTS=1` 构建冒烟测试全部通过；`src/core/adapters/codex/generated/` 全程零触碰；本终验阶段零修改 `src/` 与 `tests/`。

---

## 二、全仓体量与 11 个目标文件收敛实测对照

> 统计口径：精确物理行数（不含 EOF 尾换行空元素），对照 `G0` 冻结提交 `809dddd`（与施工图 `1.3` 节完全逐行一致）与当前 `HEAD` 源码。排除只读生成的 `src/core/adapters/codex/generated/`。

### 2.1 全仓 TS/TSX 文件行数分布演进

| 行数区间 | 治理前（体检基线） | 治理后（`G.FINAL` 实测） | 变化说明 |
|---|---:|---:|---|
| **`> 4,000` 行** | **6** | **0** | 全部 6 个核心上帝文件清零 |
| **`2,000 – 4,000` 行** | 3 | 3 | `useChatMessageActions.ts`（2,542）、`CodexAppServerAdapter.ts`（2,171，保持协议状态机类主干）、`workbenchStore.ts`（2,031，明确暂不拆） |
| **`1,000 – 1,999` 行** | 25 | 41 | 主壳收敛与拆出的内聚子模块落入可控区间 |
| **`500 – 999` 行** | 47 | 76 | 细粒度子组件、领域 Hook 与核心协作者 Service |
| **`< 500` 行** | 120 | 158 | 共享守卫、UI 区块与纯函数工具模块 |
| **TS/TSX 生产文件总计** | 201 | 278 | CSS 文件保持 15 个不变（评估后不强拆以规避级联风险） |

### 2.2 6 个必拆 + 5 个轻拆文件物理行数与 Hook 数量收敛表

| 类别 | 目标文件 | `G0` 行数 | 终验行数 | 行数变化 | 降幅 | 内置 React Hooks（`G0 → 终验`） | `useState`（`G0 → 终验`） | 拆出子模块与核心成效 |
|---|---|---:|---:|---:|---:|---:|---:|---|
| 必拆 | `src/renderer/components/ChatPane.tsx` | 9,336 | 1,609 | -7,727 | **-82.8%** | `317 → 28` *(总 Hook 调用 `359 → 47`)* | `53 → 6` | `chat/` 12 组件 + 5 领域 Hook（`useChatMessageActions`/`useChatStreamingRender`/`useChatApprovalFlow`/`useChatScrollAndVirtualizer`/`useChatShortcuts`） |
| 必拆 | `src/renderer/components/PromptComposer.tsx` | 5,131 | 893 | -4,238 | **-82.6%** | `104 → 15` | `19 → 2` | `composer/` 4 组件 + 2 领域 Hook（`useComposerCompletions`/`useComposerDraft`） |
| 必拆 | `src/renderer/components/LeftSidebar.tsx` | 5,021 | 849 | -4,172 | **-83.1%** | `79 → 35` | `26 → 12` | `sidebar/` 6 组件（含 `SessionRow` `React.memo`）+ 4 交互 Hook |
| 必拆 | `src/renderer/components/SettingsModal.tsx` | 4,947 | 525 | -4,422 | **-89.4%** | `176 → 17` | `92 → 3` | `settings/` `SettingsDraftContext` + 6 个 Tab 组件 + `SettingsFooter` |
| 必拆 | `src/renderer/components/RightWorkbench.tsx` | 4,556 | 1,350 | -3,206 | **-70.4%** | `130 → 18` | `24 → 1` | `workbench/` `VirtualizedFileTree`、`ReadOnlyCodePreview`（已懒加载）、`WorkbenchTabBar`、`useWorkbenchSync` |
| 必拆 | `src/core/services/PatchbayCore.ts` | 4,421 | 1,774 | -2,647 | **-59.9%** | `—` | `—` | `TurnExecutionService`(1,759)、`ApprovalPolicyService`(705)、`SessionLifecycleService`(987)、`SessionDiffCoordinator`(451)；**135 个 `public` 方法 100% 不变**（`private` 方法 `31 → 7`） |
| 轻拆 | `src/core/adapters/codex/CodexAppServerAdapter.ts` | 3,139 | 2,171 | -968 | **-30.8%** | `—` | `—` | 同目录私有 `codexEventMappers.ts`（1,042 行），协议状态机类主干零拆分、原始协议 JSON 零外泄 |
| 轻拆 | `src/renderer/components/CodeMirrorDiffView.tsx` | 2,953 | 1,521 | -1,432 | **-48.5%** | `100 → 83` | `18 → 14` | `diff/` 6 子模块（`cmDiffWidgets`/`cmDiffAnnotations`/`DiffAnnotationPopover`/`DiffToolbarHeader`/`DiffFallbackSurfaces`/`DiffReviewChrome`），CM6 `unifiedMergeView` 主干不动 |
| 轻拆 | `src/core/adapters/agy/AgyAcpAdapter.ts` | 2,790 | 1,698 | -1,092 | **-39.1%** | `—` | `—` | 同目录私有 `agyPayloadParsers.ts`（1,170 行），ACP 状态机类主干不动 |
| 轻拆 | `src/renderer/components/GlobalPluginDock.tsx` | 2,040 | 957 | -1,083 | **-53.1%** | `67 → 25` | `23 → 5` | `plugins/` `PluginWebviewSlot`、`PluginManageModal`、`pluginIcons`，跨项目保活与沙箱隔离零变更 |
| 轻拆 | `src/renderer/components/VcsPanel.tsx` | 1,903 | 869 | -1,034 | **-54.3%** | `47 → 40` | `10 → 10` | `vcs/` `VcsChangesSection`（604 行）、`VcsHistorySection`（645 行） |
| **合计** | **11 个目标文件主入口** | **46,237** | **14,216** | **-32,021** | **-69.3%** | **`1,020 → 261`** | **`265 → 53`** | **全部原路径向后兼容保留，新增测试 `102 → 125` 套件 / `1,050 → 1,203` 通过用例** |

### 2.3 明确不拆清单核验（严禁过度切碎）

全数原路径完整保留、未破坏事务/契约一览性：`WebSocketTransport.ts`（1,704）、`DiffService.ts`（1,439）、`workbenchStore.ts`（2,031）、`chatStoreFactory.ts`（1,908）、`leftSidebarHelpers.ts`（1,613）、`composerHelpers.ts`（1,364）、`settingsHelpers.ts`（1,467）、`chatPaneHelpers.ts`（1,368）、`CliHistoryImportService.ts`（1,796，仅内部扫描导入异步化）、`HomeStage.tsx`（1,756）、`TerminalPanel.tsx`（1,676）、`UsageReportModal.tsx`（1,646）、`MobileChatTab.tsx`（1,660）。

---

## 三、渲染层代码分割实测对比（`out/renderer/assets/`）

- **主入口对比**：
  - 体检原基线：`index-*.js` 单体 **5,477.3 kB**，`index-*.css` **554.6 kB**，`React.lazy` = `0`；
  - `G0` 冻结基线：`index-MYveQasQ.js` 单体 **5,558.1 kB**，`index-CZa-9mVf.css` **562.9 kB**；
  - `G.FINAL` 终验实测：`index-BCPkkO6z.js` **2,422.07 kB（对比 `G0` 降幅 `-56.4%`）**；`index.html` 仅同步/预加载 `index-BCPkkO6z.js` + `vendor-react--LqOJexU.js`（`645.76 kB`，独立长缓存）+ `index-BV3Yo104.css`（`570.83 kB`），首屏 JS 合计 **3,067.83 kB（`-44.8%`）**，零预加载 CM6、xterm、右栏、重型设置/报表弹窗与移动端壳，**零 Rollup 循环 chunk 警告**。
- **全量按需分包明细（`out/renderer/assets/` 实测）**：

| 加载时机 | Chunk 文件名 | 精确字节数 | 实测体积 | 职责说明 |
|---|---|---:|---:|---|
| 首屏入口 | `index-BCPkkO6z.js` | 2,422,071 B | 2,422.07 kB | 主应用壳与核心对话区 |
| 首屏 `modulepreload` | `vendor-react--LqOJexU.js` | 645,764 B | 645.76 kB | `react` / `react-dom` / `scheduler` / `zustand` 稳定长缓存 |
| 首屏样式 | `index-BV3Yo104.css` | 570,834 B | 570.83 kB | 主应用样式（已剥离 `xterm.css`） |
| 按需加载（CM6） | `vendor-codemirror-Dur0y4uA.js` | 1,000,637 B | 1,000.64 kB | `@codemirror/*` / `@lezer/*`，Mobile PWA 零下载 |
| 按需加载（终端） | `vendor-xterm-DWM-ziFy.js` + `vendor-xterm-BKlWQB97.css` | 415,930 B + 5,559 B | 415.93 kB + 5.56 kB | `@xterm/xterm` 与样式随 `TerminalPanel` 按需加载 |
| 按需加载（右栏） | `RightWorkbench-RbdCbdQG.js` | 343,467 B | 343.47 kB | 首次展开右栏懒挂载 |
| 按需加载（弹窗） | `SettingsModal-DQsskpdS.js` | 331,399 B | 331.40 kB | 打开设置弹窗时按需加载 |
| 按需加载（移动） | `mobile-shell-US8VkCO9.js` | 145,172 B | 145.17 kB | 手机浏览器 PWA 独立入口，零静态牵连桌面 CM6/xterm |
| 按需加载（Diff） | `CodeMirrorDiffView-Ek7QPBQu.js` | 132,884 B | 132.88 kB | 打开内联 Diff 视图时按需加载 |
| 按需加载（弹窗） | `UsageReportModal-B3qvyy7d.js` | 82,809 B | 82.81 kB | 打开用量报表弹窗时按需加载 |
| 按需加载（终端） | `TerminalPanel-qQMBRdev.js` | 59,406 B | 59.41 kB | 切至终端 Tab 时按需加载 |
| 按需加载（预览） | `ReadOnlyCodePreview-DITl5yBJ.js` | 39,515 B | 39.52 kB | `G2.1` 进一步拆出的只读代码预览按需 chunk |
| 按需加载（弹窗） | `OnboardingWizardModal` / `CliHistoryImportModal` / `GlobalSessionSearchModal` | 36,945 / 36,386 / 26,355 B | 36.95 / 36.39 / 26.36 kB | 各自按单布尔 store selector 条件挂载 |
| 按需加载（辅助） | `vcsUiHelpers` / `CodeMirrorFindBar` / `DetachedWorkbenchShell` + 4 个微型共享块 | 49,742 B 合计 | 49.74 kB | 独立审阅窗与懒加载视图共享辅助 chunk |

---

## 四、`npm run pack:dir` 打包产物实测对比（`release/win-unpacked`）

- **打包工具链**：`electron-builder 26.18.0` · `electron 45.6.1` · `platform=win32 arch=x64`（退出码 `0`）。
- **核心体积对比**：

| 产物指标 | `R.FINAL` / `G0` 基线 | `G.FINAL` 实测 | 绝对变化 | 降幅 / 结论 |
|---|---:|---:|---:|---|
| **`resources/app.asar` 体积** | **25.32 MiB** *(`R.FINAL`: 26,118,606 B)* | **8.06 MiB** *(8,455,083 B)* | **-17.26 MiB** | **-68.2%**（剔除 19 个纯前端重复依赖） |
| **`app.asar` 内部文件总数** | 2,334 文件 | **114 文件** | -2,220 文件 | **-95.1%**（消除 `lucide-react` 等海量零碎图标文件） |
| **`app.asar` `node_modules` 顶层目录** | 含 19 个纯前端包及传递依赖 | `["@lydell", "better-sqlite3", "node-addon-api", "ws"]` | 仅留 3 运行时依赖 + 1 必需桥接 | **PASS**（与 `package.json` `dependencies` 严格对齐） |
| **`resources/app.asar.unpacked`** | 47 文件 | 3.53 MiB（3,706,694 B，47 文件） | 保持完整 | **PASS**（5 个 `win32-x64` 原生二进制完整，0 非目标架构二进制） |
| **`Patchbay.exe`（含 ASAR integrity）** | 250,940,416 B | 250,940,416 B（239.32 MiB） | 0 B | **PASS**（Electron 45.6.1 运行时基座完整） |
| **`release/win-unpacked` 整目录** | — | **369.36 MiB**（387,297,459 B，119 文件） | 净降 ~17.3 MiB | **PASS**（含 Electron 运行时与解包原生模块） |

- **`app.asar.unpacked` 原生二进制逐项核验**：
  - `node_modules/better-sqlite3/prebuilds/win32-x64.node`（`2,021,888` B）
  - `node_modules/@lydell/node-pty-win32-x64/prebuilds/win32-x64/conpty.node`（`293,376` B）
  - `node_modules/@lydell/node-pty-win32-x64/prebuilds/win32-x64/conpty_console_list.node`（`134,656` B）
  - `node_modules/@lydell/node-pty-win32-x64/prebuilds/win32-x64/conpty/conpty.dll`（`110,152` B）
  - `node_modules/@lydell/node-pty-win32-x64/prebuilds/win32-x64/conpty/OpenConsole.exe`（`1,062,472` B）

---

## 五、全仓静态防线与系统不变量终验复测

| 检查项 | 门禁口径 | `G.FINAL` 实测结果 | 判定 |
|---|---|---|:---:|
| `: any` / `as any`（排除 `codex/generated/`） | `= 0` | **0 处** | **PASS** |
| `@ts-ignore` / `@ts-expect-error` | `= 0` | **0 处** | **PASS** |
| `console.log` / `TODO` / `FIXME` / `HACK` | `= 0` | **0 处** | **PASS** |
| `src/core/` 引入 `electron` | `= 0` | **0 处** | **PASS** |
| `src/` 运行时循环依赖（排除 `import type`） | `= 0` | **0 组** | **PASS** |
| `shell: true` / `.innerHTML =` 危险调用 | `= 0` | **0 处** | **PASS** |
| `src/renderer/` 无参 Zustand 全量订阅 | `= 0`（原 13 处） | **0 处** | **PASS** |
| `src/` `execFileSync` 同步阻塞子进程 | `= 0`（原 4 处） | **0 处** | **PASS** |
| `src/renderer/` 索引 `key={index/idx/i}` | `= 0`（原 6 处） | **0 处** | **PASS** |
| `src/core/` + `src/main/` `as unknown as` 双断言 | `= 0`（原核心边界 8 处） | **0 处** | **PASS** |
| `tsconfig.node.json` & `tsconfig.web.json` `noUnusedLocals`/`noUnusedParameters` | 双开启且 0 报错（原 20 处死代码） | **双 `true`，0 报错** | **PASS** |
| `npm run lint`（ESLint 9 Flat Config + React Hooks + `no-floating-promises`） | 0 error | **0 errors, 0 warnings** | **PASS** |
| `package.json` `dependencies` 纯净性 | 仅 3 个后端运行时依赖 | `@lydell/node-pty`、`better-sqlite3`、`ws` | **PASS** |
| `src/core/adapters/codex/generated/` 只读边界 | 零手改 | `git log` 最新提交仍为 `8aecabd`（P8 协议同步），阶段 G 零改动 | **PASS** |

---

## 六、SQLite `usage_records` 索引实证（`EXPLAIN QUERY PLAN`）

- **环境**：`better-sqlite3`（SQLite `3.54.1`）；`PRAGMA index_list('usage_records')` 确认存在 `idx_usage_records_created_at`（与 `idx_usage_records_project`、`idx_usage_records_session`、`sqlite_autoindex_usage_records_1` 并存，旧库热升级幂等无损）。
- **8 条核心查询前后实测执行计划对照**：

| 查询场景 | 治理前（无 `idx_usage_records_created_at`） | 治理后（含 `idx_usage_records_created_at`） |
|---|---|---|
| `UsageAnalyticsService.totals` | `SCAN u` | **`SEARCH u USING INDEX idx_usage_records_created_at (created_at>? AND created_at<?)`** |
| `UsageAnalyticsService.byProject` | `SCAN u USING INDEX idx_usage_records_project \| ... \| USE TEMP B-TREE FOR ORDER BY` | **`SEARCH u USING INDEX idx_usage_records_created_at (created_at>? AND created_at<?)`** `\| ...` |
| `UsageAnalyticsService.bySession` | `SCAN u USING INDEX idx_usage_records_session \| ... \| USE TEMP B-TREE FOR ORDER BY` | **`SEARCH u USING INDEX idx_usage_records_created_at (created_at>? AND created_at<?)`** `\| ...` |
| `UsageAnalyticsService.byEngineModel` | `SCAN u \| USE TEMP B-TREE FOR GROUP BY` | **`SEARCH u USING INDEX idx_usage_records_created_at (created_at>? AND created_at<?)`** `\| USE TEMP B-TREE FOR GROUP BY` |
| `UsageAnalyticsService.trend` | `SCAN u \| USE TEMP B-TREE FOR ORDER BY` | **`SEARCH u USING INDEX idx_usage_records_created_at (created_at>? AND created_at<?)`** *(已消除排序 B-Tree)* |
| `UsageAnalyticsService.paginatedRecords` | `SCAN u \| USE TEMP B-TREE FOR ORDER BY` | **`SEARCH u USING INDEX idx_usage_records_created_at (created_at>? AND created_at<?)`** `\| USE TEMP B-TREE FOR LAST TERM OF ORDER BY` |
| `UsageAnalyticsService.exportReport` | `SCAN u USING INDEX idx_usage_records_project \| ... \| USE TEMP B-TREE FOR ORDER BY` | **`SEARCH u USING INDEX idx_usage_records_created_at (created_at>? AND created_at<?)`** `\| ... \| USE TEMP B-TREE FOR LAST TERM OF ORDER BY` |
| `PatchbayRepository.listUsageRecords()` | `SCAN usage_records \| USE TEMP B-TREE FOR ORDER BY` | **`SCAN usage_records USING INDEX idx_usage_records_created_at`** *(消除全表排序)* |

---

## 七、两份体检源文档全项闭环核销矩阵

| 源条目 | 落点阶段 | 最终状态与实证摘要 |
|---|---|---|
| `H1` 渲染层代码分割 | `G1.2` + `G2.1` | **已闭环**：`React.lazy` + 19 个按需 chunk，主入口 `5,558.1 kB → 2,422.07 kB`（`-56.4%`），`mobile-shell` 零牵连 CM6/xterm。 |
| `H2` `package.json` 依赖归位 | `G1.1` | **已闭环**：19 个纯前端包移至 `devDependencies`，`app.asar` `25.32 MiB → 8.06 MiB`（`-68.2%`）。 |
| `H3` `noUnused*` + 轻量 ESLint | `G1.1` + `G1.4` | **已闭环**：20 处死代码清零并双开启 `noUnused*`；落地 ESLint 9 安全网并清零存量告警（`npm run lint` 0 errors, 0 warnings）。 |
| `M1` Zustand 无 selector 订阅 | `G1.2` | **已闭环**：13 处全量订阅清零，静态守卫测试 `tests/g1-bundle-and-selectors.test.ts` 长期护航。 |
| `M2` 跨文件重复工具收口 | `G1.3` | **已闭环**：统一 `src/shared/pairing.ts`、`src/shared/runtimeGuards.ts`、`pairingClient.ts`、`browserStorage.ts`、`modalOverlay.ts`。 |
| `M3` 主进程热路径同步 IO 异步化 | `G5.1` | **已闭环**：新增 `asyncFs.ts`，`FileTree`/`DataBackup`/`CliHistoryImport`/`TtlCleanup`/`ExternalIde` 异步化，全仓 `execFileSync` 清零（`4 → 0`）；`DiffService` 与 `Database` 短原子事务严格保护不动。 |
| `M4` SQLite `usage_records` 时间索引 | `G5.2` | **已闭环**：按 `G0` 授权幂等追加 `idx_usage_records_created_at`，8 条全局查询 `EXPLAIN QUERY PLAN` 100% 命中。 |
| `L1` 核心非预期异常诊断日志 | `G5.2` | **已闭环**：`DiagnosticLogger` 下沉至零 Electron 依赖 `src/core/utils/DiagnosticLogger.ts`，核心 listener/审计/meta 写盘失败接入节流脱敏 `debugThrottled`。 |
| `L2` 索引 `key` 与核心 `as unknown as` | `G2.3`/`G3.2`/`G3.3`/`G5.2` | **已闭环**：`src/renderer/` 6 处索引 `key` 清零；`src/core` + `src/main` 核心边界 8 处 `as unknown as` 清零。 |
| 上帝文件 `3.1`–`3.8` | `G2.1`–`G4.2` | **已闭环**：6 必拆 + 5 轻拆 100% 达标，原路径兼容、零行为漂移、零循环依赖。 |

---

## 八、`G.FINAL` 全量自动化终验命令实测快照

- **`npm run lint`**：退出码 `0`（`0 errors, 0 warnings`）。
- **`npm run typecheck`**：退出码 `0`（`tsconfig.node.json` + `tsconfig.web.json` 零报错）。
- **`npm run test:run -- --reporter=dot`**：退出码 `0`（`125 passed (125)`，`1203 passed | 2 skipped (1205)`，耗时 `14.11s`；2 skipped 仅为需 `PATCHBAY_LIVE_CLI_SMOKE=1` 的实机 CLI 冒烟，含 Chromium `round1-browser.test.ts` 通过）。
- **`PATCHBAY_REQUIRE_BUILD_ARTIFACTS=1 npx vitest run tests/security-and-build-smoke.test.ts tests/g5-db-index-and-hygiene.test.ts`**：退出码 `0`（`2 passed (2)`，`15 passed (15)`）。
- **`npm run build`**：退出码 `0`（`out/main/index.js` `1,217.61 kB`、`out/preload/index.js` `2.08 kB`、`out/renderer/assets/index-BCPkkO6z.js` `2,422.07 kB`，零循环 chunk 警告）。
- **`npm run pack:dir`**：退出码 `0`（`release/win-unpacked/resources/app.asar` `8.06 MiB`、`114` 文件；`release/` 已被 `.gitignore` 忽略，工作区零临时文件污染）。

---

## 九、人工实机终验签收指引（`M-G.1` & `M-G.2`）

本报告已于 `G.FINAL [CHECKPOINT]` 正式冻结定稿，阶段 G 自动推进流水线至此全部闭环停机。请人工按 [../roadmap/02-人工实机核验清单.md](../roadmap/02-人工实机核验清单.md) 完成以下两项实机抽检并核销：

1. **`M-G.1`（速赢实机抽检）**：直接启动 `release\win-unpacked\Patchbay.exe` 验证移除 19 个纯前端依赖后离线冷启动正常；依次打开设置/报表/导入/全局搜索弹窗、CM6 Diff 视图与终端，确认按需懒加载无白闪、无焦点丢失；手机浏览器经 Remote Gateway 访问 Mobile PWA 确认仅加载轻量 chunk（不下载 CM6/xterm）。
2. **`M-G.2`（架构治理终验抽检）**：抽检左栏分组置顶/拖拽/`SessionRow` 刷新、中栏双引擎流式对话/虚拟滚动/`Ctrl+F`/审批横幅、`PromptComposer` 补全与队列暂存箱、右栏大仓文件树搜索/只读预览/CM6 Diff 批注/VCS 视图、设置 6 Tab 脏保护与备份导出还原，确认零卡顿、零行为回归。
