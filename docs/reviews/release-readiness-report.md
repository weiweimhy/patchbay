# Patchbay 发布就绪总评报告（Release Readiness Report）

> 关联施工图：[11-发布前全量代码审查与收敛施工图.md](../specs/11-发布前全量代码审查与收敛施工图.md) · 缺陷台账：[release-review-ledger.md](release-review-ledger.md) · 返回索引：[../Roadmap.md](../Roadmap.md)
> 冻结日期：2026-12-10 · 评估阶段：`R.FINAL [CHECKPOINT]`（最终冻结定稿，自动流水线正常停机，待人工 `M-R.FINAL` 终审签收）
> 冻结基线：`package.json` 版本 `v0.1.0` · 最后业务代码提交 `6d236d3`（`R2.F2`）· 独立复审 `f7b339f`（`R2.V1`）· 门禁放行 `5bf5e1d`（`R2.G`）

---

## 一、最终冻结门禁判定结论

- **最终判定状态**：`READY_FOR_RELEASE`（**已于 `R.FINAL` 冻结定稿**）
- **判定依据**：Round 1 与 Round 2 全仓代码审查、定向修复、独立对抗复审、系统不变量核验与 `R.FINAL` 全量工程/打包终验已 100% 达标通过。全表 95 项发现中全部 **80 项阻断与高影响缺陷**（`12 / 12 P0`、`57 / 57 P1-Core`、`11 / 11 P1-NonCore`）均已由独立无状态复审 Worker（`R1.V1`、`R1.V2`、`R2.V1`）实证关闭为 `verified-closed`，Round 2 复审零打回、零新增回归；剩余 15 项均为不阻断发布的 `P2`（`deferred-p2`），严格满足 `Open P0 == 0`、`Open P1-Core == 0`、`fixed-pending-verify == 0`、`wontfix-waived (P1-NonCore) == 0 <= 3` 及全部自动化工程与打包门禁。
- **收口与交接动作**：`R.FINAL [CHECKPOINT]` 已完成台账终核、本报告冻结定稿与全量终验打包（本阶段零修改 `src/` 与 `tests/`），勾选 `Roadmap.md#R.FINAL` 后自动流水线正常停机，移交人工执行 `M-R.FINAL` 最终实机签收并决定正式打 Tag 发版。

---

## 二、各轮次收敛曲线统计

| 轮次 | 新增 `P0` | 新增 `P1-Core` | 新增 `P1-NonCore` | 新增 `P2` | 本轮关闭 `P0` | 本轮关闭 `P1-Core` | 本轮关闭 `P1-NonCore` | 剩余 `Open P0` | 剩余 `Open P1-Core` | `fixed-pending-verify` | 自动化与 `pack:dir` 门禁 | 门禁结论 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| **Round 1**（`R1.1`–`R1.G`） | 12 | 57 *(56 R1 + 1 R1-V)* | 11 | 15 | 9 | 54 | 11 | 3 | 3 | 0 | **PASS**（全绿） | `NOT_READY_LOOPING` → 追加 Round 2 |
| **Round 2**（`R2.F1`–`R2.G`） | 0 | 0 | 0 | 0 | 3 | 3 | 0 | **0** | **0** | **0** | **PASS**（全绿） | **`READY_FOR_RELEASE`** → 放行 `R.FINAL` |
| **`R.FINAL`**（终验冻结） | 0 | 0 | 0 | 0 | 0 | 0 | 0 | **0** | **0** | **0** | **PASS**（终验全绿） | **`READY_FOR_RELEASE`（已冻结停机）** |
| **累计汇总** | **12** | **57** | **11** | **15** | **12** | **57** | **11** | **0** | **0** | **0** | **PASS**（全绿） | **最终发布就绪（待 `M-R.FINAL` 签收）** |

> 台账守恒校验（`R.FINAL` 独立脚本逐行复核 `docs/reviews/release-review-ledger.md`）：总条目 `95`（`RV-001`–`RV-095`，95 个唯一 ID 无缺号）= `verified-closed (80)` + `deferred-p2 (15)`；`Open P0 = 0`、`Open P1-Core = 0`、`Open P1-NonCore = 0`、`fixed-pending-verify = 0`、`wontfix-waived (P1-NonCore) = 0`。

---

## 三、五大硬性发布准出门禁逐项核验（`R.FINAL` 最终实证）

