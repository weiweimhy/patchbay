# 04 - P1 核心工作台、内联 Diff 与双 VCS 施工图

> 目标周期：第 2–4 周 | 当前状态：**代码与自动化验证完成（27/30），待 3 项人工/实机验收（`P1.1.5` / `P1.4.6` / `P1.5.6`）**
> 前置契约：[../architecture.md](../architecture.md) · 前置阶段：[03-P0底座施工图.md](03-P0底座施工图.md) · 返回索引：[../Roadmap.md](../Roadmap.md)

---

## 一、P1 交付目标

在 P0 底座与双引擎闭环基础上，落地全部高频核心痛点（痛点 #1–#6、#8、#10–#13、#15），达到**日常主力替代官方客户端**标准。推荐执行依赖：`P1.1` 与 `P1.3` 可并行，`P1.4` 依赖 `P1.3` 多 Tab 壳，`P1.5` 复用 `P1.4` 内联 Diff 能力。

---

## 二、P1 模块目录（已落地）

```text
src/
├── core/
│   ├── files/FileTreeService.ts          # 懒加载文件树、只读文件预览、@文件检索、中文链接解析、图片暂存
│   ├── diff/
│   │   ├── hunkPatch.ts                  # LCS 行级 Hunk 计算、正向/反向 Patch 与 CRLF/LF 保真
│   │   ├── BaselineManager.ts            # sessions/<id>/baselines/ 与 trash/ 隔离管理 + 外部冲突检测
│   │   └── DiffService.ts                # Session Baseline / VCS 双基线对比、逐块/全量 Accept/Revert + Undo 栈
│   ├── vcs/
│   │   ├── types.ts                      # IVcsProvider 契约
│   │   ├── GitProvider.ts                # Git CLI UTF-8 安全封装
│   │   ├── SvnProvider.ts                # SVN --xml UTF-8 解析封装
│   │   └── VcsService.ts                 # 自动识别仓库类型、安全 Discard 备份与恢复
│   ├── terminal/TerminalManager.ts       # 项目级持久化多标签 PTY 终端管理器
│   ├── compact/AutoCompactService.ts     # 双阈值判定、Checkpoint Markdown 生成与底层压缩联动
│   ├── ttl/TtlCleanupService.ts          # 分级 TTL 清理、2GB LRU 兜底与缓存统计
│   ├── export/MarkdownExportService.ts   # 干净 GFM Markdown 导出
│   └── services/
│       ├── SessionMessageStore.ts        # sessions/<id>/messages.json 持久化与加载
│       └── PatchbayCore.ts               # 纯 Node.js 业务组合根（零 Electron 依赖）
└── renderer/
    ├── stores/
    │   ├── workspaceStore.ts             # 项目/分组/会话/看板/多选批量状态
    │   ├── chatStore.ts                  # 对话消息流、流式 Delta、审批、Context/Usage 状态
    │   └── workbenchStore.ts             # 绑定 selectedProjectId（与会话解耦）：文件树/Diff Tabs/VCS/终端
    └── components/
        ├── LeftSidebar.tsx               # 跨项目看板 + 单层分组固定项目树 + 搜索/标签/批量工具条
        ├── ChatPane.tsx                  # 流式对话画布 + 模式锁 + @文件 + 粘贴图片 + 链接拦截 + 导出
        ├── RightWorkbench.tsx            # 独立右栏容器（文件树 / 只读预览 / CM6 内联 Diff / VCS / 终端）
        ├── CodeMirrorDiffView.tsx        # CodeMirror 6 unifiedMergeView 全文内联 Diff + 逐块控制条
        ├── VcsPanel.tsx                  # Git/SVN 改动、提交、安全 Discard 强确认、Log/History/Blame
        ├── TerminalPanel.tsx             # xterm.js 多标签持久化终端
        └── SettingsModal.tsx             # CLI 探针、SVN 路径、双阈值压缩配置、缓存分布与一键清理
```

---

## 三、按功能模块拆分的实施任务

### P1.1 多项目总控左栏、单层分组与会话治理 *(痛点 #2、#3、#12)*

