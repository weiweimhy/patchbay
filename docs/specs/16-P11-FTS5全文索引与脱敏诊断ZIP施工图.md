# 16 - P11：SQLite FTS5 持久化全文索引与脱敏诊断 ZIP 导出施工图（候选草案）

> 目标版本：`v0.2.0` | 目标周期：按需连续自动推进（4 个垂直切片 `P11.1`–`P11.4`，单阶段 10–15 分钟内自证闭环；前置 `P11.PLAN [PLAN] [CHECKPOINT]`，中途 `P11.2` 与收口 `P11.4` 设 `[CHECKPOINT]`） | 当前状态：**已签认（`G-P11-01 ~ G-P11-04` 全部批准按选项 A 执行，已解锁 `P11.1`–`P11.4` 编码）**
> 前置契约：[../architecture.md](../architecture.md) · 需求来源：[../roadmap/04-远期扩展Backlog.md](../roadmap/04-远期扩展Backlog.md) · 返回索引：[../Roadmap.md](../Roadmap.md)
> **2026-12-19 监控台签认**：受用户授权，G-P11-01 ~ G-P11-04 全部批准按选项 A（推荐）执行，解锁 P11.1–P11.4（零新依赖、不改 patchbay.db 主库表序、不改 DiffService.ts / LocalGatewayServer.ts）。

---

## 一、P11 交付目标、实测基线与范围边界

### 1.1 核心痛点与能力范围

随着单机使用周期拉长与 CLI 历史批量导入，历史会话可能突破千级乃至万级；当前 `P9.2a` 的 `SessionSearchService` 采用「300 会话 / 20MB 内存 LRU + 冷会话流式读盘」策略，在万级会话冷启动检索时仍需遍历大量 `messages.json`。同时，`P9.5` 的 Patchbay Doctor 已提供零凭证环境自检与文本摘要复制，但在排查复杂故障（如 SQLite/FTS 异常、长程卡死、远端网关鉴权或 Windows 路径异常）时，用户仍缺少一键导出**严格脱敏、零凭据、可追溯结构化诊断 ZIP 包**的能力。

- **In Scope（P11 必交付）**：
  1. **SQLite FTS5 持久化全文索引**：基于已实测可用的 `better-sqlite3` FTS5 引擎，建立外部内容表 + `trigram` 倒排索引 + 1–2 字短词混合查询规划；支持写入期增量同步、冷启动后台分片重建、零破坏旧库升级、备份还原联动失效与损坏自动删库重建 + 瞬时降级回 `P9.2a` 内存搜索。
  2. **零依赖脱敏诊断 ZIP 导出**：纯 TypeScript + Node 内置 `node:zlib` 实现标准 ZIP v2.0 打包器（零新 npm 依赖）；采用**白名单采集 + 文件名黑名单 + 二次内容脱敏 + 导出前泄露自检**四重护栏，在 Doctor 面板一键导出 `.zip`（经原生文件保存对话框落盘，远端只读模式禁用）。
  3. **可观测与自救体验**：Doctor 报告纳入 FTS5 索引健康状态；设置页提供 FTS5 索引状态展示与「重建全文索引」按钮；全局搜索弹窗底栏展示轻量索引引擎状态微标（`FTS5` / `建索引中` / `内存降级`）。
- **Non-Goals（明确不做 / 延后）**：
  1. 不引入第三方分词原生扩展（如 `jieba` / `icu` / `simple` `.dll`）或第三方 ZIP npm 包（如 `jszip` / `archiver` / `fflate`）。
  2. 不实现云端诊断上报、遥测采集或自动提交 GitHub Issue。
  3. 诊断 ZIP **绝不包含**完整对话正文、`messages.json`、`patchbay.db`、`search-index.db`、`certs/`、`paired_devices` 行数据、`.env*`、Token/Cookie/API Key/私钥或业务仓库源码。
  4. 不修改 `IAgentAdapter` / `IVcsProvider` 公开接口签名，不触碰 `src/core/adapters/codex/generated/`。

### 1.2 本机实测基线（2026-12-19 于 `patchbay-runner` 只读实测）

| 核验项 | 实测结果 | 对架构设计的直接约束 |
|---|---|---|
| `better-sqlite3` / SQLite 版本 | `better-sqlite3 ^13.2.0` · SQLite **`3.54.1`**（Node `v26.15.1`） | 无需升级原生模块，直接具备最新 FTS5 能力 |
| SQLite 编译选项 | `ENABLE_FTS3`、`ENABLE_FTS3_PARENTHESIS`、`ENABLE_FTS4`、**`ENABLE_FTS5`** | FTS5 已默认编入当前预编译二进制 |
| `unicode61` / `porter` 实测 | 英文整词命中；**中文连续子串命中为 `0`**（`"全文检索"` / `"全文"` / `"文"` 均为 `0`） | 不可单独使用 `unicode61` 作为中文全文检索方案 |
| `trigram case_sensitive 0` 实测 | 英文整词、英文子串（`"tchb"`）、大小写无关、精确短语（`"sqlite fts5"`）、多词 AND（`"全文检" "database.ts"`）、**`>= 3` 字中文子串**、`bm25()` 与 `fts5('integrity-check')` 全部通过；**`1–2` 字查询返回 `0`** | `>= 3` 字符词元走 FTS5 `trigram` 倒排索引；全部词元均 `< 3` 字符时必须回落 `session_search_docs` 参数化 `LIKE` 查询，避免 1–2 字中文/英文回归 |
| Node 内置压缩能力 | `node:zlib` 实测同时提供 `deflateRawSync` 与 `zlib.crc32` | 零新依赖即可写出标准 PKWARE ZIP v2.0（保留 20 行 IEEE 802.3 CRC32 纯 TS 回退以防 Electron/Node 版本差异） |

