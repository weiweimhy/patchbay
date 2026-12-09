# 02 - CLI 协议 PoC 实测基线（`agy` & `codex`）

> 实测日期：2026-12-04 | 环境：Windows (`agy 1.5.21`、`codex-cli 0.172.0`、`git 2.54.0.windows.1`)
> 返回索引：[../Roadmap.md](../Roadmap.md) · 全局架构：[../architecture.md](../architecture.md)

---

## 一、核心能力实测对照表

| 能力维度 | `agy acp`（实测 `1.5.21`） | `codex app-server`（实测 `0.172.0`） |
|---|---|---|
| **通信协议** | 标准 ACP（JSON-RPC 2.0 over stdio） | JSON-RPC 2.0 over stdio（`experimentalApi: false` 稳定子集） |
| **实时上下文窗口** | ✅ `usage_update`：`{ used, size }`（实测 `15841 / 1048576`） | ✅ `thread/tokenUsage/updated`：含 `modelContextWindow`（实测 `258400`） |
| **6 项 Token 明细** | ✅ `inputTokens` / `outputTokens` / `cachedReadTokens` / `cachedWriteTokens` / `thoughtTokens` / `totalTokens` | ✅ `inputTokens` / `cachedInputTokens` / `cacheWriteInputTokens` / `outputTokens` / `reasoningOutputTokens` / `totalTokens`（分 `total` 和 `last`） |
| **账号配额 / 档位** | ✅ 透出账号 Tier（如 `Google AI Ultra`） | ✅ 原生推送 `account/rateLimits/updated`（已用百分比、窗口时长、重置时间）+ `GetAccountTokenUsage` 日消耗查询 |
| **模型与思考档位** | ✅ `session/new` 返回 `availableModels` + `thought_level` (`low/medium/high/xhigh`) | ✅ `thread/start` / `turn/start` 支持 `model` + `reasoningEffort` |
| **只读 / 权限控制** | ✅ 4 模式：`default` / `accept-edits` / `auto` / `plan` + `--sandbox` | ✅ `sandbox: "read-only" \| "workspace-write" \| "danger-full-access"` + `approvalPolicy` |
| **会话管理与压缩** | ✅ `load` / `resume` / `list` / `close` / `additionalDirectories` + `/compact` + 自动标题 | ✅ `thread/resume` / `fork` / `revert` / `archive` / `thread/compact/start` / `ephemeral` + `turn/diff/updated` |
| **契约防漂移** | ACP 公开标准 | ✅ `codex app-server generate-ts`（实测 4 秒生成 800 个 TS 类型文件）+ `--print-startup-config` 健康探针 |

---

## 二、实测原始事件样本（脱敏）

### 2.1 `agy acp --sandbox`

链路：`initialize` → `session/new` → `session/prompt`

- **实时流事件（`session/update`）**：
  ```json
  {"sessionUpdate": "usage_update", "used": 15841, "size": 1048576}
  {"sessionUpdate": "session_info_update", "title": "Replying With OK Word"}
  {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "OK"}}
  ```
- **回合结果（`session/prompt` result）**：
  ```json
  {
    "stopReason": "end_turn",
    "usage": {
      "inputTokens": 15794,
      "outputTokens": 47,
      "cachedReadTokens": 0,
      "cachedWriteTokens": 0,
      "thoughtTokens": 45,
      "totalTokens": 15841
    }
  }
  ```
- **单步备用通道（`agy --output-format stream-json -p="..."`）**：
  同样在 `step_update` 与 `result` 吐出 `input_tokens`、`output_tokens`、`thinking_tokens`、`cache_read_tokens`、`total_tokens`、`duration_seconds`。

### 2.2 `codex app-server`

链路（`capabilities: { experimentalApi: false }`）：`initialize` → `initialized` → `thread/start`（`sandbox: "read-only"`, `ephemeral: true`）→ `turn/start`