- [x] `P1.1.1` **[分组与治理服务]** 实现单层项目分组与单层对话分组 CRUD、自定义 `sort_order` 持久化、跨组移动、Tag 读写与多选批量归档/Pin/打标/移动/删除
- [x] `P1.1.2` **[工作区状态层]** 实现 `workspaceStore` 管理分组折叠态、固定排序、跨项目扁平看板（活跃/Pinned/未读/报错状态灯）与多选过滤态
- [x] `P1.1.3` **[左栏 UI]** 实现 `LeftSidebar`：顶部扁平跨项目看板（强制带 `[项目徽标]` + 引擎图标 + 状态灯 + 点击直达）、固定排序可拖拽单层分组树、关键词搜索、Tag 筛选与批量工具条
- [x] `P1.1.4` **[后端单测]** 验证单层分组 `ON DELETE SET NULL` 回退未分组、排序持久化与批量治理单测
- [ ] `P1.1.5` **[人工 GUI 验收]** 实操验证多项目拖拽固定排序不跳动、跨组拖拽及并发状态灯/徽标辨识度
- **定向验证**：单层分组不变量成立，左栏不随活跃度跳动，跨项目待办一目了然。

### P1.2 增强对话中栏、模式锁与中文路径拦截 *(痛点 #4、#11、#15)*

- [x] `P1.2.1` **[链接解析与附件]** 实现中文/空格/Windows 反斜杠/`#L10-L20` 链接解码与路径安全校验、`@文件` 路径补全检索、粘贴图片暂存 `sessions/<id>/tmp/`
- [x] `P1.2.2` **[Markdown 导出]** 实现 `MarkdownExportService` 一键导出干净 GFM Markdown（可选思考/工具折叠块与 Token 汇总头）
- [x] `P1.2.3` **[中栏 UI]** 完善 `ChatPane`：底栏常驻三档模式锁（`🔒只读` / `✋审批` / `⚡自动`）并实时同步引擎权限、安全 Markdown 链接站内右栏打开、`@文件` 浮层与导出入口
- [x] `P1.2.4` **[解析与导出单测]** 覆盖中文/空格/反斜杠/行号链接解析、路径越界拦截与 GFM 导出单测（`tests/vcs-and-links.test.ts`、`tests/compact-ttl-export.test.ts`）
- **定向验证**：中文路径链接 100% 站内右栏精准打开，禁止误跳外部浏览器；只读模式锁可随时切换生效。

### P1.3 右栏独立工作台基础（文件树 + 只读预览 + 持久化终端） *(痛点 #6)*

- [x] `P1.3.1` **[文件浏览服务]** 实现 `FileTreeService` 懒加载目录枚举、忽略规则与只读文件内容读取（支持行号定位与大文件保护）
- [x] `P1.3.2` **[终端管理服务]** 实现 `TerminalManager`（`@lydell/node-pty`）按 `projectId` 维护持久化多标签 PTY、Resize 与应用退出全量进程回收
- [x] `P1.3.3` **[状态解耦与右栏壳]** 实现 `workbenchStore` 彻底绑定 `selectedProjectId`（`activeSessionId === null` 亦可独立工作）与 `RightWorkbench` 多 Tab 容器
- [x] `P1.3.4` **[预览与终端 UI]** 实现文件树浏览、只读代码行号高亮预览与 `TerminalPanel`（`@xterm/xterm`）多标签终端视图
- [x] `P1.3.5` **[终端与解耦验证]** 实测拉起本机 PowerShell PTY 输出/Resize/退出回收（`tests/terminal-manager.test.ts`），核验无会话态右栏独立可用
- **定向验证**：切换或关闭会话时右栏与终端不中断，退出无 PTY 残留。

### P1.4 全文内联 Diff 与 Baseline 快照引擎 *(痛点 #5、#10)*

- [x] `P1.4.1` **[快照与软删隔离]** 实现 `BaselineManager`：Turn 前/首次变动快照原文件至 `sessions/<id>/baselines/`，新建文件回撤先软删至 `sessions/<id>/trash/`，支持外部改写冲突检测
- [x] `P1.4.2` **[行级 Patch 引擎]** 实现 `hunkPatch` LCS 行级 Hunk 切分、单块正向 Accept / 反向 Revert Patch 与原编码/CRLF/LF 行尾保真
- [x] `P1.4.3` **[Diff 编排与 Undo]** 实现 `DiffService` 双基线切换（Session Baseline vs VCS `HEAD`/`BASE`）、整文件全部接受/全部回撤与操作 Undo 栈
- [x] `P1.4.4` **[CM6 内联 Diff UI]** 实现 `CodeMirrorDiffView`（`@codemirror/merge` `unifiedMergeView`）单列全文内联 Diff、每文件独立 Tab、逐 Hunk 控制条与全部回撤二次确认弹窗
- [x] `P1.4.5` **[Diff 自动化单测]** 覆盖修改/新增/中文路径/CRLF 文件、逐块与全量操作、软删 Undo、外部冲突与零业务仓污染单测（`tests/diff-and-baseline.test.ts`）
- [ ] `P1.4.6` **[人工 GUI 验收]** 实操核验多文件 Diff Tab 切换、逐块接受/回撤与 Undo 手感及强确认弹窗
- **定向验证**：单列全文内联 Diff 与双基线切换稳定可用，用户工作区零临时文件。

