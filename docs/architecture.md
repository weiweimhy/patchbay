# Patchbay 全局架构契约

> 更新日期：2026-12-04 | 状态：已定稿
> 本文档定义跨阶段稳定的全局边界、模块契约、数据结构与运行不变量；单阶段实施细则见 `docs/specs/`。

---

## 一、产品边界与技术栈定稿

### 1.1 范围边界（Non-Goals）

| 排除项 | 理由 | 替代方案 |
|---|---|---|
| 全功能代码编辑器 / LSP / 调试器 | 投入产出比极差，用户不在工作台手写代码 | 只做只读浏览与全文内联 Diff；深度改代码一键唤起外部 IDE 定位 `file:line` |
| Cursor Tab 预测补全 | 依赖专有 FIM 模型与编辑器内核 | 留给 IDE 本体 |
| 内置自动化浏览器 / Live Voice / 云端托管 Agent | 官方私有云生态，维护成本高 | 需要时回官方 App 或挂标准 MCP（注：本机自托管的跨设备远程隧道访问规划在 P4 远期扩展，不属云端托管） |
| 跨 Agent 会话中途无损共享 KV Cache | 不同 CLI 协议与内部状态不互通 | 默认锁定单会话引擎；手动切换弹窗提醒，常规跨引擎协作走编排器交接文档 |

### 1.2 技术栈

- **桌面壳与主进程**：Electron + TypeScript + Node.js（全栈纯 TS，零成本直连 `codex generate-ts` 生成类型，跨平台 Chromium 渲染一致，原生支持插件 `<webview>` / `WebContentsView`）
- **渲染层 UI**：React 19 + Vite + Zustand
- **全文内联 Diff**：CodeMirror 6 + `@codemirror/merge`（`unifiedMergeView`，原生单列全文内联 Diff 与每 Hunk `acceptChunk` / `rejectChunk` 能力，只读防误触，多 Tab 轻量）
- **本地存储与终端**：`better-sqlite3` + `node-pty`
- **内存治理基线**：不嵌重型自动化浏览器；长列表虚拟滚动；Diff 按 Tab 懒加载；子进程输出流定时裁剪，目标常态内存 250–350MB

---

## 二、四区界面架构

```text
+--------------------+------------------------------------------+------------------------------------+----+
| [跨项目活跃/Pin看板] | [引擎:AGY|模型|思考档] [Context 15.8k/1M] | [Diff:a.ts][Diff:b.cs][VCS][终端]  | 固 |
| ● [游戏客户端] 修UI  | [Token: ↑15k ↓38 | 缓存62%] [导出MD]     | ---------------------------------- | 定 |
| ⏳ [后端API] 审PR   | ---------------------------------------- | a.ts  [✓全部接受] [↩全部回撤] [Undo]| 插 |
| ✓ [工具集] 写脚本   |                                          |  41   const x = 1;                 | 件 |
| ------------------ |           对话与编排主画布                |  42 - const y = oldCall();         | 栏 |
| [项目树-单层分组+固定序]|   (中文路径Markdown链接拦截 → 右侧打开)   |  42 + const y = newCall(); [✓][↩]  |    |
| ▾ [工作业务]         |                                          |  43   return x + y;                | [P1]|
|   ▸ 游戏客户端 [SVN] |                                          |                                    | [P2]|
|     ▾ v1.2 重构      |                                          |                                    | [P3]|
|       - 会话A (Pin)  |                                          |                                    |    |
|   ▸ 后端API [Git]    | ---------------------------------------- |                                    |    |
| ▸ 工具集 [Git]       | [🔒只读 | ✋审批 | ⚡自动] [编排模板 ▾]     |  (无会话时亦可独立浏览文件/VCS/终端) |    |
| [+新建项目][分组][整理]| [ 输入指令 / @文件 / 粘贴图片 ...  发送 ] |                                    |    |
+--------------------+------------------------------------------+------------------------------------+----+
```