- **实时 Token 与上下文推送（`thread/tokenUsage/updated`）**：
  ```json
  {
    "tokenUsage": {
      "total": {
        "totalTokens": 26107,
        "inputTokens": 26102,
        "cachedInputTokens": 9984,
        "cacheWriteInputTokens": 0,
        "outputTokens": 5,
        "reasoningOutputTokens": 0
      },
      "last": {
        "totalTokens": 26107,
        "inputTokens": 26102,
        "cachedInputTokens": 9984,
        "cacheWriteInputTokens": 0,
        "outputTokens": 5,
        "reasoningOutputTokens": 0
      },
      "modelContextWindow": 258400
    }
  }
  ```
- **实时账号限额推送（`account/rateLimits/updated`）**：
  ```json
  {
    "rateLimits": {
      "limitId": "codex",
      "primary": { "usedPercent": 12, "windowDurationMins": 10080, "resetsAt": 1796889440 },
      "planType": "prolite"
    }
  }
  ```
- **单步备用通道（`codex exec --json --sandbox read-only --skip-git-repo-check -`）**：
  `turn.completed` 吐出 `{ input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens, reasoning_output_tokens }`。

---

## 三、Windows 实测排出的 4 个硬坑点

1. **`svn.exe` 默认不在本机 `PATH`**：本机 `git` 可用但无 `svn`，SVN 适配需提示安装 TortoiseSVN CLI / SlikSVN 并允许在 `settings.json` 配置 `svn.exe` 绝对路径。
2. **`agy -p` 参数陷阱**：`-p` 必须带值（`-p="prompt"`），且与 `--disable-slash-commands` 同用时 `--mode plan` 静默失效；主通道一律走 `agy acp --sandbox --process-per-session`。
3. **`codex exec` stdin 挂起陷阱**：非 TTY 子进程不关闭 stdin 会卡在 `Reading additional input from stdin...`；调用时必须用 `-` 参数经 stdin 写入 prompt 后立即关闭 EOF。
4. **Codex 非致命配置告警**：用户 `~/.codex/config.toml` 若含废弃键（如 `preferred_auth_method`），会发 `configWarning` / `item.type="error"`，Adapter 必须归类为非阻塞 `warning` 而非中断任务。

---

## 四、Codex `0.174.0` / `0.175.0` 协议演进与兼容记录（P8.1 实测）

> 增量实测日期：2026-12-09 | 环境：Windows（本机实测 `codex-cli 0.175.0`，`--print-startup-config` 返回 `appServerVersion: "0.175.0"`、`supportsIndependentSpeedModes: true`）

1. **弃用 `-c` / `--config` 命令行覆写（`#65357`）**：
   - `codex-cli 0.175.0` 弃用 CLI `-c` 参数并限制仅保留 legacy 键，直接命中宿主 MCP 注入；
   - 实测通过 JSON-RPC `thread/start` / `thread/resume` 的 `config` 对象字段传入 `{ "mcp_servers.<name>.url": "...", "mcp_servers.<name>.bearer_token_env_var": "PATCHBAY_HOST_MCP_TOKEN" }`，配合子进程 `env` 注入 Token，可完整触发 Bearer 鉴权连接且零泄露至命令行；
   - 兼容回退：若旧版服务拒绝带 `config` 的请求且错误信息表明不支持，自动移除 `config` 重试并发出非致命 `warning`。
2. **服务端交互请求补全与 `serverRequest/resolved`**：
   - `item/permissions/requestApproval`（`PermissionsRequestApprovalParams`）：申请额外目录读写/网络权限，响应为 `PermissionsRequestApprovalResponse`（`{ permissions, scope: "turn" }`；拒绝或 `read-only` 锁下返回空权限集 `{}`）；
   - `item/commandExecution/requestApproval`：新增 `kind`（`command` / `writeStdin` / 标注 `Requires experimentalApi` 的 `humanCommand`）与 `networkApprovalContext`（`{ host, protocol }`）；
   - `serverRequest/resolved`（`{ threadId, requestId }`）：服务端超时或取消审批/问答时主动通知，其中 `requestId` 为服务端 JSON-RPC 请求的原始 `rpcId`，Adapter 需按 `rpcId` 反查内部挂起表并广播 `approval.resolved`（`resolvedBy: "server"`）或清空挂起问答，杜绝僵尸审批卡；
   - `item/tool/requestUserInput`（协议标注 `EXPERIMENTAL`）：在坚守 `capabilities.experimentalApi = false` 前提下提供被动防御兼容分支，若服务端下发则接入结构化问答坞并按 `ToolRequestUserInputResponse` 回传。
