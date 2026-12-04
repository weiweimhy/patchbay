# Patchbay

**Patchbay** 是一个面向多项目重度开发者的开源**跨 Agent 编排与审阅工作台**（桌面端）。

它不试图重造全功能 IDE，而是把本机已有的 CLI Coding Agent（如 Google Antigravity `agy`、OpenAI `codex` 及后续兼容 ACP / JSON-RPC 的 CLI）插在同一块“跳线盘”上，补齐官方客户端在**多项目并发总控、全文内联逐块 Diff、Git/SVN 双版本控制与历史追溯、Token/Context 精准观测**上的短板。

> 当前状态：**架构与协议 PoC 已定稿，待启动 P0 底座搭建**（详见 [docs/Roadmap.md](docs/Roadmap.md)）。

## 核心特性（规划）

- **跨 Agent 统一驱动与编排**：通过原生结构化协议同时驱动 `agy acp` 与 `codex app-server` / `codex exec --json`，支持固定引擎会话与声明式跨 Agent 协作流水线（如 `agy` 实现 → `codex` 只读独立复核）。
- **Antigravity IDE 风格全文内联 Diff**：基于 CodeMirror 6 `unifiedMergeView`，每个改动文件独立 Tab、全文展示、改动内联在原行下方，底层通过 Baseline 快照支持**整文件或逐块（Hunk）接受 / 回撤**与 Undo 撤销栈。
- **Git & SVN 双版本控制与历史追溯**：统一抽象支持 Git 与 SVN，内置改动列表、安全 Discard 二次确认（附软删缓冲）、Commit Log 图谱、单文件 History 与 Blame。
- **多项目并行信息架构**：左侧支持**单层项目分组 + 单层对话分组**且默认固定自定义排序不乱跳；顶部跨项目活跃/Pinned 看板强制携带 **`[项目徽标]` + 引擎图标 + 状态灯**；右侧工作台与会话彻底解耦（无会话也可独立看文件树、VCS、终端）；最右侧提供**全局固定自定义插件栏**。
- **Token / Context 观测与可配置自动压缩**：按 CLI 原生上报口径永久落库 SQLite 账本（单轮/会话/项目/按日/缓存命中率）；支持**绝对 Token 上限（默认 `512k`）+ 窗口比例（默认 `70%`）**双阈值自动压缩为 Markdown Checkpoint，并按分级 TTL 清理临时缓存。
- **Windows 与中文路径一等公民**：自控 Markdown 链接解码与站内定位；Git 强制关闭路径八进制转义；SVN 统一采用 `--xml` UTF-8 解析。

## 技术栈

- **桌面端与全栈语言**：Electron + TypeScript + React 19 + Vite + Zustand
- **全文内联 Diff**：CodeMirror 6 (`@codemirror/merge` `unifiedMergeView`)
- **本地存储与终端**：`better-sqlite3`（`%APPDATA%\patchbay\patchbay.db`）+ `node-pty`
- **Agent 协议底座**：`agy acp`（ACP JSON-RPC over stdio）+ `codex app-server`（JSON-RPC 2.0 + `generate-ts` 强类型绑定）

## 文档导航

| 文档 | 说明 |
|---|---|
| [AGENTS.md](AGENTS.md) | 面向 AI 协作的项目基座、系统不变量、实测避坑指南与路由表 |
| [docs/Roadmap.md](docs/Roadmap.md) | P0–P3 首版闭环与 P4 远程扩展路线图、痛点覆盖映射与下一步指针 |
| [docs/architecture.md](docs/architecture.md) | 全局架构契约（界面布局、Adapter、Diff 状态机、VCS、缓存/TTL、SQLite Schema） |
| [docs/specs/01-背景与需求边界.md](docs/specs/01-背景与需求边界.md) | 立项痛点全景、必要性评估与范围红线 |
| [docs/specs/02-CLI协议PoC实测基线.md](docs/specs/02-CLI协议PoC实测基线.md) | `agy 1.5.21` 与 `codex-cli 0.172.0` 本机协议实测结果与 Windows 坑点 |
| [docs/specs/03-P0底座施工图.md](docs/specs/03-P0底座施工图.md) | P0 阶段（底座与双引擎协议闭环）可执行施工与验收清单 |
| [docs/handoff/2026-12-04-立项定稿交接.md](docs/handoff/2026-12-04-立项定稿交接.md) | 立项定稿交接记录与新会话开场指引 |

## 许可证

待开源发布前确定（规划 MIT / Apache-2.0）。