**关键布局不变量**：
1. **左栏**：支持**单层项目分组**与**单层对话分组**（均禁止多层套娃嵌套，可折叠、自定义拖拽排序；未分组项默认平铺，删除分组仅解除归属 `ON DELETE SET NULL` 不删数据）；项目树默认 `Custom Order` 固定排序不跳动；顶部跨项目看板保持扁平且每条强制带 `[项目徽标]` + 引擎图标 + 状态灯（运行中 / 等审批 / 已完成未读 / 报错）。
2. **中栏**：顶栏常驻实时 Context 进度条与本会话 Token 汇总；底栏常驻三档权限/只读模式锁；Markdown 链接拦截器统一做 UTF-8 解码与站内右侧打开。
3. **右栏**：绑定到「当前选中项目」而非「会话」，无任何会话时亦可独立使用文件树、VCS/Log 与终端。
4. **最右栏（Global Plugin Dock）**：跨项目、跨会话永久常驻，用于固定用户自定义插件面板。

---

## 三、系统分层架构

```mermaid
flowchart LR
    subgraph Clients["客户端界面层 (经 IPatchbayTransport 统一通信)"]
        subgraph Renderer["桌面渲染层 (React 19 + CodeMirror 6)"]
            Left["左栏: 单层分组项目树 + 跨项目看板"]
            Center["中栏: 对话/编排画布 + 模式锁 + Context/Token条"]
            Right["右栏: 独立工作台 (内联Diff Tabs / VCS+Log / 文件树 / 终端)"]
            Dock["最右栏: 全局固定插件 Dock"]
        end
        Remote["[P4 远期] 手机 PWA / 副机 Remote Host"]
    end

    subgraph Transport["薄传输桥接层 (Transport Bridges)"]
        IPC["P0-P3: Electron Main IPC (src/main/ipc/)"]
        WS["P4 远期: Local HTTP/WS 网关 (127.0.0.1 + 隧道/配对鉴权)"]
    end

    subgraph Core["无界面本地核心层 (src/core/, 纯 Node.js TS, 严禁依赖 electron)"]
        DB["SQLite (patchbay.db) & settings.json"]
        DiffEngine["Baseline 快照与 Hunk Patch 引擎"]
        Orch["跨 Agent 编排器 + 双阈值自动压缩 + TTL GC"]
        VCS["统一 VCS 服务 (Git CLI / SVN --xml CLI)"]
        PTY["持久化终端管理器 (node-pty)"]
    end

    subgraph Adapters["Agent 协议适配层 (src/core/adapters/, IAgentAdapter)"]
        Agy["AgyAcpAdapter (agy acp --sandbox --process-per-session)"]
        Codex["CodexAppServerAdapter (codex app-server + generate-ts)"]
        CodexExec["CodexExecAdapter (codex exec --json 单步任务)"]
    end

    Renderer <-->|"ElectronIpcTransport"| IPC
    Remote -.->|"WebSocketTransport"| WS
    IPC --> Core
    WS -.-> Core
    Orch --> Adapters
    DiffEngine --> FS["用户项目工作区"]
    VCS --> FS
    Adapters --> FS
```

---

## 四、核心契约定义

### 4.1 统一 Agent 适配层（`IAgentAdapter`）

业务层与 UI 仅消费以下统一结构，禁止透传 `agy` 或 `codex` 原始协议体：

```ts
export type EngineId = 'agy' | 'codex';
export type UnifiedMode = 'read-only' | 'approve-edits' | 'auto';
// agy 映射:   plan / default / auto
// codex 映射: sandbox=read-only / sandbox=workspace-write+on-request / workspace-write+never

export interface UnifiedUsage {
  engine: EngineId;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  reasoningTokens: number;   // agy: thoughtTokens | codex: reasoningOutputTokens
  totalTokens: number;
  contextUsed?: number;      // agy: usage_update.used | codex: last.totalTokens
  contextWindow?: number;    // agy: usage_update.size | codex: modelContextWindow
}

export type UnifiedEvent =
  | { type: 'session.meta'; title?: string; models?: ModelOption[]; rateLimit?: RateLimitInfo }
  | { type: 'turn.started'; turnId: string }
  | { type: 'text.delta'; text: string }
  | { type: 'thinking.delta'; text: string }
  | { type: 'tool.call'; callId: string; name: string; argsPreview: string; status: 'running' | 'done' | 'error' }
  | { type: 'approval.request'; requestId: string; kind: 'file' | 'command' | 'other'; summary: string; rawPayload: unknown }
  | { type: 'usage.updated'; usage: UnifiedUsage }
  | { type: 'warning'; message: string }
  | { type: 'turn.completed'; turnId: string; usage?: UnifiedUsage; stopReason: string }
  | { type: 'error'; message: string; fatal: boolean };

// 所有跨进程/跨端事件流统一包裹信封，保证顺序并支撑 P4 弱网断线增量补发
export interface EventEnvelope {
  sessionId: string;
  seq: number;        // 会话内单调递增序号
  timestamp: number;  // Unix ms
  event: UnifiedEvent;
}
```

