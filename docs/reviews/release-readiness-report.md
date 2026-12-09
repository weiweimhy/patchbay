# Patchbay 发布就绪总评报告（Release Readiness Report）

> 关联施工图：[11-发布前全量代码审查与收敛施工图.md](../specs/11-发布前全量代码审查与收敛施工图.md) · 缺陷台账：[release-review-ledger.md](release-review-ledger.md) · 返回索引：[../Roadmap.md](../Roadmap.md)
> 更新日期：2026-12-10 · 评估阶段：`R1.G`（Round 1 发布门禁总评与自动循环调度）

---

## 一、当前门禁判定结论

- **当前状态**：`NOT_READY_LOOPING`
- **判定依据**：Round 1 全仓 7 切片源码审查、8 批次集中修复、2 切片独立对抗复审与自动化工程/打包门禁均已闭环；全表 95 项发现中已独立复审关闭 **74 项**（含 `9 P0`、`54 P1-Core`、`11 P1-NonCore`），但 `R1.V1` 与 `R1.V2` 对抗复审共计打回 5 项、新检出 1 项，导致当前仍剩余 **`Open P0 = 3`** 与 **`Open P1-Core = 3`**，未满足门禁 1（`Open P0 == 0` 且 `Open P1-Core == 0`）。
- **自动路由动作**：严格依据施工图第五节标准模板，在 [docs/Roadmap.md](../Roadmap.md) 的 `R.FINAL` 之前动态追加 **Round 2** 精准收敛队列（`R2.F1` 后端 5 项 + `R2.F2` 前端 1 项 + `R2.V1` 独立复审 + `R2.G` 门禁复核），交由流水线无缝续跑。

---

## 二、各轮次收敛曲线统计

| 轮次 | 新增 `P0` | 新增 `P1-Core` | 新增 `P1-NonCore` | 新增 `P2` | 已关闭 `P0` | 已关闭 `P1-Core` | 已关闭 `P1-NonCore` | 剩余 `Open P0` | 剩余 `Open P1-Core` | `fixed-pending-verify` | 自动化与 `pack:dir` 门禁 | 门禁结论 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| **Round 1**（`R1.1`–`R1.G`） | 12 | 57 *(56 R1 + 1 R1-V)* | 11 | 15 | 9 | 54 | 11 | **3** | **3** | 0 | **PASS**（全绿） | `NOT_READY_LOOPING` → 追加 Round 2 |

> 台账守恒校验（`docs/reviews/release-review-ledger.md` 实测脚本核对）：总条目 `95` = `verified-closed (74)` + `deferred-p2 (15)` + `open (6)`；`fixed-pending-verify = 0`；`Open P1-NonCore = 0`；`wontfix-waived (P1-NonCore) = 0`。

---

## 三、五大硬性发布准出门禁逐项核验（Round 1 实证）

| 门禁项 | 判定 | Round 1 实证核验结果 |
|---|---|---|
| **1. 缺陷清零门禁** | **FAIL（触发 Round 2）** | `Open P0 = 3`（要求 `= 0`）、`Open P1-Core = 3`（要求 `= 0`）；其余子项已达标：`fixed-pending-verify = 0`、`wontfix-waived (P1-NonCore) = 0 <= 3`、已关闭 74 项均由独立复审 `R1.V1`/`R1.V2` 核验。 |
| **2. 全仓源码覆盖门禁** | **PASS** | `R1.1`–`R1.7` 7 大切片 100% 完成首轮全量源码级逐模块审查（覆盖 `src/shared`、`src/main`、`src/preload`、`src/core`、`src/renderer`、`scripts`、`.github/workflows`、`electron-builder.yml`、`package.json`、`tests`，排除只读 `src/core/adapters/codex/generated/`）；`R1.8` 完成去重定级；`R1.V1`（39 项）与 `R1.V2`（40 项）100% 完成本轮修复的独立对抗复审。 |
| **3. 自动化工程与打包门禁** | **PASS** | `npm run typecheck` 退出码 `0`；`npm run test:run` 退出码 `0`（`102 passed (102)`、`1043 passed \| 2 skipped (1045)`，2 skipped 为需 `PATCHBAY_LIVE_CLI_SMOKE=1` 的实机 CLI 冒烟，含 `tests/round1-browser.test.ts` Chromium 交互测试通过）；`npm run build` 退出码 `0`；`npm run pack:dir` 退出码 `0`；`PATCHBAY_REQUIRE_BUILD_ARTIFACTS=1 npx vitest run tests/security-and-build-smoke.test.ts` `6 passed (6)`。 |
| **4. 安全与系统不变量零违背** | **PASS** | 自动化扫描与 `AGENTS.md` 11 条系统不变量逐项核验通过：`src/core/`（51 文件）零 `electron` 导入；全仓 `src/`（188 文件）零 `window.confirm` / `window.alert` / `window.prompt` 残留；`src/core/adapters/codex/generated/` 零手改；`release/` 被 `.gitignore` 忽略且工作区无调试残留或凭据文件。 |
| **5. 发布文档与人工终审交接** | **IN_PROGRESS（待 `R.FINAL` 冻结）** | 已建立本报告并记录 Round 1 全量实证与 Round 2 调度明细；待 Round 2 清零剩余 6 项并通过 `R2.G` 后，于 `R.FINAL [CHECKPOINT]` 定稿冻结并交由人工完成 `M-R.FINAL` 终审签收。 |

