## 变更摘要

<!-- 简要说明本次 PR 解决的问题、核心实现思路及关联 Issue（如 Fixes #123） -->

## 改动类型

- [ ] Bug 修复（`fix`）
- [ ] 新功能（`feat`）
- [ ] 重构 / 性能优化（`refactor` / `perf`）
- [ ] 文档 / 工程配置（`docs` / `chore` / `ci`）

## 架构红线与质量自检（参见 `CONTRIBUTING.md`）

- [ ] `src/core/` 保持零 `electron` 依赖，渲染层统一经 `IPatchbayTransport` 通信
- [ ] 未手改 `src/core/adapters/codex/generated/`，未向用户业务仓库写入临时文件
- [ ] 改动聚焦目标需求，未夹带无关格式化或未说明的新增依赖
- [ ] 如涉及公开契约（`IAgentAdapter` / `IVcsProvider` / `IPatchbayTransport`）或 SQLite Schema 变更，已在上方说明原因与迁移影响

## 本地验证结果

- [ ] `npm run typecheck` 通过
- [ ] `npm run test:run` 全绿，且为新增行为或缺陷修复补充了确定性测试
- [ ] `npm run build` 通过
