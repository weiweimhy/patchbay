## Summary / 变更摘要

<!-- Briefly explain the problem, implementation approach, and related Issue (e.g. Fixes #123) -->
<!-- 简要说明本次 PR 解决的问题、核心实现思路及关联 Issue（如 Fixes #123） -->

## Change Type / 改动类型

- [ ] Bug fix / Bug 修复（`fix`）
- [ ] New feature / 新功能（`feat`）
- [ ] Refactor / performance / 重构与性能优化（`refactor` / `perf`）
- [ ] Docs / engineering / CI / 文档与工程配置（`docs` / `chore` / `ci`）

## Architecture & Quality Checklist / 架构红线与质量自检（参见 `CONTRIBUTING.md`）

- [ ] `src/core/` keeps zero `electron` imports; renderer communicates exclusively via `IPatchbayTransport` / `src/core/` 保持零 `electron` 依赖，渲染层统一经 `IPatchbayTransport` 通信
- [ ] No manual edits under `src/core/adapters/codex/generated/`; no temporary files written to user project repos / 未手改 `src/core/adapters/codex/generated/`，未向用户业务仓库写入临时文件
- [ ] Changes stay focused without unrelated formatting or unexplained new dependencies / 改动聚焦目标需求，未夹带无关格式化或未说明的新增依赖
- [ ] Any public contract (`IAgentAdapter` / `IVcsProvider` / `IPatchbayTransport`) or SQLite Schema change is explained above / 如涉及公开契约或 SQLite Schema 变更，已在上方说明原因与迁移影响

## Local Verification / 本地验证结果

- [ ] `npm run lint` passed / 通过
- [ ] `npm run typecheck` passed / 通过
- [ ] `npm run test:run` passed with deterministic tests for new behavior/fixes / 全绿，且补充了确定性测试
- [ ] `npm run build` passed / 通过