### 1.3 系统不变量、行数门禁与主仓避让约束

1. **零业务仓污染（不变量 #1）**：持久化索引库与临时构建文件全部隔离在 `%APPDATA%\patchbay\`（如 `search-index.db`），诊断 ZIP 仅写入用户经 `dialog.showSaveDialog` 显式选定的路径（原子 `.tmp` → `rename`）。
2. **Token 账本永久安全（不变量 #9）**：按推荐方案 `G-P11-01` 选项 A 将 FTS5 放入独立派生库 `search-index.db`，与 `patchbay.db` 物理隔离，任何索引重建、TTL 清理或损坏自愈绝不触碰 `usage_records`。
3. **Core 零 Electron 依赖与传输解耦（不变量 #10）**：`SessionFtsIndexService`、`ZeroDepZipWriter`、`DiagnosticRedactor`、`DiagnosticBundleService` 全部位于 `src/core/` 且严禁 `import 'electron'`；保存对话框严格收口在 `src/main/ipc/registerIpc.ts`（参照 `exportBackupArchive` 范式，禁止 Renderer 通过 IPC 传入任意目标路径）。
4. **主仓并发改动绝对避让**：
   - **全程绝不修改** `src/core/diff/DiffService.ts`、`src/core/gateway/LocalGatewayServer.ts`、`tests/diff-and-baseline.test.ts`、`tests/gateway-android-p0.test.ts`；
   - `LocalGatewayServer.ts:887` 已通过 `searchSessionMessagesAsync(core, args[0])` 转发搜索请求，升级 `SessionSearchService` 后远端搜索自动享受 FTS5 加速而无需改动 `LocalGatewayServer.ts`；新增的 `getSearchIndexStatus` / `rebuildSearchIndex` / `exportDiagnosticsZip` 全部划入 `RemotePolicyGuard` 的 `hostOnly` 集合，由现有远端守卫直接拦截。
5. **全仓行数与测试门禁清单（实测当前行数）**：
   - `src/core/services/PatchbayCore.ts`：当前 **1,777 行**（门禁 `< 1,800`，且 `tests/g4-core-lifecycle-and-diff-services.test.ts` 校验 `expect(publicMethods).toHaveLength(146)`）。P11 严禁在 `PatchbayCore.ts` 塞入业务逻辑，仅新增 3 个单行薄转发方法与极简构造/销毁接线，确保总行数 **`<= 1,790`（严守 `< 1,800`）**，并在 `P11.3` 同步更新 `g4-core-lifecycle-and-diff-services.test.ts` 公开方法断言（`146 → 149`）。
   - `src/renderer/components/SettingsModal.tsx`：当前 **530 行**（门禁 `<= 550`）→ **P11 不新增行数**。
   - `src/renderer/components/settings/WorkbenchSettingsTab.tsx`：当前 **1,134 行** → 新增 UI 拆分为独立组件 `src/renderer/components/settings/DoctorDiagnosticZipControls.tsx` 与 `SearchIndexStatusCard.tsx`，并**保留** `tests/g2-settings-modal-split.test.ts:L160-162` 校验的 `key={`${check.key}:${line}:${occ}`}` 与 `consumeExpandSectionSignal('section-doctor')`。
   - `ChatPane.tsx`（1,649 / `<= 1,650`）、`RightWorkbench.tsx`（1,437 / `< 1,450`）、`VcsPanel.tsx`（864 / `<= 900`）、`LeftSidebar.tsx`（892 / `<= 900`）→ **P11 全程零改动**。
6. **网关契约同步**：`P11.3` 修改 `src/shared/transport.ts` 后必须执行 `npm run export:gateway-contract` 并通过 `npm run check:gateway-contract`。

---

## 二、待拍板关键决策清单（`G-P11-01 ~ G-P11-04`）

> 以下决策涉及 SQLite 持久化索引库选型、分词策略与诊断包数据边界（命中 `AGENTS.md` §4「Ask First」），须在启动 `P11.1` 编码前由监控台/用户拍板。**未特别指定时按推荐选项（A）执行。**