| 门禁项 | 判定 | `R.FINAL` 终验实证核验结果 |
|---|---|---|
| **1. 缺陷清零门禁** | **PASS** | `Open P0 = 0`（要求 `= 0`）、`Open P1-Core = 0`（要求 `= 0`）、`fixed-pending-verify = 0`（要求 `= 0`）、`wontfix-waived (P1-NonCore) = 0`（要求 `<= 3`）；全部 80 项已关闭缺陷均经独立复审 Worker（`R1.V1`、`R1.V2`、`R2.V1`）核验真实源码与回归单测，Round 2 复审零打回、零新增回归。 |
| **2. 全仓源码覆盖门禁** | **PASS** | `R1.1`–`R1.7` 7 大切片 100% 完成首轮全量源码级逐模块审查（覆盖 `src/shared`、`src/main`、`src/preload`、`src/core`、`src/renderer`、`scripts`、`.github/workflows`、`electron-builder.yml`、`package.json`、`tests`，排除只读 `src/core/adapters/codex/generated/`）；`R1.8` 完成去重定级；`R1.V1`（39 项）、`R1.V2`（40 项）与 `R2.V1`（6 项）100% 完成全部修复源文件及关联调用方的独立对抗复审。 |
| **3. 自动化工程与打包门禁** | **PASS** | `npm run typecheck` 退出码 `0`；`npm run test:run` 退出码 `0`（`102 passed (102)`、`1050 passed \| 2 skipped (1052)`，2 skipped 仅为需 `PATCHBAY_LIVE_CLI_SMOKE=1` 的实机 CLI 冒烟，零新增 `.skip`，含 `tests/round1-browser.test.ts` Chromium 交互测试通过）；`npm run build` 退出码 `0`；`npm run pack:dir` 退出码 `0`；`PATCHBAY_REQUIRE_BUILD_ARTIFACTS=1 npx vitest run tests/security-and-build-smoke.test.ts` `6 passed (6)`。 |
| **4. 安全与系统不变量零违背** | **PASS** | 自动化扫描与 `AGENTS.md` 全部 11 条系统不变量逐项复核通过：`src/core/`（51 文件）零 `electron` 导入；全仓 `src/`（188 文件，不含只读生成目录）零 `window.confirm` / `window.alert` / `window.prompt` 残留；`src/core/adapters/codex/generated/` 零手改（`git log` 仅 `8aecabd` 协议同步）；根目录零 `.env*`、零硬编码凭据、零调试残留文件，`release/` 已被 `.gitignore` 忽略且 `git status` 仅含文档变更。 |
| **5. 发布文档与人工终审交接** | **PASS** | 本报告已于 `R.FINAL` 最终冻结定稿，完整包含多轮收敛统计、12 项 `P0` + 57 项 `P1-Core` + 11 项 `P1-NonCore` 已闭环摘要、保留 15 项 `P2` 已知局限与 `R.FINAL` 终验构建/打包实测快照；流水线在 `R.FINAL [CHECKPOINT]` 正常停机并移交人工完成 `M-R.FINAL` 终审签收。 |

### 3.1 `R.FINAL` 自动化构建与 `pack:dir` 终验实测快照

- **`npm run typecheck`**：退出码 `0`（`tsconfig.node.json` + `tsconfig.web.json` 零报错）。
- **`npm run test:run`**：退出码 `0`（`102 passed (102)`、`1050 passed | 2 skipped (1052)`，耗时 `25.77s`；`PATCHBAY_REQUIRE_BUILD_ARTIFACTS=1 npx vitest run tests/security-and-build-smoke.test.ts` 独立复测 `6 passed (6)`）。
- **`npm run build`（`electron-vite build`）**：
  - `out/main/index.js`：`1,063.01 kB`（68 modules）
  - `out/preload/index.js`：`2.08 kB`（2 modules）
  - `out/renderer/`：`index.html`（`0.89 kB`）、`assets/index-BlFa19IL.css`（`490.86 kB`）、`assets/index-Bl-FbPXe.js`（`5,331.37 kB`，1783 modules）
- **`npm run pack:dir`（`electron-builder 26.18.0`，`electron 45.6.1`，`win32-x64`）**：退出码 `0`，无新增告警：
  - `release/win-unpacked/Patchbay.exe`：`250,940,416` 字节（已写入 ASAR integrity 校验资源）
  - `release/win-unpacked/resources/app.asar`：`26,118,606` 字节，`2,334` 个文件，实证完整包含 `out/main/index.js`、`out/preload/index.js`、`out/renderer/index.html`、`resources/icon.ico`、`resources/icon.png`、`package.json`
  - `release/win-unpacked/resources/app.asar.unpacked`（47 文件）：实证完整解包 `node_modules/better-sqlite3/prebuilds/win32-x64.node`（`2,021,888` 字节）及 `node_modules/@lydell/node-pty-win32-x64/prebuilds/win32-x64/{conpty.node (293,376 B), conpty_console_list.node (134,656 B), conpty/conpty.dll (110,152 B), conpty/OpenConsole.exe (1,062,472 B)}`，非 `win32-x64` 原生二进制数量为 `0`
  - 工作区核验：`git status --short` 零 `release/` 污染、零 `src/` 或 `tests/` 改动