3. **结构化错误码与模型自动路由通知**：
   - `error` 通知中的 `TurnError.codexErrorInfo`（`usageLimitExceeded` / `rateLimitExceeded` / `apiKeySpendLimitExceeded` / `projectSpendLimitExceeded` / `organizationSpendLimitExceeded` / `sessionBudgetExceeded` / `contextWindowExceeded` / `modelNotFound` / `sandboxError` / `misalignmentPolicyViolation` / `unauthorized` / `serverOverloaded` 等）及 `misalignment.detailedExplanation` 映射为 Patchbay `UnifiedErrorCode` 与可行动中文提示；
   - `model/rerouted`（`{ fromModel, toModel, reason }`）映射为非致命 `warning` 提示用户当前模型已被服务端自动路由。

---

## 五、Agy `1.5.22–1.5.27` & Codex 免会话配额与错误分类记录（P8.2 实测）

> 增量实测日期：2026-12-09 | 环境：Windows（本机实测 `agy 1.5.27`、`codex-cli 0.175.0`）

1. **`agy usage --json` 免会话多模型组配额探针**：
   - 无需开启 ACP 会话即可零副作用读取账号各模型组配额（实测 `agy 1.5.27` 返回 `command.name = "usage"`、`command.data.groups[]` 含 `Gemini Models` 与 `Claude and GPT models`）；
   - 每个组的 `buckets[]` 包含 `window: "5h" | "weekly"`、`remaining_fraction`（`0..1`）、`reset_time`（ISO-8601 或未开始计时的空值/`1970-01-01T00:00:00Z`，统一视 `1970-01-01T00:00:00Z` 为 `0`）；
   - Patchbay 通过 `AgyQuotaService`（3 分钟 TTL 缓存、并发去重、10 秒超时、失败静默降级 `null`）将 `usedPercent = Math.round((1 - clamp(0, 1)) * 100)` 映射至 `RateLimitInfo`（主组优先 `Gemini Models` 映射到 `primary` 300m / `secondary` 10080m，全部分组保留在 `RateLimitInfo.groups`）。
2. **`codex app-server` 免会话 `account/rateLimits/read` 多桶与消费限额**：
   - `CodexQuotaService` 严守 `capabilities: { experimentalApi: false }` 握手，调用 `account/rateLimits/read`（带 `excludeResetCreditDetails: true`）后立即关闭子进程，3 分钟 TTL 缓存与并发去重；
   - 统一由 `parseCodexRateLimitsPayload` 解析主动查询响应（`GetAccountRateLimitsResponse`）与会话推送（`AccountRateLimitsUpdatedNotification`）：顶层解析 `ordinaryUsageAllowed` 与 `rateLimitsByLimitId`（映射至 `RateLimitInfo.groups`），内层 `RateLimitSnapshot` 解析 `primary`、`secondary`、`credits`、`individualLimit`、`spendControlReached`。
3. **`agy acp` 精确错误分类（`rate-limit-5h` / `-32002`）**：
   - 识别 5 小时滚动限额文案（`5-hour usage limit` / `rolling 5-hour` / `five hour limit` 等），提取 ISO 重置时间或相对倒计时，发出 `code: "rate-limit-5h"`、`fatal: false` 的中文可行动引导；
   - 识别 JSON-RPC `-32002`（`agy 1.5.23+` 未知 `sessionId`）时自动清理失效运行时并释放子进程，标记 `code: "session-not-found"`、`recoverable: true`。