| 编号 | 决策主题 | 选项 A（推荐） | 选项 B | 影响切片与权衡依据 |
|---|---|---|---|---|
| **`G-P11-01`** | **FTS5 索引落盘位置与备份边界** | **(推荐) 独立可重建派生库 `%APPDATA%\patchbay\search-index.db`**（不入 `patchbay.db`、不入 `DataBackupService` 备份包、零修改 `RESTORE_TABLE_*`） | 合入主库 `patchbay.db`（新增虚拟表与触发器，同步改造 `Database.ts` `RESTORE_TABLE_CLEAR_ORDER` 与备份剔除逻辑） | `P11.1`；trigram 索引约为原始文本 2–4 倍，合入主库会撑爆 `DataBackupService` 的 `128MB/256MB` 备份上限、引入主库写锁竞争并让 FTS5 损坏波及主库 `quick_check`；选项 A 物理隔离且损坏时可秒级删库自愈 |
| **`G-P11-02`** | **中英文分词与 1–2 字短词策略** | **(推荐) `FTS5 trigram (case_sensitive 0)` + `1–2` 字短词参数化 `LIKE` 混合规划** | `FTS5 unicode61` + 写入期 CJK 字符插空格预分词 | `P11.1`；SQLite 3.54.1 实测 `trigram` 原生支持英文子串（如 `Database.ts` / `tchb`）、`>= 3` 字中文子串与短语匹配；仅当全部词元长度 `< 3` 时走 `session_search_docs` 参数化 `LIKE`（按会话活跃时间倒序并提前截断），零外部扩展且 100% 保持 `P9.2a` 搜索语义 |
| **`G-P11-03`** | **诊断 ZIP 默认采集范围（日志与审计）** | **(推荐) 严格白名单最小集合**：默认仅打包 `manifest.json`、`doctor-report.json`/`doctor-summary.txt`、`runtime-stats.json`、`settings-summary.json` 及经二次脱敏的最近 `256 KB` `main.log`；去 IP 后的 `remote-audit.jsonl` 元数据为**默认关闭的可选项**；**硬禁止**打包 `approval-audit.jsonl`、对话正文、`patchbay.db`、`certs/` 与 `.env*` | 默认同时包含脱敏后的 `remote-audit.jsonl` 与 `approval-audit.jsonl` 尾部摘要 | `P11.2` / `P11.3`；`approval-audit.jsonl` 的 `summary`/`rulePattern` 可能包含用户业务仓路径或命令行片段；选项 A 在满足排障信息量的同时把信息泄露面压至最低 |
| **`G-P11-04`** | **标准 ZIP 打包实现方案** | **(推荐) 零新依赖纯 TS `ZeroDepZipWriter`**（基于 Node 内置 `node:zlib` `deflateRawSync` + `crc32` 写入标准 ZIP v2.0） | 新增第三方 npm 依赖（如 `fflate` / `jszip` / `yazl`） | `P11.2`；当前仅需打包 ≤ 10 个 UTF-8 文本/JSON 诊断文件，纯 TS 实现约 160 行、零外部供应链风险、零包体积膨胀且已实测 `node:zlib` 原生能力完备 |

---

## 三、FTS5 持久化全文索引架构设计（`P11.1`）

### 3.1 独立派生库 Schema（按 `G-P11-01` 选项 A：`%APPDATA%\patchbay\search-index.db`）

在 `src/core/paths.ts` 新增 `searchIndexDbPath: path.join(dataRoot, 'search-index.db')`（内存中测试模式 `inMemoryDb: true` 时使用独立 `:memory:` 连接或可注入路径）。`search-index.db` 启用 `journal_mode = WAL`、`synchronous = NORMAL`、`temp_store = MEMORY`、`busy_timeout = 3000`：

```sql
CREATE TABLE IF NOT EXISTS fts_index_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- 记录 schema_version='1'、tokenizer='trigram-ci-v1'、last_full_reconcile_at、corrupt_recovery_count

CREATE TABLE IF NOT EXISTS session_search_meta (
  session_id TEXT PRIMARY KEY,
  mtime_ms INTEGER NOT NULL,
  file_size INTEGER NOT NULL,
  message_count INTEGER NOT NULL,
  indexed_at INTEGER NOT NULL,
  corrupt_skipped INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS session_search_docs (
  doc_id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  message_index INTEGER NOT NULL,
  message_id TEXT NOT NULL,
  role TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  content_text TEXT NOT NULL DEFAULT '',
  tool_calls_text TEXT NOT NULL DEFAULT '',
  steps_text TEXT NOT NULL DEFAULT '',
  thinking_text TEXT NOT NULL DEFAULT '',
  UNIQUE(session_id, message_index)
);

CREATE INDEX IF NOT EXISTS idx_ssd_session_msg
  ON session_search_docs(session_id, message_index DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS session_search_fts USING fts5(
  content_text,
  tool_calls_text,
  steps_text,
  thinking_text,
  content='session_search_docs',
  content_rowid='doc_id',
  tokenize='trigram case_sensitive 0'
);

CREATE TRIGGER IF NOT EXISTS trg_ssd_ai AFTER INSERT ON session_search_docs BEGIN
  INSERT INTO session_search_fts(rowid, content_text, tool_calls_text, steps_text, thinking_text)
  VALUES (new.doc_id, new.content_text, new.tool_calls_text, new.steps_text, new.thinking_text);
END;

CREATE TRIGGER IF NOT EXISTS trg_ssd_ad AFTER DELETE ON session_search_docs BEGIN
  INSERT INTO session_search_fts(session_search_fts, rowid, content_text, tool_calls_text, steps_text, thinking_text)
  VALUES ('delete', old.doc_id, old.content_text, old.tool_calls_text, old.steps_text, old.thinking_text);
END;

CREATE TRIGGER IF NOT EXISTS trg_ssd_au AFTER UPDATE ON session_search_docs BEGIN
  INSERT INTO session_search_fts(session_search_fts, rowid, content_text, tool_calls_text, steps_text, thinking_text)
  VALUES ('delete', old.doc_id, old.content_text, old.tool_calls_text, old.steps_text, old.thinking_text);
  INSERT INTO session_search_fts(rowid, content_text, tool_calls_text, steps_text, thinking_text)
  VALUES (new.doc_id, new.content_text, new.tool_calls_text, new.steps_text, new.thinking_text);
END;
```

