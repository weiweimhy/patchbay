# G0 阶段交接：阶段 G 授权边界与技术契约冻结

- 日期：2026-12-11
- 状态：DONE（`[CHECKPOINT]` 待人工拍板后推进 `G1.1`）
- 关联阶段：Roadmap.md#G0

## 1. 本阶段结果摘要

- 严格遵守 `[PLAN] [CHECKPOINT]` 只读源码纪律（零修改 `src/`、`tests/`、`package.json`、`tsconfig*.json`、`electron.vite.config.ts`，未安装任何依赖），对照真实代码与构建产物核验了阶段 G 全部 4 项授权边界及现状基线漂移。
- 在 [14-G-架构治理与性能重构施工图.md](../specs/14-G-架构治理与性能重构施工图.md) 新增第 `1.3` 节冻结 4 项技术契约与实测基线，并针对 `G1.2` 懒加载提前识别出 4 处真实静态耦合阻断点（避免编码期假懒加载或循环 chunk）。
- 已更新 `docs/Roadmap.md`（勾选 `G0`、阶段 G 进度 `1 / 19`、刷新交接与下一步指针）。

## 2. 关键改动与接口契约（4 项待拍板授权清单）

- `docs/specs/14-G-架构治理与性能重构施工图.md`：冻结以下 4 项边界并校准最新基线：
  1. **决策 1（`H3` 后半 · 仅 `G1.4`）**：新增 4 个轻量 ESLint 9 `devDependencies`（`eslint@^9`、`@eslint/js@^9`、`typescript-eslint@^8`、`eslint-plugin-react-hooks@^5`，适配 `Node v24.19.0` + `TS ^5.8.3` + `React ^19.1.0`）；规则仅聚焦 `react-hooks/rules-of-hooks`、`react-hooks/exhaustive-deps`、`@typescript-eslint/no-floating-promises`、`no-explicit-any` 与禁 `console.log`，忽略 `src/core/adapters/codex/generated/**`、`out/**`、`release/**`；不引入格式风格规则，注册 `"lint": "eslint src tests"`。
  2. **决策 2（`M4` · 仅 `G5.2`）**：在 `src/core/db/Database.ts` 的 `SCHEMA_SQL` 末尾幂等追加 `CREATE INDEX IF NOT EXISTS idx_usage_records_created_at ON usage_records(created_at DESC);`，零改表列、零改存量数据，兼容旧库升级与 `restoreFromFile()`，覆盖 `UsageAnalyticsService` 6 条全局查询与 `repositories.ts:827`。
  3. **决策 3（`H2` · 仅 `G1.1`）**：静态扫描证实 `src/main/`、`src/core/`、`src/preload/`、`src/shared/` 对 19 个纯前端包导入为 `0` 处；`dependencies` 仅留 `better-sqlite3`、`@lydell/node-pty`、`ws`（版本不变），其余 19 包（`node_modules` 直接占 `45.36 MB`）原版本移入 `devDependencies`；当前 `app.asar` 基线 `25.32 MB`。
  4. **决策 4（`H1` · 仅 `G1.2`）**：`React.lazy` 覆盖 5 个低频弹窗、`MobilePwaShell`、`DetachedWorkbenchShell`、`RightWorkbench`、`CodeMirrorDiffView`、`TerminalPanel`；`manualChunks` 分离 `vendor-react`、`vendor-codemirror`、`vendor-xterm`、`mobile-shell`；当前 `out/renderer/assets/` 基线 `index-MYveQasQ.js` **5,558.1 KB**、`index-CZa-9mVf.css` **562.9 KB**。
- **漂移校准（相对体检文档）**：`noUnused*` 仍为 20 处（仅 `PatchbayCore.ts` 漂移至 `L3945`）；Zustand 无 selector 订阅仍为 13 处（仅 `HomeStage.tsx` 漂移至 `L168`）；11 个拆分目标当前物理行数基线已更新至 `14-G` 第 `1.3` 节（`ChatPane.tsx` `9,336`、`PromptComposer.tsx` `5,131`、`RightWorkbench.tsx` `4,556`、`SettingsModal.tsx` `4,947` 等）。
- `docs/Roadmap.md`：勾选 `- [x] **G0**` 并附本交接链接。

## 3. 实证验证记录

- 运行命令：`npm run typecheck`
- 实测结果：退出码 `0`（`tsconfig.node.json` 与 `tsconfig.web.json` 零报错）。
- 只读核验实证：
  - 非渲染目录前端包静态导入：`0` 处（主/核/预加载仅外部引用 `better-sqlite3`、`@lydell/node-pty`、`ws`、`electron`）；
  - `tsc --noEmit --noUnusedLocals --noUnusedParameters` 复核：`node` 17 处 + `web` 3 处 = 精确 `20` 处（生产 7 + 测试 13）；
  - Zustand 无参全量订阅复核：精确 `13` 处（10 个文件）；
  - 基线产物核验：`out/renderer/assets/index-MYveQasQ.js` = `5,558.1 KB`，`release/win-unpacked/resources/app.asar` = `25.32 MB`。

## 4. 交接给下一阶段（事实与注意点）

- **人工 `[CHECKPOINT]` 确认点**：请确认上述 4 项决策（尤其决策 1 的 4 个 ESLint `devDependencies` 与决策 2 的 `idx_usage_records_created_at` 索引）是否全部批准；若调整或否决任一项，更新 `14-G` 第 `1.3` 节后再继续推进。
- **下一阶段入口（`G1.1`）**：保持原版本范围将 19 包移至 `devDependencies`、清零 20 处 `noUnused*` 并在双 tsconfig 开启 `noUnusedLocals`/`noUnusedParameters`，执行 `npm run pack:dir` 对照 `25.32 MB` 基线。
- **`G1.2` 必踩坑规避（已提前定位）**：
  1. `App.tsx:21` 静态导入 `TerminalPanel.tsx` 的 `clearGlobalTerminalBuffers`/`dispatchGlobalTerminalEvent`，必须先抽至 `src/renderer/utils/terminalEventBus.ts`；
  2. `TerminalPanel.tsx:33` 静态导入 `codeMirrorShared.ts` 的 `getCurrentDomTheme`/`observeDomTheme`，必须先抽至 `src/renderer/utils/domTheme.ts`（防 `vendor-xterm` 牵连 `vendor-codemirror`）；
  3. `App.tsx:1095–1099` 当前无条件渲染 5 个弹窗，必须先加单布尔 store selector 条件挂载，否则 `React.lazy` 会首屏立即加载；
  4. `main.tsx:3` 的 `@xterm/xterm/css/xterm.css` 移入 `TerminalPanel.tsx`，并在 `App.tsx` 懒加载 `RightWorkbench` 以确保 Mobile PWA 零下载 CM6/xterm。
