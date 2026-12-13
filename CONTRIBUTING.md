# 贡献指南（Contributing to Patchbay）

> **English Quick Reference**: Target platform is **Windows 10/11 x64** with **Node.js 24**. Run `npm ci`, then verify changes with `npm run lint`, `npm run typecheck`, `npm run test:run`, and `npm run build` (unit tests use deterministic mocks and require no external CLIs). Key invariants enforced by automated tests: keep `src/core/` free of `electron` imports, route renderer IPC exclusively through `IPatchbayTransport`, never hand-edit `src/core/adapters/codex/generated/`, and never write temp files into user project repositories. Please follow [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

感谢你关注并参与 **Patchbay** 的开发！提交 Issue 或 Pull Request 前，请先阅读以下工程约定与核心不变量。

## 1. 开发环境要求

- **操作系统**：Windows 10/11 x64（核心目标平台）
- **Node.js**：`24.x`（与 Electron 45 运行时 ABI 对齐）
- **可选本机 CLI**：`git`、`agy`、`codex`、`svn.exe`（基础单测全程采用确定性 Mock，无需外部 CLI 即可全绿运行）

## 2. 常用开发与验证命令

```powershell
# 安装依赖
npm install

# 本地启动 Electron 开发窗口
npm run dev

# 类型检查（Node/Core + Renderer 双 tsconfig）
npm run typecheck

# 运行全量单元测试（非 watch）
npm run test:run

# 构建主进程 / 预加载 / 渲染层产物
npm run build

# 打包 Windows 解压目录（快速验证原生模块与 ASAR 解包）
npm run pack:dir

# 构建 Windows NSIS 安装包 + Portable 便携版
npm run dist:win

# 升级本机 codex CLI 后重新同步协议类型（严禁手改生成目录）
npm run sync:codex-types
```

## 3. 必须遵守的系统架构红线

以下不变量均由自动化守卫测试（`tests/core-architecture.test.ts`、`tests/security-and-build-smoke.test.ts`）强制校验，PR 合入前必须全部通过：

1. **`src/core/` 零 Electron 依赖**：核心业务模块禁止静态 `import`、`require` 或动态 `import('electron')`；Electron 窗口、IPC 与生命周期逻辑仅允许放在 `src/main/`。
2. **渲染层唯一传输入口**：`src/renderer/` 中禁止直接访问 `window.patchbayApi` 或引入 `electron`，必须统一通过 `IPatchbayTransport`（`src/renderer/transport/ElectronIpcTransport.ts`）通信；新增方法需同步在 `src/shared/transport.ts`、`src/main/ipc/registerIpc.ts` 与 `ElectronIpcTransport.ts` 注册。
3. **禁止污染用户业务仓库**：所有 Diff 基线、Checkpoint、交接文档、软删回收区（`trash/`）与临时文件必须隔离写入应用私有数据目录（`%APPDATA%\patchbay\sessions\<id>\`）。
4. **生成协议文件只读**：`src/core/adapters/codex/generated/` 由 `codex app-server generate-ts` 生成，**严禁手改**；如需更新请执行 `npm run sync:codex-types`。
5. **产品范围红线**：Patchbay 只做跨 Agent 编排、只读浏览、全文内联 Diff、Git/SVN 视图与 Token 观测，**不引入**全能代码编辑器 / LSP / 调试器 / 内置重型自动化浏览器。
6. **只读模式与插件沙箱安全**：`read-only` 模式锁必须在 Adapter 与 Core 层纵深拦截写操作审批；Global Plugin Dock 的 `<webview>` 必须经 `PluginSecurityGuard` 强制 `nodeIntegration: false`、`sandbox: true`、`contextIsolation: true` 且禁止 `preload`。
7. **Windows 编码与路径兼容**：Git 必须带 `-c core.quotepath=false -c i18n.logOutputEncoding=utf-8`；SVN 统一走 `--xml` UTF-8 解析；所有文件读写需兼容中文空格路径、CRLF/LF 与 UTF-8 BOM。

## 4. 分支与提交规范

- 请从主分支拉取特性/修复分支（如 `feat/<topic>`、`fix/<topic>`、`docs/<topic>`）。
- 提交信息采用 **Conventional Commits**（中文或英文简洁单行标题均可，推荐中文）：
  - `feat(diff): 支持逐块接受保留 UTF-8 BOM`
  - `fix(vcs): 修复 SVN XML 实体解码异常`
  - `test(core): 补充跨盘符路径穿越单测`
  - `docs(readme): 更新打包与安装校验说明`

## 5. Pull Request 自检清单

- [ ] 改动严格聚焦目标需求，未格式化无关代码或夹带无关依赖
- [ ] `npm run typecheck` 通过
- [ ] `npm run test:run` 全绿，且为新增行为或缺陷修复补充了确定性测试
- [ ] `npm run build` 通过
- [ ] 如涉及新依赖、SQLite Schema 变更或公开契约（`IAgentAdapter` / `IVcsProvider` / `IPatchbayTransport`）破坏性修改，已在 Issue / PR 中说明设计理由