> **若 `G-P11-01` 最终选 B（合入 `patchbay.db`）**：在 `Database.ts` 的 `migrate()` 中创建上述表，`RESTORE_TABLE_CLEAR_ORDER` 头部追加 `session_search_docs`、`session_search_meta`（不加入 `RESTORE_TABLE_INSERT_ORDER`），并在 `backupToFile()` 备份出的副本上清理 FTS 派生表并 `VACUUM` 避免备份膨胀。

### 3.2 查询规划与 `P9.2a` 100% 行为等价

1. **查询词解析**：继续复用 `parseSearchQueryTokens(rawQuery)`（上限 `500` 字符、`16` 个词元，支持 `"exact phrase"` 与多词 AND）。
2. **FTS5 安全转义**：对每个长度 `>= 3` 的词元执行双引号包裹与内部 `"` 双写转义（`"` → `""`），拼装为空格分隔的隐式 AND `MATCH` 表达式（如 `"全文检" "database.ts"`），**彻底杜绝 FTS5 语法注入**（`NEAR`、`NOT`、`OR`、`:`、`*`、`-`、`^` 均作为字面量处理）。
3. **混合执行路径**：
   - **路径 1（存在至少一个 `token.lower.length >= 3`）**：通过 `session_search_fts MATCH ? JOIN session_search_docs d ON d.doc_id = session_search_fts.rowid` 快速召回候选文档（按 `candidateSessionIds` 集合过滤，或在会话数较大时结合临时表/内存 `Map<sessionId, Session>` 过滤并按 `session.lastActiveAt DESC, d.message_index DESC` 排序），再调用既有 `matchEntryAgainstTokens` + `buildSnippetWithHighlights` 精确核验所有短词（`< 3` 字符）与跨字段优先级（`content > toolCalls > steps > thinking`）并生成 `matchRanges`。
   - **路径 2（所有词元均 `< 3` 字符，如 `"全文"`、`"AI"`）**：跳过 `trigram MATCH`（实测返回 0），按候选会话活跃时间倒序分批对 `session_search_docs` 执行参数化 `LIKE ? ESCAPE '\'`（仅读取已索引的清洗后文本，无需重读/解析 `messages.json`），凑满 `limit + 1` 条即提前截断返回。
   - **未索引会话实时补齐**：若冷启动后台建索引尚未覆盖某些活跃会话（`session_search_meta` 缺失或 `dirtySessionIds` 标记待刷新），当次搜索对少量脏会话先同步刷新（上限例如 `16` 个，单次预算 `<= 80ms`），其余尚未建完的会话无缝交由 `P9.2a` 既有流式扫描补全，**保证任何时候搜索都不会漏掉刚发送/刚恢复的新消息**。

### 3.3 增量同步、冷启动后台重建与备份还原兼容

1. **单一写入口增量同步**：在 `SessionMessageStore`（`src/core/services/SessionMessageStore.ts`）构造选项新增可选回调 `onMessagesWritten?: (sessionId: string) => void`，在 `saveMessages`、`saveMessagesAsync`、`appendMessage`、`appendMessageAsync` 原子落盘成功后触发（覆盖 `TurnExecutionService`、`HandoffPackService`、`CliHistoryImportService` 全部写点，`updateMessageFeedback` 不触及文本无需触发）。`SessionFtsIndexService` 将该 `sessionId` 加入 `dirtySessionIds` 并按 `300ms` 合并防抖异步重索引该单会话（按 `mtimeMs + fileSize` 幂等跳过未变化文件）。
2. **删除与备份还原联动**：
   - `SessionLifecycleService.deleteSession`（及 `deleteProject` 级联调用）已调用 `sessionSearch.invalidateSession(id)` → 同步删除 `session_search_docs` 与 `session_search_meta` 对应行（由 `AFTER DELETE` 触发器同步清理 `session_search_fts`）。
   - `SessionLifecycleService.resetWorkspaceAfterBackupRestore` 已调用 `sessionSearch.clearCache()`，且 `PatchbayCore` 在 `database.appliedStagedRestore === true` 时同样触发 `sessionSearch.resetPersistentIndexForReconcile()` → 清理失效孤儿会话记录并启动后台增量对账，旧 `v0.1.0` 备份还原零报错。