### P1.5 Git & SVN 统一 VCS 视图与历史追溯 *(痛点 #8、#10)*

- [x] `P1.5.1` **[统一抽象与安全策略]** 定义 `IVcsProvider` 契约，实现 `VcsService` 自动探测仓库类型与安全 Discard（先备份至 `trash/` 返回恢复路径）
- [x] `P1.5.2` **[Git 引擎]** 实现 `GitProvider`（强制 `-c core.quotepath=false -c i18n.logOutputEncoding=utf-8`）支持 Status、Base 内容、Commit Log、Commit Diff、Blame、选文件 Commit 与 Revert
- [x] `P1.5.3` **[SVN 引擎]** 实现 `SvnProvider`（状态/日志/Blame/Info 全走 `--xml` UTF-8 解析），支持设置页手动指定 `svn.exe` 路径
- [x] `P1.5.4` **[VCS 视图 UI]** 实现 `VcsPanel`：改动文件列表（点击直开内联 Diff）、选文件提交、**安全 Discard 强制二次确认 + Undo**、Commit Log/单次 Commit Diff 与单文件 History/Blame 视图
- [x] `P1.5.5` **[VCS 自动化单测]** 临时 Git 仓中文文件名全流程实测全绿；SVN `--xml` 中文与 XML 实体解析 Fixture 单测全绿（`tests/vcs-and-links.test.ts`）
- [ ] `P1.5.6` **[SVN 实机验收]** 本机配置真实 `svn.exe` 后针对真实 SVN 工作副本验证 Status / Log / Blame / 安全 Discard
- **定向验证**：Git/SVN 中文路径零乱码，高危 Discard 100% 经二次确认且可 Undo。

### P1.6 双阈值自动压缩、分级 TTL 清理与设置中心 *(痛点 #1、#13)*

- [x] `P1.6.1` **[自动压缩服务]** 实现 `AutoCompactService`：Turn 结束安全边界判定双阈值（默认 `512k` 或 `70%`，支持引擎/模型覆盖）→ 产出 `checkpoints/ckpt-NNN.md` → 插入折叠卡片 → 联动底层压缩
- [x] `P1.6.2` **[分级 TTL 与 LRU]** 实现 `TtlCleanupService`：启动空闲期异步清理（7/14/60 天分级 + `2GB` LRU 兜底），豁免 `Pinned`/`neverExpire`，严保 `usage_records` 永久不删，并提供缓存分布统计
- [x] `P1.6.3` **[设置中心 UI]** 实现 `SettingsModal`：CLI 探针诊断、`svn.exe` 路径配置、双阈值压缩表单、缓存分布看板与一键清理按钮
- [x] `P1.6.4` **[压缩与 TTL 单测]** 验证双阈值触发与覆盖项、Checkpoint 递增落盘、分级 TTL 豁免与 `usage_records` 零误删（`tests/compact-ttl-export.test.ts`）
- **定向验证**：超阈值自动沉淀可追溯 Checkpoint，缓存清理绝不影响历史 Token 账单。

---

## 四、P1 关键不变量与退出门禁

1. **业务仓零污染**：所有 Baseline、Trash、Checkpoint、Tmp 文件均写入 `%APPDATA%\patchbay\sessions\<id>\`；单测验证操作后用户项目目录 `git status` 无 Patchbay 临时文件。
2. **右栏彻底解耦**：`workbenchStore` 仅依赖 `selectedProjectId`，在 `activeSessionId === null` 时可完整打开文件树、预览代码、查看 VCS 状态/日志与运行终端。
3. **编码与行尾保真**：Git 强制 `-c core.quotepath=false -c i18n.logOutputEncoding=utf-8`，SVN 全走 `--xml` UTF-8；Diff Patch 写回磁盘严格保持原文件 CRLF/LF。
4. **安全 Discard / Revert All**：前端强制二次确认弹窗，后端先复制原文件至 `trash/` 返回 `trashPath` 支撑 Undo。
5. **账本永不误删**：TTL 清理单测验证 `pinned`/`neverExpire` 豁免与 `usage_records` 零删改。
