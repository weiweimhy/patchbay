# 04 - P1 核心工作台、内联 Diff 与双 VCS 施工图

> 目标周期：第 2–4 周 | 前置契约：[../architecture.md](../architecture.md) · 前置阶段：[03-P0底座施工图.md](03-P0底座施工图.md)
> 返回索引：[../Roadmap.md](../Roadmap.md)

---

## 一、P1 交付目标

在 P0 底座与双引擎闭环基础上，落地全部核心高频痛点（痛点 #1–#6、#8、#10–#13、#15），达到**日常主力替代官方客户端**标准：

1. **P1.1 多项目总控左栏**：单层项目分组 + 单层对话分组（拖拽固定排序、跨组拖拽、删分组 `ON DELETE SET NULL` 回退未分组）、顶部扁平跨项目活跃/Pinned 看板（强制 `[项目徽标]` + 引擎图标 + 状态灯 + 点击直达）、Tag 标签体系、关键词搜索与多选批量整理。
2. **P1.2 增强对话中栏**：底栏常驻三档模式锁（`🔒只读` / `✋审批` / `⚡自动`）、Markdown 链接 UTF-8 解码与 Windows 路径拦截（含 `#L10-L20` 行号右栏站内打开）、`@文件` 补全、粘贴图片暂存 `sessions/<id>/tmp/`、干净 GFM Markdown 一键导出。
3. **P1.3 右栏独立工作台基础**：状态彻底绑定「当前选中项目」（无会话也可独立操作），含懒加载文件树、只读代码查看器（支持行号高亮）与项目级持久化多标签终端（`@lydell/node-pty` + `@xterm/xterm`）。
4. **P1.4 全文内联 Diff 与 Baseline 快照引擎**：Baseline 快照落盘至 `%APPDATA%\patchbay\sessions\<id>\baselines\`（零业务仓污染）、CodeMirror 6 `@codemirror/merge`（`unifiedMergeView`）单列全文内联 Diff、每文件独立 Tab、逐 Hunk 接受/回撤、整文件全部接受/回撤、操作 Undo 栈、外部修改冲突检测、Session Baseline vs VCS `HEAD`/`BASE` 双基线切换、新建文件软删至 `trash/` 且保留原编码与 CRLF/LF 行尾。
5. **P1.5 Git & SVN 统一 VCS 视图**：`IVcsProvider` 抽象、`GitProvider`（`-c core.quotepath=false -c i18n.logOutputEncoding=utf-8`）、`SvnProvider`（`--xml` UTF-8 解析 + 可配置 `svn.exe`）、改动列表/提交/安全 Discard（二次确认 + `trash/` 备份 + Undo）、Commit Log / 单次 Commit Diff / 单文件 History & Blame。
6. **P1.6 双阈值自动压缩、分级 TTL 清理与设置中心**：Turn 结束安全边界触发双阈值压缩（默认 `512k` / `70%`，支持按引擎/模型覆盖）→ `checkpoints/ckpt-NNN.md` + 折叠卡片 + 底层压缩；7/14/60 天分级 TTL + `2GB` LRU 兜底（`Pinned`/`neverExpire` 豁免、`usage_records` 永久保留）；设置中心 UI。

---

## 二、P1 模块目录增补

```text
src/
├── core/
│   ├── files/
│   │   └── FileTreeService.ts        # 懒加载文件树、只读文件预览、@文件检索、中文链接解析、图片暂存
│   ├── diff/
│   │   ├── hunkPatch.ts              # LCS 行级 Hunk 计算、正向/反向 Patch 与 CRLF/LF 保真
│   │   ├── BaselineManager.ts        # sessions/<id>/baselines/ 与 trash/ 隔离管理 + 外部冲突检测
│   │   └── DiffService.ts            # Session Baseline / VCS 双基线对比、逐块/全量 Accept/Revert + Undo 栈
│   ├── vcs/
│   │   ├── types.ts                  # IVcsProvider 契约
│   │   ├── GitProvider.ts            # Git CLI UTF-8 安全封装
│   │   ├── SvnProvider.ts            # SVN --xml UTF-8 解析封装
│   │   └── VcsService.ts             # 自动识别仓库类型、安全 Discard 备份与恢复
│   ├── terminal/
│   │   └── TerminalManager.ts        # 项目级持久化多标签 PTY 终端管理器
│   ├── compact/
│   │   └── AutoCompactService.ts     # 双阈值判定、Checkpoint Markdown 生成与底层压缩联动
│   ├── ttl/
│   │   └── TtlCleanupService.ts      # 分级 TTL 清理、2GB LRU 兜底与缓存统计
│   ├── export/
│   │   └── MarkdownExportService.ts  # 干净 GFM Markdown 导出
│   └── services/
│       ├── SessionMessageStore.ts    # sessions/<id>/messages.json 持久化与加载
│       └── PatchbayCore.ts           # 纯 Node.js 业务组合根（零 Electron 依赖）
└── renderer/
    ├── stores/
    │   ├── workspaceStore.ts         # 项目/分组/会话/看板/多选批量状态
    │   ├── chatStore.ts              # 对话消息流、流式 Delta、审批、Context/Usage 状态
    │   └── workbenchStore.ts         # 绑定 selectedProjectId（与会话解耦）：文件树/Diff Tabs/VCS/终端
    └── components/
        ├── LeftSidebar.tsx           # 跨项目看板 + 单层分组固定项目树 + 搜索/标签/批量工具条
        ├── ChatPane.tsx              # 流式对话画布 + 模式锁 + @文件 + 粘贴图片 + 链接拦截 + 导出
        ├── RightWorkbench.tsx        # 独立右栏容器（文件树 / 只读预览 / CM6 内联 Diff / VCS / 终端）
        ├── CodeMirrorDiffView.tsx    # CodeMirror 6 unifiedMergeView 全文内联 Diff + 逐块控制条
        ├── VcsPanel.tsx              # Git/SVN 改动、提交、安全 Discard 强确认、Log/History/Blame
        ├── TerminalPanel.tsx         # xterm.js 多标签持久化终端
        └── SettingsModal.tsx         # CLI 探针、SVN 路径、双阈值压缩配置、缓存分布与一键清理
```

---

## 三、P1 关键不变量与验证清单

1. **业务仓零污染**：所有 Baseline、Trash、Checkpoint、Tmp 文件均写入 `%APPDATA%\patchbay\sessions\<id>\`；单测验证操作后用户项目目录 `git status` 无 Patchbay 临时文件。
2. **右栏彻底解耦**：`workbenchStore` 仅依赖 `selectedProjectId`，在 `activeSessionId === null` 时可完整打开文件树、预览代码、查看 VCS 状态/日志与运行终端。
3. **编码与行尾保真**：Git 强制 `-c core.quotepath=false -c i18n.logOutputEncoding=utf-8`，SVN 全走 `--xml` UTF-8；Diff Patch 写回磁盘严格保持原文件 CRLF/LF。
4. **安全 Discard / Revert All**：前端强制二次确认弹窗，后端先复制原文件至 `trash/` 返回 `trashPath` 支撑 Undo。
5. **账本永不误删**：TTL 清理单测验证 `pinned`/`neverExpire` 豁免与 `usage_records` 零删改。