3. **冷启动后台分片重建**：
   - 应用启动后延迟 `2_000ms`（空闲时，非 `inMemoryDb`、无活跃 Turn 写盘高峰时）启动 `SessionFtsIndexService.scheduleBackgroundReconcile()`；
   - 每次扫描全部非侧聊会话（以及按需侧聊），比对 `messages.json` 的 `mtimeMs + fileSize` 与 `session_search_meta`：剔除已不存在的孤儿 `session_id`，对新增或变更的会话按 **每片 10 个会话 / 单片耗时预算 `<= 40ms`** 事务写入，片间 `setTimeout(..., 25ms)` 主动让出主进程事件循环；
   - `dispose()` / `forceCleanupSync()` 时立即取消未执行定时器、等待当前事务安全退出并关闭 `search-index.db`。

### 3.4 损坏检测、自愈与零感知降级

- **触发条件**：打开 `search-index.db` 抛出 `SQLITE_CORRUPT` / `SQLITE_NOTADB` / `SQLITE_IOERR` / `SQLITE_FULL`、启动抽检 `PRAGMA quick_check` 失败、FTS5 `INSERT INTO session_search_fts(session_search_fts) VALUES ('integrity-check')` 失败，或 `fts_index_state.schema_version` 不匹配。
- **自愈闭环**：
  1. 记录节流诊断日志 `diagnostics.warn('search.fts5.corrupt-fallback', ...)`；
  2. 将引擎状态切为 `degraded-memory`（当前及后续查询在重建完成前透明走 `P9.2a` 内存/流式扫描，**绝不向用户抛未捕获异常**）；
  3. 关闭句柄并删除 `search-index.db` 及其 `-wal`/`-shm`/`-journal` 伴随文件；
  4. 限流自动重建（同一进程生命周期内最多自动重建 2 次，防止坏盘/只读目录死循环；连续失败则保持 `degraded-memory` 并在 Doctor 报告标 `warn`）。
- **搜索结果元数据扩展（向后兼容可选字段）**：在 `SessionMessageSearchResult` 追加可选字段 `searchEngine?: 'fts5' | 'fts5-hybrid' | 'memory-fallback'` 与 `indexState?: SessionSearchIndexState`，不破坏任何既有测试与 Android/PWA 远端消费端。

---

## 四、零依赖脱敏诊断 ZIP 导出设计（`P11.2`）

### 4.1 零依赖标准 ZIP 写入器（`src/core/diagnostics/ZeroDepZipWriter.ts`）

- 仅使用 Node 内置 `node:zlib`（`deflateRawSync` + `crc32`，附 20 行纯 TS IEEE 802.3 CRC32 查表回退）：
  - **PKWARE ZIP v2.0 规范**：每条目写入 30 字节 Local File Header（`0x04034b50`）、压缩数据体；末尾写入 Central Directory Header（`0x02014b50`）与 End of Central Directory Record（`0x06054b50`）；
  - **UTF-8 文件名支持**：General Purpose Bit Flag 强制置位 `0x0800`（Language Encoding Flag），确保中文/Unicode 文件名在 Windows 资源管理器、PowerShell `Expand-Archive`、7-Zip、macOS `unzip` 均无乱码；
  - **压缩策略**：对 `>= 128` 字节且 `deflateRawSync` 体积更小的条目采用 Method `8`（DEFLATE），否则自动回退 Method `0`（STORE）；
  - **硬安全护栏**：校验条目名禁止绝对路径、`..`、`\`（统一规范为 `/`）、控制字符与重名；设置条目数上限（默认 `64`）与总解压/压缩体积上限（默认 `16 MB` / `8 MB`）。

### 4.2 四重凭证剥离护栏（`DiagnosticRedactor.ts` + `DiagnosticBundleService.ts`）

1. **第一重：严格白名单采集（绝不遍历用户仓、`sessions/`、`certs/`、`backups/`）**

| ZIP 内路径 | 默认包含 | 内容来源与脱敏规则 | 体积上限 |
|---|---|---|---|
| `manifest.json` | 必含 | 导出时间、格式版本 `1`、App/Platform/Node/SQLite/FTS5 版本、条目清单（路径、字节数、SHA-256）、脱敏规则版本与本次脱敏命中计数、明确声明 `containsCredentials: false, containsChatTranscripts: false` | `32 KB` |
| `doctor-report.json` | 必含 | 实时运行 `runDoctorDiagnostics()` 结果（含 CLI、settings、SQLite、FTS5、私有存储健康度），全部字符串经统一脱敏器 | `64 KB` |
| `doctor-summary.txt` | 必含 | `doctorReport.redactedSummaryText`（人类可读纯文本，与「复制脱敏摘要」一致） | `32 KB` |
| `runtime-stats.json` | 必含 | 进程内存（`rssMB`/`heapUsedMB`）、`getRuntimeDiagnostics()`、数据库核心表**仅行数统计**（含 `paired_devices` 总数/活跃数，绝不输出任何 Token/Hash/Salt/IP）、FTS5 索引统计（状态/已索引数/库体积）、缓存目录分级统计（仅字节数，不含会话标题与业务仓路径） | `32 KB` |
| `settings-summary.json` | 必含 | 从 `settings.get()` 按**字段白名单投影**：保留引擎/模式/外观/压缩阈值/TTL/Watchdog/Backup 布尔与数值项；**强制清除/占位化** `svnPath`、`externalIde.executablePath`、`worktreeRootDir`、`remoteGateway.publicBaseUrl`、`lanTls.bindHost`（非空一律替换为 `"[configured]"`），清空 `recentProjects`、`previousRootPathsByProject`、`approvalRulesByProject`、`promptTemplates`（仅保留数组长度/规则条数计数） | `32 KB` |
| `logs/main.log.txt` | 默认勾选（可关闭） | 仅读取 `%APPDATA%\patchbay\logs\main.log`（及必要时 `main.log.1`）尾部最多 `256 KB`，逐行过二次内容脱敏器 | `256 KB` |
| `logs/remote-audit-summary.jsonl` | 默认**关闭**（可勾选） | 仅读取 `remote-audit.jsonl` 尾部最多 `64 KB`；逐行 JSON 解析并按字段白名单重建，仅保留 `ts`/`event`/`allowed`/`method`/`level`/`decision`/`deviceKind`/`durationMs`，强制剥离 `remoteAddr` IP、设备 ID 哈希化或脱敏、`reason` 过脱敏器 | `64 KB` |

2. **第二重：硬黑名单拒绝规则**：任何源路径或条目名若命中 `.env`（含 `.env.*`）、`*secret*`、`*credential*`、`*token*`、`*.pem`、`*.key`、`oauth_creds.json`、`auth.json`、`cookies*`、`messages.json`、`patchbay.db`、`search-index.db`、`approval-audit.jsonl`、`paired_devices` 一律硬拦截抛错。
3. **第三重：统一二次内容脱敏（`DiagnosticRedactor.ts`）**：
   - 合并并增强 `DiagnosticLogger.SECRET_VALUE_PATTERNS` 与 `ProbeService.DOCTOR_REDACT_PATTERNS`，覆盖：PEM 私钥块、Bearer/Basic、`pb_dev_*`、`sk-`/`pk-`/`rk-*`、`ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_`/`github_pat_*`、`AIza*`、`xox*`、AWS `AKIA*`/`ASIA*`、JWT `eyJ*.*.*`、URL 内嵌凭据 `https://user:pass@`、键值凭据（`token`/`secret`/`password`/`api_key`/`authorization`/`cookie`/`x-api-key`/`private_key`/`salt`）、Windows/macOS/Linux 用户目录名（`C:\Users\<user>`、`/Users/<user>`、`/home/<user>` 及当前系统用户名脱敏）。