### 3.1 `R1.G` 自动化构建与 `pack:dir` 打包实测快照

- **`npm run build`（`electron-vite build`）**：
  - `out/main/index.js`：`1,059.20 kB`（68 modules）
  - `out/preload/index.js`：`2.08 kB`（2 modules）
  - `out/renderer/`：`index.html`（`0.89 kB`）、`assets/index-BlFa19IL.css`（`490.86 kB`）、`assets/index-CDCChKlS.js`（`5,331.37 kB`，1783 modules）
- **`npm run pack:dir`（`electron-builder 26.18.0`，`electron 45.6.1`，`win32-x64`）**：
  - `release/win-unpacked/Patchbay.exe`：`250,940,416` 字节（已写入 ASAR integrity 校验资源）
  - `release/win-unpacked/resources/app.asar`：`26,114,794` 字节，`2,334` 个文件，完整包含 `out/main/index.js`、`out/preload/index.js`、`out/renderer/index.html`、`resources/icon.ico`、`resources/icon.png`、`package.json`
  - `release/win-unpacked/resources/app.asar.unpacked`：完整解包 `node_modules/better-sqlite3/prebuilds/win32-x64.node`（`2,021,888` 字节）及 `node_modules/@lydell/node-pty-win32-x64/prebuilds/win32-x64/{conpty.node, conpty_console_list.node, conpty/conpty.dll, conpty/OpenConsole.exe}`，且正确排除了非 `win32-x64` 平台二进制
  - 工作区核验：`git status --short` 零 `release/` 污染

---

## 四、Round 2 待清零阻断缺陷清单（6 项：`3 P0` + `3 P1-Core`）

### 4.1 `R2.F1` 定向修复范围（Core/Main/工程层，5 项）

| ID | 严重度 | 维度 | 来源 | 涉及文件 | 剩余待闭环根因缺口 |
|---|---|---|---|---|---|
| `RV-011` | `P0` | `D2` | `R1.V1` 打回 | `src/core/db/Database.ts` | `applyStagedPendingRestore` 原子替换后调用 `removeSqliteSidecars` 静默吞错且未校验旧 `-wal` 已清除，旧 WAL 残留可于 `new Database()` 时回放损毁新库 |
| `RV-012` | `P0` | `D2` | `R1.V1` 打回 | `src/core/adapters/agy/AgyAcpAdapter.ts` | 审批请求在缺 `rawInput` 或未识别键时遗漏标记 `targetMissing: true`（仅 Codex 侧已实现），将触发 `approvalRules.ts` `summary` 回退解析 |
| `RV-033` | `P0` | `D2` | `R1.V1` 打回 | `src/core/services/PatchbayCore.ts`、`src/core/gateway/RemotePolicyGuard.ts` | `runSetSessionMode` 热改模式未同步更新 `turnBuffer.mode`，`read-only` 回合被热切 `approve-edits`/`auto` 后可绕过 `forceApprovalForRemote` 策略执行远端 `steerSession` |
| `RV-022` | `P1-Core` | `D3` | `R1.V1` 打回 | `src/core/services/PatchbayCore.ts` | `restoreBackupArchive` 热还原清空 `paired_devices` 并关闭 `remoteGateway.enabled` 后未调用 `this.gateway.stop()`，既有在线远端 WS 设备仍可持续发 RPC 访问新库 |
| `RV-095` | `P1-Core` | `D2` | `R1-V` 新增 | `src/core/gateway/RemotePolicyGuard.ts`、`src/core/services/PatchbayCore.ts`、`src/core/handoff/HandoffPackService.ts` | `forkSessionFromMessage` 在三层均缺失 `targetEngine` 白名单校验，远端可写入非法引擎名至 SQLite 致毒会话后续操作/删除/热还原全部抛错 |

### 4.2 `R2.F2` 定向修复范围（Renderer/移动端/样式层，1 项）

| ID | 严重度 | 维度 | 来源 | 涉及文件 | 剩余待闭环根因缺口 |
|---|---|---|---|---|---|
| `RV-088` | `P1-Core` | `D6`/`D2` | `R1.V2` 打回 | `src/renderer/utils/composerHelpers.ts`、`tests/r1-f3b-renderer-modals-mobile-css-fixes.test.ts` | `PERSISTED_BUSINESS_STORAGE_KEYS` 中队列/暂存箱/侧聊 3 个存储键名硬编码拼错（应与 `FOLLOW_UP_QUEUE_STORAGE_KEY`/`PROMPT_STASH_STORAGE_KEY`/`SIDE_CHAT_THREADS_STORAGE_KEY` 保持同源引用），导致登出清理残留且单测形成同义反复假绿 |