---

## 四、Round 2 闭环收口的 6 项阻断缺陷（`3 P0` + `3 P1-Core`，全部 `verified-closed`）

| ID | 严重度 | 维度 | 修复批次 | 复审结论 | 根因修复与回归测试摘要 |
|---|---|---|---|---|---|
| `RV-011` | `P0` | `D2` | `R2.F1` (`032d0ce`) | `R2.V1` 关闭 | `Database.applyStagedPendingRestore` 改为将旧 `-wal`/`-shm`/`-journal` 暂移至同卷临时目录并强校验彻底清除，任一步失败即完整回滚主库与侧车文件，消除旧 WAL 回放损毁新库风险（`tests/r1-f1c-core-lifecycle-backup-ttl.test.ts`）。 |
| `RV-012` | `P0` | `D2` | `R2.F1` (`032d0ce`) | `R2.V1` 关闭 | `AgyAcpAdapter` 审批提取在缺失 `rawInput` 或未识别目标字段时统一标记 `targetMissing: true`（与 Codex 对齐 fail-closed），阻止 `approvalRules.ts` 回退解析 `summary` 绕过高危硬拦截（`tests/r1-f1b-core-adapters-mcp-probe-import.test.ts`）。 |
| `RV-033` | `P0` | `D2` | `R2.F1` (`032d0ce`) | `R2.V1` 关闭 | `PatchbayCore.runSetSessionMode` 按 `MODE_PRIVILEGE_RANK` 高水位单调同步活跃回合 `turn.mode`，配合 `RemotePolicyGuard` 双模式校验彻底关闭热切提权后再回切绕过 `forceApprovalForRemote` 远端 `steerSession` 的漏洞（`tests/r1-f1d-core-gateway-diff-vcs-fixes.test.ts`）。 |
| `RV-022` | `P1-Core` | `D3` | `R2.F1` (`032d0ce`) | `R2.V1` 关闭 | `PatchbayCore.restoreBackupArchive` 热还原清空 `paired_devices` 并停用远端网关时同步作废待兑配对码并立即调用 `this.gateway.stop()` 断开全部在线 WS 会话（`tests/r1-f1c-core-lifecycle-backup-ttl.test.ts`）。 |
| `RV-095` | `P1-Core` | `D2` | `R2.F1` (`032d0ce`) | `R2.V1` 关闭 | `RemotePolicyGuard`、`PatchbayCore.forkSessionFromMessage`/`createSession` 与 `HandoffPackService` 三层补齐 `targetEngine`（`agy`/`codex`）白名单校验，并加固适配器索引防卫（`tests/r1-f1d-core-gateway-diff-vcs-fixes.test.ts`）。 |
| `RV-088` | `P1-Core` | `D6`/`D2` | `R2.F2` (`6d236d3`) | `R2.V1` 关闭 | 在 `composerHelpers.ts` 集中定义 5 个规范业务存储键（4 个 Store 单向重导出、零循环依赖），消除 `PERSISTED_BUSINESS_STORAGE_KEYS` 键名拼错导致的登出清理残留，并替换为覆盖真实 Store 读写全清的回归单测（`tests/r1-f3b-renderer-modals-mobile-css-fixes.test.ts`）。 |

---

## 五、全量已独立复审关闭缺陷总览（80 / 80 项 `verified-closed`）

- **已关闭 `P0`（12 / 12 项，100% 清零）**：
  - Round 1 关闭（9 项）：`RV-001`（主/辅窗启用 `sandbox: true` 与生产态 CSP）、`RV-002`（插件 `<webview>` `will-redirect`/`will-frame-navigate` 与分区权限拒绝）、`RV-003`（审批规则单 `&` 串联与 `git --flag=value` 绕过拦截）、`RV-013`（宿主 MCP 只读会话禁止创建/提权 `auto` 会话）、`RV-014`（双引擎适配器尊重 `forceApproval` 防止运行中切 `turbo` 绕过审批锁）、`RV-034`（`VcsService.restoreFromTrash` 取消无 `.meta.json` 放行防止跨项目覆写）、`RV-035`（插件禁止跳转 `127.0.0.1` 及缺 `partition` fail-closed）、`RV-048`（修复 `WorkspaceRuntimeView` Hooks 顺序违规并增设 `RootErrorBoundary`）、`RV-085`（修复 `validatePluginEntryInput` 裸 `%` `URIError` 白屏与 UNC 路径拦截）。
  - Round 2 关闭（3 项）：`RV-011`（暂存还原同卷侧车迁出校验与失败回滚）、`RV-012`（`AgyAcpAdapter` 缺目标 `targetMissing: true` fail-closed）、`RV-033`（活跃回合 `MODE_PRIVILEGE_RANK` 高水位同步与远端 `steerSession` 双模式门禁）。