4. **第四重：打包前泄露自检门禁（Post-Sanitize Audit）**：
   - 在将各条目写入 `ZeroDepZipWriter` 之前，对所有待打包 UTF-8 缓冲运行高置信度泄露正则复查（`-----BEGIN .*PRIVATE KEY-----`、`pb_dev_[A-Za-z0-9._-]{6,}`、`(?:sk|pk|rk)-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}`、`gh[pousr]_[A-Za-z0-9_]{12,}`、`AIza[0-9A-Za-z_-]{20,}`、`eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`）；若任一条目意外残留，立即二次擦除并记入 `manifest.json.postAuditRedactions`；若擦除后仍命中则直接中止导出并报错，绝不向磁盘输出含凭据 ZIP。
5. **原子写盘与路径安全**：
   - IPC 处理器 `exportDiagnosticsZip` 严格照搬 `exportBackupArchive`（`src/main/ipc/registerIpc.ts:L648-676`），由主进程打开原生 `dialog.showSaveDialog`（默认名 `patchbay-diagnostics-YYYYMMDD-HHmmss.zip`，强制 `.zip` 扩展名），拒绝 Renderer 传任意路径；Core 层写临时文件再原子 `rename`（复用 Windows `EPERM`/`EBUSY` 重试策略）。

---

## 五、4 个垂直切片详细施工清单（`P11.1`–`P11.4`）

### P11.1 FTS5 持久化全文索引核心、增量同步与损坏自愈降级

- **目标文件**：
  - `src/shared/types.ts`、`src/core/paths.ts`
  - `src/core/search/SessionFtsIndexService.ts`（新增）
  - `src/core/services/SessionMessageStore.ts`、`src/core/services/SessionSearchService.ts`
- **具体任务**：
  1. 在 `src/shared/types.ts` 新增 `SessionSearchIndexStatus`、`SessionSearchEngineMode`、`RebuildSearchIndexResult` 契约，并为 `SessionMessageSearchResult` 增加向后兼容可选字段 `searchEngine?` / `indexState?`。
  2. 在 `src/core/paths.ts` 新增 `searchIndexDbPath`（`path.join(dataRoot, 'search-index.db')`）。
  3. 实现 `SessionFtsIndexService.ts`：管理独立 `search-index.db` 建表/触发器（`trigram case_sensitive 0`）、单会话增量 upsert/delete、空闲分片后台冷启动重建（每片 10 会话 + 事件循环让出 + 取消句柄）、混合查询规划（`>= 3` 字符走 FTS5 `MATCH` + `< 3` 字符走 `session_search_docs` 参数化 `LIKE`）、健康检查（`quick_check` + `fts5('integrity-check')`）与损坏删库重建 + 限流自愈。
  4. 为 `SessionMessageStore` 补齐可选 `onMessagesWritten?: (sessionId: string) => void` 钩子；升级 `SessionSearchService` 优先走 `SessionFtsIndexService`（保留全部 `P9.2a` 过滤、短语、字段优先级与片段高亮语义），当 FTS5 不可用或损坏时瞬时无缝回落既有内存/流式扫描；暴露 `getIndexStatus()`、`rebuildIndexAsync()`、`dispose()`。