---

## 五、Round 1 已独立复审关闭的重点缺陷摘要（74 项 `verified-closed`）

- **已关闭 `P0`（9 / 12 项）**：
  - `RV-001`（主/辅窗启用 `sandbox: true` 与生产态 CSP）、`RV-002`（插件 `<webview>` `will-redirect`/`will-frame-navigate` 与分区权限拒绝）、`RV-003`（审批规则单 `&` 串联与 `git --flag=value` 绕过拦截）、`RV-013`（宿主 MCP 只读会话禁止创建/提权 `auto` 会话）、`RV-014`（双引擎适配器尊重 `forceApproval` 防止运行中切 `turbo` 绕过审批锁）、`RV-034`（`VcsService.restoreFromTrash` 取消无 `.meta.json` 放行防止跨项目覆写）、`RV-035`（插件禁止跳转 `127.0.0.1` 及缺 `partition` fail-closed）、`RV-048`（修复 `WorkspaceRuntimeView` Hooks 顺序违规并增设 `RootErrorBoundary`）、`RV-085`（修复 `validatePluginEntryInput` 裸 `%` `URIError` 白屏与 UNC 路径拦截）。
- **已关闭 `P1-Core`（54 / 57 项）**：
  - Main/Shared/Core/工程层（27 项）：`RV-004`–`RV-007`、`RV-015`–`RV-021`、`RV-023`–`RV-028`、`RV-036`–`RV-045`、`RV-090`（覆盖主进程异常守卫、IPC 校验、Stdio 有界读与进程树清理、`PatchbayCore` 中止/并发/TTL/Always-on Skill、远端 L2 门禁与路径校验、Diff 备份与 64MiB LRU、Git/SVN Windows 边界、Terminal 健壮性及安全测试防假绿）。
  - Renderer/移动端/样式层（27 项）：`RV-049`–`RV-053`、`RV-058`–`RV-067`、`RV-074`–`RV-080`、`RV-084`、`RV-086`、`RV-087`、`RV-089`（覆盖 `WebSocketTransport` 追帧与半开重连、跨主机代际守卫、`ChatStore`/`WorkbenchStore` 竞态与 LRU、`safeMarkdown` 协议白名单、追问队列与侧聊隔离、CM6 Diff 批注跨窗原子同步与 `\r` 规范化、隐藏终端 `Esc` 释放、Doctor 循环切断、堆叠上下文与暗色变量零残留）。
- **已关闭 `P1-NonCore`（11 / 11 项，全部顺手清零）**：
  - `RV-054`、`RV-055`、`RV-068`–`RV-071`、`RV-081`、`RV-082`、`RV-091`–`RV-093`。

---

## 六、已知局限与后续 Backlog

- **保留 `P1-NonCore` 豁免项（`wontfix-waived`）**：`0` 项（上限 `≤ 3`）。
- **保留 `P2` 工程卫生 Backlog（`deferred-p2`，共 15 项，不阻断发布）**：
  - 工程与主进程：`RV-008`（`sync-codex-types.ps1` 跨卷移动）、`RV-009`（`release.yml` 手动草稿参数与硬编码版本号）、`RV-010`（macOS Dock 重开 `isQuitting` 状态）。
  - Core：`RV-029`（备份设置脱敏字段与原子重命名重试）、`RV-030`（双引擎非阻断边界提示）、`RV-031`（宿主 MCP 停服与历史导入次级边界）、`RV-032`（看门狗与项目 Skill 目录边界）、`RV-046`（二进制探测/代理对裁剪/`taskkill` 路径）、`RV-047`（外部 IDE 探测与切换元数据回滚）。
  - Renderer：`RV-056`、`RV-057`、`RV-072`、`RV-073`、`RV-083`、`RV-094`（各面板非阻断交互、图表与次级边界卫生汇总，详见 [release-review-ledger.md](release-review-ledger.md)）。

---

## 七、最终人工发布签收指引（待 `R.FINAL` 激活）

待 Round 2（或后续轮次）满足 5 大硬性门禁并完成 `R.FINAL [CHECKPOINT]` 后，由人工按 [../roadmap/02-人工实机核验清单.md](../roadmap/02-人工实机核验清单.md) 中的 `M-R.FINAL` 执行最终签收：审阅本报告定稿与已知局限，在干净 Windows 环境验证 `npm run dist:win` 生成的 NSIS / 便携版安装包并抽检双引擎核心链路，确认无误后再打 Tag 正式发版。