### 4.2 全文内联 Diff 与 Baseline 快照状态机

```mermaid
stateDiagram-v2
    [*] --> BaselineCaptured: Turn开始前/文件首次变动\n快照原文件至 sessions/id/baselines/
    BaselineCaptured --> Reviewing: 对比 Baseline vs Disk\n渲染全文内联 Hunks (每文件1个Tab)
    Reviewing --> Reviewing: 单块 Accept → 正向Patch合并进Baseline
    Reviewing --> Reviewing: 单块 Revert → 反向Patch写回Disk (入Undo栈)
    Reviewing --> ConflictDetected: 外部程序或新Turn改写Disk
    ConflictDetected --> Reviewing: 刷新Disk视图并保留旧Baseline
    Reviewing --> AllAccepted: 全部Accept (Baseline == Disk)
    Reviewing --> AllReverted: 全部Revert (Disk恢复Baseline, 可Undo)
```

- **双基线切换**：支持在 Tab 顶栏一键切换「本会话 Agent 改动（对比 Session Baseline）」与「相对 VCS `HEAD`/`BASE`」。
- **增删文件与编码保真**：新建文件 Revert 时先移入 `sessions/<id>/trash/` 允许 Undo；保留原文件编码与 CRLF/LF 行尾。

### 4.3 统一 VCS 抽象层（`IVcsProvider`）

```ts
export interface IVcsProvider {
  kind: 'git' | 'svn' | 'none';
  getStatus(repoPath: string): Promise<VcsFileStatus[]>;
  getFileBaseContent(repoPath: string, relPath: string, rev?: string): Promise<Buffer | null>;
  getLog(repoPath: string, opts: { limit: number; filePath?: string; offset?: number }): Promise<VcsCommit[]>;
  getCommitDiff(repoPath: string, rev: string): Promise<VcsFileDiff[]>;
  getBlame(repoPath: string, relPath: string): Promise<VcsBlameLine[]>;
  revertFile(repoPath: string, relPath: string): Promise<void>; // 强制经 UI 二次确认 + 先备份至 trash
  commit(repoPath: string, files: string[], message: string): Promise<string>;
}
```

- **Git**：强制 `-c core.quotepath=false -c i18n.logOutputEncoding=utf-8`。
- **SVN**：状态/日志/Blame/Info 一律使用 `--xml`（UTF-8 结构化解析），支持设置页配置 `svn.exe` 绝对路径。

### 4.4 传输解耦与 P4 远程接入预留（`IPatchbayTransport`）

为确保未来 `P4` 经隧道打通手机 PWA 与其他电脑（Remote Host）时无需重写核心业务与前端调用层，自 `P0` 起强制执行三条解耦边界：

1. **Core 零 Electron 依赖**：所有核心业务服务（项目/会话管理、Agent 调度、Diff、VCS、PTY、SQLite DAO、配置）统一位于 `src/core/`，严禁 `import` 任何 `electron` 模块；`src/main/` 仅负责 Electron 生命周期、窗口与极薄 IPC 转发。
2. **Renderer 经 `IPatchbayTransport` 通信**：渲染层与 Zustand Store 不直接散调 `window.electronAPI`，而是统一依赖 `IPatchbayTransport` 抽象接口（`P0–P3` 默认注入 `ElectronIpcTransport`，`P4` 扩展 `WebSocketTransport`）。
3. **事件流带序号与环形缓冲**：所有实时事件均封装为 `EventEnvelope`（含单调递增 `seq`），由 Core 维护短时内存环形缓冲，为未来移动网络切后台/断线重连提供按 `lastSeq` 增量追帧能力。
4. **LAN TLS 直连与 `protocol/v1` 契约导出（原生 Android 伴侣）**：`LocalGatewayServer` 除主回环监听（供本机与 Tailscale Serve 等零信任隧道转发）外，支持独立的私网 IPv4 LAN TLS 监听（由 `LanTlsCertService` 生成零依赖 ECDSA P-256 自签证书并暴露 SPKI SHA-256 指纹，拒绝一切带 `Origin` 的浏览器请求，仅面向 `mobile-android` 等原生客户端）。`src/shared/` 中 5 份网关契约源文件为单一真相源，经 `npm run export:gateway-contract` 产出 `protocol/v1/` 供独立仓库 `patchbay-android` 同步校验，CI 通过 `npm run check:gateway-contract` 阻止契约静默漂移。

