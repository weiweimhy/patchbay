# Patchbay 发布前全量代码审查台账（Release Review Ledger）

> 关联施工图：[11-发布前全量代码审查与收敛施工图.md](../specs/11-发布前全量代码审查与收敛施工图.md) · 返回索引：[../Roadmap.md](../Roadmap.md)
> 发布阻断红线：`Open P0 == 0`、`Open P1-Core == 0`、`fixed-pending-verify == 0`、`wontfix-waived (P1-NonCore) <= 3` 且 5 大发布门禁全绿。

## 一、实时收敛看板

| 指标 | 数量 | 发布要求 |
|---|---:|---|
| `Open P0` | 0 | 必须 `= 0` |
| `Open P1-Core` | 0 | 必须 `= 0` |
| `fixed-pending-verify`（待独立复审） | 0 | 必须 `= 0` |
| `Open P1-NonCore` | 0 | 优先清零 |
| `wontfix-waived (P1-NonCore)` | 0 | 上限 `≤ 3`（须附依据） |
| `deferred-p2` | 0 | 不阻断发布 |
| `verified-closed`（已独立复审关闭） | 0 | — |

## 二、全仓源码审查覆盖进度（Round 1）

| 切片 | 负责范围 | 审查状态 | 新增发现数 | 交接文档 |
|---|---|---|---:|---|
| `R1.1` | `src/shared/`、`src/main/`、`src/preload/`、构建打包、CI 与 `scripts/` | Pending | 0 | — |
| `R1.2` | `src/core/{adapters,services,db,config,backup,import,paths.ts}`（不含 `codex/generated/`） | Pending | 0 | — |
| `R1.3` | `src/core/{diff,vcs,gateway,approval,handoff,plugins,ide,analytics,files,utils,terminal,ttl,export,compact}` | Pending | 0 | — |
| `R1.4` | `src/renderer/{App,main,index.html,transport,stores,hooks}`、壳层/左栏/全局原语与对应 `utils/` | Pending | 0 | — |
| `R1.5` | `src/renderer/components/` 对话中栏/输入/编排/切引擎/大纲与对应 `utils/` | Pending | 0 | — |
| `R1.6` | `src/renderer/components/` 右栏工作台/CM6 Diff/VCS/终端与对应 `utils/` | Pending | 0 | — |
| `R1.7` | `src/renderer/components/` 设置/插件/报表/导入/远端、`mobile/`、`styles.css` 与 `tests/` 覆盖抽审 | Pending | 0 | — |

## 三、缺陷总表（全局递增编号 `RV-001` 起）

> 状态枚举：`open` | `fixed-pending-verify` | `verified-closed` | `wontfix-waived`（仅限 `P1-NonCore`） | `deferred-p2`

| ID | 严重度 | 维度 | 归属切片 | 文件与行号 | 问题摘要 | 状态 | 发现轮次 | 修复轮次 | 复审轮次 | 回归测试 |
|---|---|---|---|---|---|---|---|---|---|---|
| *(待 R1.1–R1.7 写入)* | — | — | — | — | — | — | — | — | — | — |

## 四、缺陷详情与复审证据记录

> 每条发现按 `### RV-xxx：[严重度][维度] 简短标题` 追加，包含：位置、触发条件、实际后果与源码证据、修复方向、修复记录、独立复审结论。