- **定向单测**：`tests/p11-fts5-search-index.test.ts`（覆盖英文/英文子串/3+ 字中文/1–2 字中文/多词 AND/精确短语/特殊符号防 FTS 语法注入/增量写入即刻可搜/删除会话与备份还原清空/模拟损坏 `search-index.db` 自动删库重建与当次无报错降级内存搜索/零改动 `patchbay.db` 验证）。
- **验收**：`npm run typecheck && npm run test:run -- tests/p11-fts5-search-index.test.ts tests/p9-global-session-search.test.ts tests/db-and-settings.test.ts`

---

### P11.2 `[CHECKPOINT]` 零依赖标准 ZIP 写入器与四重脱敏诊断打包核心

- **目标文件**：
  - `src/shared/types.ts`
  - `src/core/diagnostics/ZeroDepZipWriter.ts`（新增）
  - `src/core/diagnostics/DiagnosticRedactor.ts`（新增）
  - `src/core/diagnostics/DiagnosticBundleService.ts`（新增）
  - `src/core/services/ProbeService.ts`（可选注入 `checkSearchIndex` 扩展 Doctor 报告）
- **具体任务**：
  1. 在 `src/shared/types.ts` 定义 `DiagnosticZipExportOptions`、`DiagnosticZipExportResult`、`DoctorSearchIndexCheckResult`，并作为可选字段 `searchIndex?: DoctorSearchIndexCheckResult` 挂载至 `DoctorDiagnosticsReport`（不破坏现有 Doctor 测试）。
  2. 实现 `ZeroDepZipWriter.ts`：零第三方依赖，基于 `node:zlib`（`deflateRawSync` + `crc32`/纯 TS 回退）输出标准 ZIP v2.0（UTF-8 flag `0x0800`、STORE/DEFLATE 自适应、防路径穿越与重名、体积上限校验），另附极薄的只读 ZIP 目录解析测试辅助或直接由单测逐字节 + `inflateRawSync` 校验 CRC32 与结构完整性。
  3. 实现 `DiagnosticRedactor.ts`：统一高强度脱敏器（私钥/Token/Cookie/API Key/JWT/URL 凭据/用户主目录路径 + 源文件名黑名单 + 打包前泄露自检门禁）。
  4. 实现 `DiagnosticBundleService.ts`：按 §4.2 白名单采集 `manifest.json`、`doctor-report.json`/`doctor-summary.txt`、`runtime-stats.json`、`settings-summary.json`、可选尾部脱敏 `main.log` 与可选去 IP `remote-audit-summary.jsonl`，原子落盘 `.zip`。
  5. 在 `ProbeService.runDoctorDiagnostics` 中支持可选 `checkSearchIndex` 回调，将 FTS5 索引健康/降级状态写入 `doctorReport.searchIndex` 与 `redactedSummaryText`。
- **定向单测**：`tests/p11-diagnostic-zip-and-redaction.test.ts`（覆盖真实 ZIP 解压与 CRC32 校验、中文路径与 UTF-8 编码、白名单条目完整性、植入 `.env`/私钥/`pb_dev_`/`sk-`/`ghp_`/`AIza`/JWT/Cookie/用户路径/`paired_devices` 行/`messages.json` 对话正文与 `approval-audit.jsonl` 后验证 0 泄露、二次自检拦截与原子写盘）。
- **验收**：`npm run typecheck && npm run test:run -- tests/p11-diagnostic-zip-and-redaction.test.ts tests/p9-power-awake-remote-and-doctor.test.ts tests/core-architecture.test.ts`

---

### P11.3 Core/IPC/Transport 接线、Doctor 一键导出 ZIP 与 FTS5 状态 UI

- **目标文件**：
  - `src/shared/transport.ts`、`src/core/services/PatchbayCore.ts`（严守 `< 1,800` 行）
  - `src/core/gateway/RemotePolicyGuard.ts`、`src/main/ipc/registerIpc.ts`、`src/main/index.ts`（空闲期触发 FTS5 后台对账）
  - `src/renderer/transport/ElectronIpcTransport.ts`、`src/renderer/transport/WebSocketTransport.ts`
  - `src/renderer/components/settings/DoctorDiagnosticZipControls.tsx`（新增）
  - `src/renderer/components/settings/SearchIndexStatusCard.tsx`（新增）
  - `src/renderer/components/settings/WorkbenchSettingsTab.tsx`（薄挂载，保留 `g2-settings-modal-split.test.ts` 断言）
  - `src/renderer/components/GlobalSessionSearchModal.tsx`（底栏新增轻量索引状态徽标）
  - `src/renderer/styles/10-modals-settings.css`、`protocol/v1/*`（经 `npm run export:gateway-contract` 自动刷新）
  - `tests/g4-core-lifecycle-and-diff-services.test.ts`（同步公开方法数 `146 → 149` 并追加 3 项断言）