---

## 五、私有数据目录、自动压缩与分级 TTL

### 5.1 应用数据目录（严禁污染业务仓库）

```text
%APPDATA%\patchbay\
├── patchbay.db                       # 永久保留：项目、会话索引、Token账本、全局插件配置
├── settings.json                     # 用户设置（双阈值压缩、SVN路径、外部IDE命令、TTL策略）
├── workflows\                        # 自定义跨Agent编排模板 (JSON/YAML)
└── sessions\<session-id>\
    ├── meta.json                     # 归属项目、引擎、lastActiveAt、neverExpire、TTL覆盖
    ├── baselines\                    # 本会话 Diff 基线快照
    ├── checkpoints\                  # 自动压缩产出的 Markdown 文档 (ckpt-001.md)
    ├── handoff\                      # 跨Agent编排交接包 (step-01-plan.md / step-02-review.md)
    ├── trash\                        # Revert/Discard 软删缓冲
    └── tmp\                          # 过程临时文件
```

### 5.2 自动上下文压缩（可配置双阈值）

- **触发规则**（先到先触发，仅在 Turn 结束安全边界执行，全部可在 `settings.json` / 设置页配置，支持全局默认值 + 按引擎/模型覆盖）：
  - 绝对 Token 上限：默认 `512_000`（可调或禁用）；
  - 上下文窗口比例：默认 `70%`（`contextUsed / contextWindow >= 0.70`）。
- **执行流程**：生成结构化摘要写入 `checkpoints/ckpt-NNN.md` → 对话流插入可展开查看的 Checkpoint 卡片 → 调用底层压缩（`codex`: `thread/compact/start`；`agy`: `/compact` 或携文档起干净续接会话）。

### 5.3 分级 TTL 清理策略

| 数据类别 | 默认 TTL | 说明 |
|---|---|---|
| `tmp/`、`trash/`、已全部 Accept 的 `baselines/` | **7 天**未访问 | 启动空闲期异步清理 |
| 仍有未决改动的 `baselines/` | **14 天**未访问 | 到期前弱提示 |
| `handoff/`、`checkpoints/` | **60 天**未访问 | 纯文本极小，便于回溯 |
| `Pinned` / `neverExpire` 会话 | **永不自动清理** | 仅允许手动删除 |
| `patchbay.db` 中 `usage_records` | **永久保留** | Token 账本永不随临时缓存删除 |

> 另设默认 `2GB` 磁盘上限 LRU 兜底，并在设置页展示缓存分布与一键清理按钮。

---

## 六、SQLite 核心表结构（`patchbay.db`，7 张表）

- `project_groups (id, name, color, sort_order, collapsed, created_at)` *(单层项目分组)*
- `projects (id, group_id, name, root_path, vcs_type, sort_order, default_engine, created_at)` *(`group_id` 可空，删分组时 `ON DELETE SET NULL`)*
- `session_groups (id, project_id, name, sort_order, collapsed, created_at)` *(项目内单层对话分组)*
- `sessions (id, project_id, group_id, title, engine, external_session_id, model, mode, status, unread, pinned, never_expire, sort_order, tags_json, last_active_at, archived_at, created_at)` *(`group_id` 可空，删分组时 `ON DELETE SET NULL`)*
- `usage_records (id, session_id, project_id, engine, model, turn_id, input_tokens, output_tokens, cached_read_tokens, cached_write_tokens, reasoning_tokens, total_tokens, context_used, context_window, duration_ms, created_at)`
- `diff_baselines (session_id, rel_path, baseline_blob_path, status, updated_at)`
- `global_plugins (id, name, icon, entry_url_or_path, sort_order, enabled, pinned)`