- **已关闭 `P1-Core`（57 / 57 项，100% 清零）**：
  - Main/Shared/Core/工程层（30 项）：`RV-004`–`RV-007`（4）、`RV-015`–`RV-028`（14）、`RV-036`–`RV-045`（10）、`RV-090`（1）、`RV-095`（1）（覆盖主进程异常守卫、IPC 校验、Stdio 有界读与进程树清理、`PatchbayCore` 中止/热还原停网关/并发/TTL/Always-on Skill、远端 L2 门禁与引擎白名单、Diff 备份与 64MiB LRU、Git/SVN Windows 边界、Terminal 健壮性及安全测试防假绿）。
  - Renderer/移动端/样式层（27 项）：`RV-049`–`RV-053`（5）、`RV-058`–`RV-067`（10）、`RV-074`–`RV-080`（7）、`RV-084`（1）、`RV-086`–`RV-089`（4）（覆盖 `WebSocketTransport` 追帧与半开重连、跨主机代际守卫、`ChatStore`/`WorkbenchStore` 竞态与 LRU、`safeMarkdown` 协议白名单、追问队列与侧聊隔离、CM6 Diff 批注跨窗原子同步与 `\r` 规范化、隐藏终端 `Esc` 释放、Doctor 循环切断、移动端业务存储键同源登出清理、堆叠上下文与暗色变量零残留）。
- **已关闭 `P1-NonCore`（11 / 11 项，100% 清零）**：
  - `RV-054`、`RV-055`、`RV-068`–`RV-071`、`RV-081`、`RV-082`、`RV-091`–`RV-093`。

---

## 六、已知局限与后续 Backlog（冻结发布说明）

- **保留 `P1-NonCore` 豁免项（`wontfix-waived`）**：`0` 项（上限 `≤ 3`）。
- **保留 `P2` 工程卫生 Backlog（`deferred-p2`，共 15 项，不阻断发布，完整细节见 [release-review-ledger.md](release-review-ledger.md)）**：
  - 工程与主进程（3 项）：`RV-008`（`sync-codex-types.ps1` 跨卷移动）、`RV-009`（`release.yml` 手动草稿参数与硬编码版本号）、`RV-010`（macOS Dock 重开 `isQuitting` 状态）。
  - Core（6 项）：`RV-029`（备份设置脱敏字段与原子重命名重试）、`RV-030`（双引擎非阻断边界提示）、`RV-031`（宿主 MCP 停服与历史导入次级边界）、`RV-032`（看门狗与项目 Skill 目录边界）、`RV-046`（二进制探测/代理对裁剪/`taskkill` 路径）、`RV-047`（外部 IDE 探测与切换元数据回滚）。
  - Renderer（6 项）：`RV-056`、`RV-057`、`RV-072`、`RV-073`、`RV-083`、`RV-094`（各面板非阻断交互、图表与次级边界卫生汇总）。

---

## 七、最终人工发布签收指引（`M-R.FINAL`）

本报告已于 `R.FINAL [CHECKPOINT]` 正式冻结定稿，自动流水线至此正常停机。请人工按 [../roadmap/02-人工实机核验清单.md](../roadmap/02-人工实机核验清单.md) 中的 `M-R.FINAL`（及视需要并查 `M-P3.3`–`M-P7.2` 剩余人工实机项）完成最终发版签收：

1. 审阅本报告第五节（80 项已闭环）与第六节（15 项 `P2` 已知局限），确认可接受随首版 `v0.1.0` 发布；
2. 执行 `npm run dist:win` 与 `npm run checksums:win` 生成 Windows NSIS 安装包、便携版与 `SHA256SUMS.txt`；
3. 在干净 Windows 环境安装/启动打包产物，抽检双引擎（`agy` / `codex`）核心对话、只读/审批锁、CM6 内联 Diff、VCS 与持久化终端链路；
4. 确认全部实机检查无误后，核销 `M-R.FINAL` 并由人工创建正式 Tag（如 `v0.1.0`）推送发版。