- **具体任务**：
  1. 在 `PatchbayCore.ts` 接入 `SessionFtsIndexService`、`DiagnosticBundleService` 与 `SessionMessageStore` 变更回调（含 `dispose()`/`forceCleanupSync()` 清理），仅新增 3 个单行薄转发方法：`getSearchIndexStatus()`、`rebuildSearchIndex()`、`exportDiagnosticsZip(destPath, options?)`，**严守 `PatchbayCore.ts < 1,800` 行**，绝不修改 `DiffService.ts` 与 `LocalGatewayServer.ts`。
  2. 在 `IPatchbayTransport`、`registerIpc.ts`、`ElectronIpcTransport.ts`、`WebSocketTransport.ts` 打通上述 3 个方法；`exportDiagnosticsZip` 在 `registerIpc.ts` 走主进程原生 `dialog.showSaveDialog`（禁止渲染层传入目标路径）；将 3 个方法全部加入 `RemotePolicyGuard.ts` 的 `hostOnly` 集合。
  3. 运行 `npm run export:gateway-contract` 刷新 `protocol/v1` 契约夹具并通过 `check:gateway-contract`。
  4. 新增 `DoctorDiagnosticZipControls.tsx`（挂载于 Doctor 卡片：可勾选是否附带脱敏主日志 / 脱敏远端审计元数据、一键导出 `.zip`、明确零凭据说明、导出成功后支持「打开所在目录」）、`SearchIndexStatusCard.tsx`（展示 FTS5 状态/已索引会话数/库体积/降级原因与「立即重建索引」按钮），并在 `GlobalSessionSearchModal.tsx` 状态条展示紧凑引擎微标（`FTS5` / `建索引中` / `内存降级`）；远端只读模式全部禁用写操作。
- **定向单测**：`tests/p11-transport-and-ui.test.ts`（覆盖 `RemotePolicyGuard` `hostOnly` 拦截、`registerIpc` 禁止任意路径注入、`PatchbayCore` 行数与公开方法门禁、Doctor 导出控件与 FTS5 状态微标渲染及远端只读态禁用）。
- **验收**：`npm run typecheck && npm run check:gateway-contract && npm run test:run -- tests/p11-transport-and-ui.test.ts tests/g4-core-lifecycle-and-diff-services.test.ts tests/g2-settings-modal-split.test.ts tests/core-architecture.test.ts && npm run build`

---

### P11.4 `[CHECKPOINT]` 规模压测、跨工具 ZIP 互验与 P11 全量回归收口

- **目标文件**：
  - `tests/p11-fts5-benchmark-and-resilience.test.ts`（新增）
  - `AGENTS.md`（路由表补 `16-P11` 入口与最新交接指针）
  - `docs/roadmap/02-人工实机核验清单.md`（登记 `M-P11.1`，不进入自动队列）
  - `docs/handoff/P11.4-fts5-and-diagnostic-zip-closure.md`（新增）
- **具体任务**：
  1. 补充规模与韧性回归测试：合成 `1,000+` 会话 / `10,000+` 消息临时库，实测 FTS5 首次建索引耗时、热检索 P95 延迟（目标 `< 50ms`）、Windows 临时目录中文路径与损坏恢复闭环；在 Windows 环境下用 PowerShell `Expand-Archive`（或跨平台解压校验）端到端验证导出的真实 `.zip` 文件无报错解压且内容完全一致、零敏感字段泄露。
  2. 核查全仓门禁：确认 `DiffService.ts` 与 `LocalGatewayServer.ts` `git diff` 为空，所有行数门禁（`PatchbayCore.ts < 1,800`、`SettingsModal.tsx <= 550` 等）全部绿灯。
  3. 登记人工实机核验项 `M-P11.1`，更新 `AGENTS.md` 路由表与 `docs/Roadmap.md`，产出 `docs/handoff/P11.4-fts5-and-diagnostic-zip-closure.md` 并停机于 `[CHECKPOINT]`。
- **验收**：`npm run typecheck && npm run check:gateway-contract && npm run test:run && npm run build`

---

## 六、人工实机核验预登记（不进入自动队列）

- **`M-P11.1`**（`P11.4` 收口后由人工在 Windows 实机抽检，不写入 `- [ ] **ID**` 自动行）：
  1. 在含数百历史会话的真实私有数据目录下打开 `Ctrl+Shift+F` 全局搜索，验证中英文关键词、1–2 字中文、精确短语检索秒出，底栏显示 `FTS5` 徽标；
  2. 手动破坏 `%APPDATA%\patchbay\search-index.db` 字节后再次发起搜索，验证不报错且无缝降级内存搜索，设置页 Doctor 展示告警并可点击「重建全文索引」恢复绿色；
  3. 在设置页 Patchbay Doctor 点击「导出脱敏诊断包 (.zip)」，用 Windows 资源管理器双击打开并核对 `manifest.json`、`doctor-report.json`、`settings-summary.json`、`logs/main.log.txt`，确认无用户名路径泄漏、无 Token/Key/Cookie、无对话正文。

---

> **2026-12-19 监控台签认**：受用户授权，G-P11-01 ~ G-P11-04 全部批准按选项 A（推荐）执行，解锁 P11.1–P11.4（零新依赖、不改 patchbay.db 主库表序、不改 DiffService.ts / LocalGatewayServer.ts）。
