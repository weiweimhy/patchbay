import crypto from 'node:crypto'
import http from 'node:http'
import type { EngineId, ModelOption, UnifiedMode } from '@shared/events'
import { normalizeModelId, normalizeNullableUnifiedMode } from '@shared/sessionDefaults'
import { asRecord } from '@shared/runtimeGuards'
import { SIDE_CHAT_INTERNAL_TAG } from '@shared/sessionTags'
import type {
  ChatMessage,
  Project,
  Session,
  SessionGroup,
  SessionRuntimeInfo,
  SessionWorktreeBindingInput,
  WorktreeInfo
} from '@shared/types'
import {
  MCP_MESSAGES_DEFAULT_LIMIT,
  MCP_MESSAGES_DEFAULT_MAX_CHARS,
  MCP_MESSAGES_MAX_CHARS,
  MCP_MESSAGES_MAX_LIMIT,
  querySessionMessagesForMcp
} from '../services/SessionReferenceService'
import { normalizeWorktreePathKey } from '../vcs/GitWorktreeService'

export const PATCHBAY_HOST_MCP_SERVER_NAME = 'patchbay'
export const PATCHBAY_HOST_MCP_TOKEN_ENV_VAR = 'PATCHBAY_HOST_MCP_TOKEN'

export const PATCHBAY_HOST_MCP_READ_ONLY_TOOLS = new Set<string>([
  'list_sessions',
  'get_session',
  'get_session_messages',
  'list_projects',
  'list_worktrees'
])

export const PATCHBAY_HOST_MCP_MUTATING_TOOLS = new Set<string>([
  'create_session',
  'update_session'
])

export const PATCHBAY_HOST_MCP_ALL_TOOLS = new Set<string>([
  ...PATCHBAY_HOST_MCP_READ_ONLY_TOOLS,
  ...PATCHBAY_HOST_MCP_MUTATING_TOOLS
])

export interface HostMcpEndpoint {
  serverName: typeof PATCHBAY_HOST_MCP_SERVER_NAME
  url: string
  token: string
  headers: Array<{ name: string; value: string }>
  systemInstruction: string
}

export interface HostMcpTurnSecurityContext {
  isRemoteTriggered: boolean
  forceApproval: boolean
  allowRemoteTurbo?: boolean
  allowRemoteWorktree?: boolean
  remoteDeviceId?: string
}

export interface PatchbayHostMcpCore {
  getWorkspace(): {
    projects: Project[]
    sessions: Session[]
    sessionGroups: SessionGroup[]
  }
  getSession(id: string): Session | null
  getProject(id: string): Project | null
  getSessionRuntime(sessionId: string): SessionRuntimeInfo
  hasActiveTurn(sessionId: string): boolean
  getSessionMessageStats(sessionId: string): {
    messageCount: number
    lastRole: string | null
    lastPreview: string | null
  }
  readSessionMessages?(sessionId: string): Promise<ChatMessage[]> | ChatMessage[]
  getCachedEngineModels(engine: EngineId): ModelOption[]
  getTurnSecurityContext(sessionId: string): HostMcpTurnSecurityContext
  resolveProjectDefaultMode?(projectId: string): UnifiedMode
  listWorktrees?(
    projectId: string,
    options?: { includeStatus?: boolean }
  ): Promise<WorktreeInfo[]> | WorktreeInfo[]
  createSession(input: {
    projectId: string
    groupId?: string | null
    title?: string
    engine?: EngineId
    model?: string | null
    mode?: UnifiedMode
    worktree?: SessionWorktreeBindingInput | null
  }): Session | Promise<Session>
  updateSession(
    id: string,
    patch: Partial<Pick<Session, 'title' | 'groupId' | 'pinned' | 'tags' | 'archivedAt'>>
  ): Session
  startPromptAsync(
    input: {
      sessionId: string
      text: string
      mode?: UnifiedMode
      model?: string | null
    },
    opts?: {
      isRemoteTriggered?: boolean
      forceApproval?: boolean
      allowRemoteTurbo?: boolean
      remoteDeviceId?: string
    }
  ): Promise<void>
  notifySessionWorkspaceMeta(session: Session): void
}

const LOOPBACK = '127.0.0.1'
const MAX_BODY_BYTES = 1024 * 1024 // 1 MiB
const MAX_TITLE_CHARS = 200
const MAX_PROMPT_CHARS = 200_000
const MAX_TAGS = 10
const MAX_TAG_CHARS = 40
const CREATE_RATE_WINDOW_MS = 60_000
const CREATE_RATE_LIMIT = 10
const MCP_SESSION_ROUTE_PREFIX = '/mcp/sessions/'
const PROTOCOL_VERSION = '2025-03-26'

export const PATCHBAY_HOST_SYSTEM_INSTRUCTION = [
  '[Patchbay Host Bridge]',
  'You are running inside Patchbay (a local multi-agent desktop workbench), NOT Antigravity Desktop.',
  '- Do NOT call `http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/*` (unavailable in CLI/ACP host mode and returns 404).',
  '- To create, list, inspect, or organize independent top-level sessions in Patchbay from chat, ALWAYS use the mounted `patchbay` MCP server tools:',
  '  - `create_session`: create a new independent top-level Patchbay session (defaults to the current project; supports optional `worktree` for isolated Git worktrees) and optionally submit an initial `prompt` immediately (starts asynchronously in the background).',
  '  - `list_sessions`: list sessions in the current project or across all projects.',
  '  - `get_session`: inspect a session\'s metadata and live run state (defaults to the current session).',
  '  - `get_session_messages`: read paginated or keyword-filtered dialogue messages from a session (for deep-reading omitted/truncated turns of referenced sessions).',
  '  - `update_session`: update a session\'s title, pinned state, tags, groupId, or archived state.',
  '  - `list_projects`: list available Patchbay projects to locate a `projectId`.',
  '  - `list_worktrees`: list Git worktrees and their bound sessions for a Git project (read-only; worktree deletion is only available in the Patchbay desktop UI).',
  '- Keep using in-turn subagent tools (`invoke_subagent`) for subagents inside the current turn; use `patchbay` `create_session` when the user wants a separate top-level session.',
  '- When citing an existing workspace file in Markdown, prefer an explicit Markdown link using its exact workspace-relative path with forward slashes, the filename as label, and `#L10-L20` when referencing lines (e.g. `[foo.ts](src/utils/foo.ts#L10)`). If the exact path is unknown, use plain text or inline code without inventing a path.'
].join('\n')

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: unknown
}

function isLoopbackAddress(addr: string | undefined | null): boolean {
  if (!addr) return false
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

function safeTokenEqual(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(provided, 'utf8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

function extractPromptText(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (Array.isArray(raw)) {
    const parts: string[] = []
    for (const item of raw) {
      if (typeof item === 'string') {
        if (item.trim()) parts.push(item.trim())
        continue
      }
      const rec = asRecord(item)
      if (typeof rec.text === 'string' && rec.text.trim()) {
        parts.push(rec.text.trim())
      }
    }
    const joined = parts.join('\n').trim()
    return joined.length > 0 ? joined : null
  }
  return null
}

function sanitizeTags(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const result: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim().slice(0, MAX_TAG_CHARS)
    if (!trimmed || trimmed === SIDE_CHAT_INTERNAL_TAG || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
    if (result.length >= MAX_TAGS) break
  }
  return result
}

export function resolveTierAliasModel(
  rawModel: string | null | undefined,
  engine: EngineId,
  cachedModels: readonly ModelOption[]
): string | undefined {
  const normalized = normalizeModelId(rawModel)
  if (!normalized) return undefined
  if (engine !== 'agy') return normalized

  const lower = normalized.toLowerCase()
  if (lower !== 'flash' && lower !== 'flash_lite' && lower !== 'pro') {
    return normalized
  }

  if (cachedModels.length === 0) {
    // Do not forward unverified tier aliases to `agy acp session/set_model`; fall back to defaults.
    return undefined
  }

  const matchBy = (pred: (m: ModelOption) => boolean): string | undefined =>
    cachedModels.find(pred)?.id

  if (lower === 'flash_lite') {
    return (
      matchBy((m) => /flash[-_\s]?lite|\blite\b/i.test(`${m.id} ${m.label}`)) ??
      matchBy((m) => /hydrogen/i.test(`${m.id} ${m.label}`)) ??
      matchBy((m) => /helium|flash/i.test(`${m.id} ${m.label}`))
    )
  }
  if (lower === 'flash') {
    return (
      matchBy((m) => /helium.*\bhigh\b/i.test(`${m.id} ${m.label}`)) ??
      matchBy((m) => /helium/i.test(`${m.id} ${m.label}`)) ??
      matchBy((m) => /hydrogen.*\bhigh\b|flash(?!.*lite)/i.test(`${m.id} ${m.label}`)) ??
      matchBy((m) => /hydrogen|flash/i.test(`${m.id} ${m.label}`))
    )
  }
  // 'pro'
  return (
    matchBy((m) => /neon.*\bhigh\b|\bpro\b/i.test(`${m.id} ${m.label}`)) ??
    matchBy((m) => /neon|\bpro\b/i.test(`${m.id} ${m.label}`))
  )
}

function parseCreateSessionWorktreeArg(raw: unknown): SessionWorktreeBindingInput | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid worktree parameter: expected an object.')
  }
  const rec = raw as Record<string, unknown>
  if (rec.mode === 'create') {
    const allowed = new Set(['mode', 'branch', 'baseRef'])
    for (const key of Object.keys(rec)) {
      if (!allowed.has(key)) {
        throw new Error(`Unsupported worktree property for mode "create": ${key}`)
      }
    }
    let branch: string | undefined
    if (rec.branch !== undefined && rec.branch !== null) {
      if (typeof rec.branch !== 'string') {
        throw new Error('Invalid worktree.branch: expected a string.')
      }
      const trimmed = rec.branch.trim()
      if (trimmed.length > 200 || /[\x00-\x1f\x7f]/.test(trimmed)) {
        throw new Error('Invalid worktree.branch: contains illegal characters or exceeds length limit.')
      }
      if (trimmed) branch = trimmed
    }
    let baseRef: string | undefined
    if (rec.baseRef !== undefined && rec.baseRef !== null) {
      if (typeof rec.baseRef !== 'string') {
        throw new Error('Invalid worktree.baseRef: expected a string.')
      }
      const trimmed = rec.baseRef.trim()
      if (trimmed.length > 200 || /[\x00-\x1f\x7f]/.test(trimmed)) {
        throw new Error('Invalid worktree.baseRef: contains illegal characters or exceeds length limit.')
      }
      if (trimmed) baseRef = trimmed
    }
    return {
      mode: 'create',
      ...(branch !== undefined ? { branch } : {}),
      ...(baseRef !== undefined ? { baseRef } : {}),
      enforceLimit: true
    }
  }
  if (rec.mode === 'existing') {
    const allowed = new Set(['mode', 'worktreePath'])
    for (const key of Object.keys(rec)) {
      if (!allowed.has(key)) {
        throw new Error(`Unsupported worktree property for mode "existing": ${key}`)
      }
    }
    if (typeof rec.worktreePath !== 'string' || !rec.worktreePath.trim()) {
      throw new Error('Invalid worktree.worktreePath: expected a non-empty string.')
    }
    const worktreePath = rec.worktreePath.trim()
    if (worktreePath.length > 1024 || /[\x00-\x1f\x7f]/.test(worktreePath)) {
      throw new Error('Invalid worktree.worktreePath: contains illegal characters or exceeds length limit.')
    }
    return { mode: 'existing', worktreePath }
  }
  throw new Error('Invalid worktree.mode: expected "create" or "existing".')
}

function formatSessionSummary(session: Session, projectName?: string) {
  return {
    id: session.id,
    projectId: session.projectId,
    ...(projectName !== undefined ? { projectName } : {}),
    groupId: session.groupId,
    title: session.title,
    engine: session.engine,
    model: session.model,
    mode: session.mode,
    status: session.status,
    pinned: session.pinned,
    tags: session.tags.filter((t) => t !== SIDE_CHAT_INTERNAL_TAG),
    archived: session.archivedAt !== null,
    archivedAt: session.archivedAt,
    ...(session.worktreePath ? { worktreePath: session.worktreePath } : {}),
    ...(session.worktreeBranch ? { worktreeBranch: session.worktreeBranch } : {}),
    ...(session.worktreeBaseRef ? { worktreeBaseRef: session.worktreeBaseRef } : {}),
    createdAt: session.createdAt,
    lastActiveAt: session.lastActiveAt
  }
}

const MCP_TOOL_DEFINITIONS = [
  {
    name: 'create_session',
    title: 'Create Patchbay Session',
    description:
      'Create a new independent top-level session in Patchbay and optionally submit an initial prompt immediately (runs asynchronously in the background). Defaults to the calling session\'s project, engine, model, and mode.',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Optional user-visible session title. Auto-derived from prompt when omitted.'
        },
        prompt: {
          description:
            'Optional initial prompt to send immediately after creation. Accepts either a string or an array of { "text": "..." } items.',
          oneOf: [
            { type: 'string' },
            {
              type: 'array',
              items: {
                type: 'object',
                properties: { text: { type: 'string' } },
                required: ['text']
              }
            }
          ]
        },
        projectId: {
          type: 'string',
          description: 'Optional target Patchbay project ID. Defaults to the current session\'s project.'
        },
        engine: {
          type: 'string',
          enum: ['agy', 'codex'],
          description: 'Optional agent engine ("agy" or "codex"). Defaults to the project default.'
        },
        model: {
          type: 'string',
          description:
            'Optional model ID (or "flash_lite" / "flash" / "pro" alias for agy). Defaults to the project default.'
        },
        mode: {
          type: 'string',
          enum: ['read-only', 'approve-edits', 'auto', 'turbo'],
          description:
            'Optional permission mode. Defaults to the project default. Cannot escalate to "turbo" unless the calling session is already in "turbo" mode.'
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional tags to attach to the new session.'
        },
        groupId: {
          type: 'string',
          description: 'Optional session group ID within the target project.'
        },
        worktree: {
          description:
            'Optional Git worktree binding (Git projects only). Use { "mode": "create", "branch"?: string, "baseRef"?: string } to create a new isolated worktree (enforcing the per-project managed limit), or { "mode": "existing", "worktreePath": string } to attach to an existing registered worktree.',
          oneOf: [
            {
              type: 'object',
              properties: {
                mode: { type: 'string', const: 'create' },
                branch: {
                  type: 'string',
                  description:
                    'Optional new branch name. Auto-generated (wt/<slug>-<4hex>) when omitted.'
                },
                baseRef: {
                  type: 'string',
                  description: 'Optional base git ref to branch from (defaults to HEAD).'
                }
              },
              required: ['mode'],
              additionalProperties: false
            },
            {
              type: 'object',
              properties: {
                mode: { type: 'string', const: 'existing' },
                worktreePath: {
                  type: 'string',
                  description:
                    'Absolute path of an existing registered worktree (obtained from list_worktrees).'
                }
              },
              required: ['mode', 'worktreePath'],
              additionalProperties: false
            }
          ]
        }
      },
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false
    }
  },
  {
    name: 'list_sessions',
    title: 'List Patchbay Sessions',
    description:
      'List visible top-level Patchbay sessions (most recently active first). Defaults to the current project unless projectId or allProjects is specified.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'string',
          description: 'Filter sessions to a specific project ID.'
        },
        allProjects: {
          type: 'boolean',
          description: 'If true, list sessions across all Patchbay projects.'
        },
        includeArchived: {
          type: 'boolean',
          description: 'If true, include archived sessions (default false).'
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Only return sessions containing all listed tags.'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Maximum number of sessions to return (default 20, max 100).'
        }
      },
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'get_session',
    title: 'Get Patchbay Session',
    description:
      'Read metadata, live run state, pending approvals count, and message summary for a Patchbay session. Defaults to the calling session when sessionId is omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Target Patchbay session ID (defaults to current session).'
        }
      },
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'get_session_messages',
    title: 'Get Patchbay Session Messages',
    description:
      'Read canonical dialogue messages (user, assistant, checkpoint) from a Patchbay session with 0-based offset/limit pagination or keyword search. Use this to inspect omitted or truncated turns of referenced sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Target Patchbay session ID (defaults to current session).'
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: '0-based message offset (matches <omitted_turns_index> offsets, default 0).'
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MCP_MESSAGES_MAX_LIMIT,
          description: `Maximum number of messages to return (default ${MCP_MESSAGES_DEFAULT_LIMIT}, max ${MCP_MESSAGES_MAX_LIMIT}).`
        },
        query: {
          type: 'string',
          description: 'Optional case-insensitive space-separated AND keywords to filter matching messages.'
        },
        includeToolSummaries: {
          type: 'boolean',
          description: 'If true, include compact tool call names, args, and output previews (default false).'
        },
        maxCharsPerMessage: {
          type: 'integer',
          minimum: 200,
          maximum: MCP_MESSAGES_MAX_CHARS,
          description: `Maximum characters per message body (default ${MCP_MESSAGES_DEFAULT_MAX_CHARS}, max ${MCP_MESSAGES_MAX_CHARS}).`
        }
      },
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'update_session',
    title: 'Update Patchbay Session',
    description:
      'Update user-editable metadata on a Patchbay session (title, pinned, archived, tags, or groupId). Defaults to the calling session when sessionId is omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'Target Patchbay session ID (defaults to current session).'
        },
        title: { type: 'string', description: 'New session title.' },
        pinned: { type: 'boolean', description: 'Pin or unpin the session.' },
        archived: { type: 'boolean', description: 'Archive (true) or restore (false) the session.' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Replace visible tags on the session.'
        },
        groupId: {
          type: ['string', 'null'],
          description: 'Session group ID within the session\'s project, or empty string / null to clear.'
        }
      },
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'list_projects',
    title: 'List Patchbay Projects',
    description: 'List all projects configured in Patchbay along with their default engine and mode.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  },
  {
    name: 'list_worktrees',
    title: 'List Git Worktrees',
    description:
      'List Git worktrees (main repository and linked worktrees) for a Patchbay Git project, including branch, status, and bound Patchbay session IDs. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: {
          type: 'string',
          description: 'Optional target Patchbay project ID. Defaults to the current session\'s project.'
        },
        includeStatus: {
          type: 'boolean',
          description:
            'Whether to inspect dirty file count, ahead/behind counts, and merge status for each worktree (default true).'
        }
      },
      additionalProperties: false
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false
    }
  }
] as const

export const DEFAULT_HOST_MCP_START_TIMEOUT_MS = 5_000

export interface PatchbayHostMcpServerOptions {
  now?: () => number
  startTimeoutMs?: number
  createServer?: (
    listener: (req: http.IncomingMessage, res: http.ServerResponse) => void
  ) => http.Server
}

/**
 * Pure Node.js loopback Streamable HTTP MCP server exposing Patchbay session management
 * tools to embedded `agy acp` and `codex app-server` sessions (Invariant #10: zero Electron imports).
 */
export class PatchbayHostMcpServer {
  private server: http.Server | null = null
  private starting: Promise<number> | null = null
  private stopped = false
  private readonly now: () => number
  private readonly startTimeoutMs: number
  private readonly createServerFn: (
    listener: (req: http.IncomingMessage, res: http.ServerResponse) => void
  ) => http.Server
  private readonly tokensBySession = new Map<string, string>()
  private readonly createTimestampsBySession = new Map<string, number[]>()

  constructor(
    private readonly core: PatchbayHostMcpCore,
    nowOrOptions?: (() => number) | PatchbayHostMcpServerOptions
  ) {
    if (typeof nowOrOptions === 'function') {
      this.now = nowOrOptions
      this.startTimeoutMs = DEFAULT_HOST_MCP_START_TIMEOUT_MS
      this.createServerFn = (listener) => http.createServer(listener)
    } else {
      this.now = nowOrOptions?.now ?? (() => Date.now())
      this.startTimeoutMs =
        typeof nowOrOptions?.startTimeoutMs === 'number' &&
        Number.isFinite(nowOrOptions.startTimeoutMs) &&
        nowOrOptions.startTimeoutMs > 0
          ? nowOrOptions.startTimeoutMs
          : DEFAULT_HOST_MCP_START_TIMEOUT_MS
      this.createServerFn = nowOrOptions?.createServer ?? ((listener) => http.createServer(listener))
    }
  }

  getPort(): number | null {
    const addr = this.server?.address()
    return addr && typeof addr === 'object' ? addr.port : null
  }

  async ensureStarted(timeoutMs?: number): Promise<number> {
    if (this.stopped) throw new Error('PatchbayHostMcpServer has been stopped')
    const existingPort = this.getPort()
    if (existingPort !== null) return existingPort
    if (this.starting) return this.starting

    const effectiveTimeoutMs =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : this.startTimeoutMs

    const server = this.createServerFn((req, res) => {
      void this.handleHttp(req, res).catch((err) => {
        if (!res.headersSent) {
          this.sendJson(res, 500, {
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : 'Internal server error'
            }
          })
        } else {
          res.destroy()
        }
      })
    })
    this.server = server

    this.starting = new Promise<number>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        server.removeListener('error', onError)
        try {
          server.close()
        } catch {
          // ignore close errors during startup timeout
        }
        reject(new Error(`PatchbayHostMcpServer startup timed out after ${effectiveTimeoutMs}ms`))
      }, effectiveTimeoutMs)
      timer.unref?.()

      const onError = (err: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(err)
      }

      server.once('error', onError)
      server.listen(0, LOOPBACK, () => {
        if (settled) {
          try {
            server.close()
          } catch {
            // ignore late close after timeout
          }
          return
        }
        settled = true
        clearTimeout(timer)
        server.removeListener('error', onError)
        server.unref?.()
        const port = this.getPort()
        if (this.stopped || this.server !== server || port === null) {
          try {
            server.close()
          } catch {
            // ignore close errors during cancelled startup
          }
          reject(new Error('PatchbayHostMcpServer startup cancelled'))
          return
        }
        resolve(port)
      })
    })

    try {
      return await this.starting
    } catch (err) {
      if (this.server === server) {
        this.server = null
        try {
          server.close()
        } catch {
          // ignore close errors during failed start
        }
      }
      throw err
    } finally {
      this.starting = null
    }
  }

  async issueSessionEndpoint(
    sessionId: string,
    timeoutMs?: number
  ): Promise<HostMcpEndpoint | null> {
    if (this.stopped || !sessionId) return null
    const port = await this.ensureStarted(timeoutMs)
    const token = crypto.randomBytes(32).toString('base64url')
    this.tokensBySession.set(sessionId, token)
    const url = `http://${LOOPBACK}:${port}${MCP_SESSION_ROUTE_PREFIX}${encodeURIComponent(sessionId)}`
    return {
      serverName: PATCHBAY_HOST_MCP_SERVER_NAME,
      url,
      token,
      headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
      systemInstruction: PATCHBAY_HOST_SYSTEM_INSTRUCTION
    }
  }

  revokeSessionEndpoint(sessionId: string): void {
    this.tokensBySession.delete(sessionId)
    this.createTimestampsBySession.delete(sessionId)
  }

  revokeAllSessionEndpoints(): void {
    this.tokensBySession.clear()
    this.createTimestampsBySession.clear()
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.tokensBySession.clear()
    this.createTimestampsBySession.clear()
    const srv = this.server
    this.server = null
    if (!srv) return
    await new Promise<void>((resolve) => {
      try {
        srv.close(() => resolve())
        srv.closeAllConnections?.()
      } catch {
        resolve()
      }
    })
  }

  forceStopSync(): void {
    this.stopped = true
    this.tokensBySession.clear()
    this.createTimestampsBySession.clear()
    const srv = this.server
    this.server = null
    if (!srv) return
    try {
      srv.close()
      srv.closeAllConnections?.()
    } catch {
      // ignore emergency cleanup errors
    }
  }

  private sendJson(
    res: http.ServerResponse,
    status: number,
    body: unknown,
    extraHeaders?: Record<string, string>
  ): void {
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...extraHeaders
    })
    res.end(JSON.stringify(body))
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // Belt-and-suspenders loopback + Origin isolation (block browser cross-origin / DNS-rebinding requests)
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      this.sendJson(res, 403, { error: 'Forbidden' })
      return
    }
    if (req.headers.origin !== undefined) {
      this.sendJson(res, 403, { error: 'Browser origins are not allowed' })
      return
    }

    const rawUrl = req.url ?? ''
    const pathname = rawUrl.split('?')[0]
    if (!pathname.startsWith(MCP_SESSION_ROUTE_PREFIX)) {
      this.sendJson(res, 404, { error: 'Not Found' })
      return
    }

    let callingSessionId: string
    try {
      callingSessionId = decodeURIComponent(pathname.slice(MCP_SESSION_ROUTE_PREFIX.length))
    } catch {
      this.sendJson(res, 400, { error: 'Bad Request' })
      return
    }
    if (!callingSessionId || callingSessionId.includes('/')) {
      this.sendJson(res, 404, { error: 'Not Found' })
      return
    }

    const expectedToken = this.tokensBySession.get(callingSessionId)
    const authHeader = req.headers.authorization ?? ''
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader)
    if (!expectedToken || !bearerMatch || !safeTokenEqual(expectedToken, bearerMatch[1])) {
      this.sendJson(res, 401, { error: 'Unauthorized' })
      return
    }

    if (req.method === 'GET') {
      res.writeHead(405, { Allow: 'POST, DELETE', 'Cache-Control': 'no-store' })
      res.end()
      return
    }
    if (req.method === 'DELETE') {
      res.writeHead(204, { 'Cache-Control': 'no-store' })
      res.end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST, DELETE', 'Cache-Control': 'no-store' })
      res.end()
      return
    }

    const chunks: Buffer[] = []
    let totalBytes = 0
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      totalBytes += buf.length
      if (totalBytes > MAX_BODY_BYTES) {
        res.setHeader('Connection', 'close')
        this.sendJson(res, 413, { error: 'Payload Too Large' })
        req.destroy()
        return
      }
      chunks.push(buf)
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      this.sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' }
      })
      return
    }

    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' }
      })
      return
    }

    const rpc = parsed as JsonRpcRequest
    const mcpSessionHeaders = { 'Mcp-Session-Id': `patchbay-${callingSessionId}` }

    // JSON-RPC notifications have no `id` -> Streamable HTTP requires 202 Accepted
    if (rpc.id === undefined) {
      res.writeHead(202, { 'Cache-Control': 'no-store', ...mcpSessionHeaders })
      res.end()
      return
    }

    const method = typeof rpc.method === 'string' ? rpc.method : ''
    try {
      const result = await this.dispatchJsonRpc(callingSessionId, method, rpc.params)
      this.sendJson(res, 200, { jsonrpc: '2.0', id: rpc.id, result }, mcpSessionHeaders)
    } catch (err) {
      const code =
        err instanceof RpcMethodNotFoundError
          ? -32601
          : err instanceof RpcInvalidParamsError
            ? -32602
            : -32603
      this.sendJson(
        res,
        200,
        {
          jsonrpc: '2.0',
          id: rpc.id,
          error: {
            code,
            message: err instanceof Error ? err.message : String(err)
          }
        },
        mcpSessionHeaders
      )
    }
  }

  private async dispatchJsonRpc(
    callingSessionId: string,
    method: string,
    rawParams: unknown
  ): Promise<unknown> {
    switch (method) {
      case 'server/discover':
      case 'initialize': {
        const params = asRecord(rawParams)
        const requestedVersion =
          typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
            ? params.protocolVersion.trim()
            : PROTOCOL_VERSION
        return {
          protocolVersion: requestedVersion,
          capabilities: {
            tools: { listChanged: false }
          },
          serverInfo: {
            name: PATCHBAY_HOST_MCP_SERVER_NAME,
            title: 'Patchbay Host',
            version: '1.0.0'
          },
          instructions: PATCHBAY_HOST_SYSTEM_INSTRUCTION
        }
      }
      case 'ping':
        return {}
      case 'tools/list':
        return { tools: MCP_TOOL_DEFINITIONS }
      case 'resources/list':
        return { resources: [] }
      case 'resources/templates/list':
        return { resourceTemplates: [] }
      case 'prompts/list':
        return { prompts: [] }
      case 'tools/call': {
        const params = asRecord(rawParams)
        const toolName = typeof params.name === 'string' ? params.name.trim() : ''
        if (!toolName) {
          throw new RpcInvalidParamsError('Missing required tool name')
        }
        const args = asRecord(params.arguments)
        try {
          const payload = await this.executeTool(callingSessionId, toolName, args)
          return {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
            isError: false
          }
        } catch (err) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  { ok: false, error: err instanceof Error ? err.message : String(err) },
                  null,
                  2
                )
              }
            ],
            isError: true
          }
        }
      }
      default:
        throw new RpcMethodNotFoundError(`Method not found: ${method}`)
    }
  }

  private async executeTool(
    callingSessionId: string,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    switch (toolName) {
      case 'create_session':
        return this.handleCreateSession(callingSessionId, args)
      case 'list_sessions':
        return this.handleListSessions(callingSessionId, args)
      case 'get_session':
        return this.handleGetSession(callingSessionId, args)
      case 'get_session_messages':
        return this.handleGetSessionMessages(callingSessionId, args)
      case 'update_session':
        return this.handleUpdateSession(callingSessionId, args)
      case 'list_projects':
        return this.handleListProjects(callingSessionId)
      case 'list_worktrees':
        return this.handleListWorktrees(callingSessionId, args)
      default:
        throw new Error(`Unknown Patchbay tool: ${toolName}`)
    }
  }

  private enforceCreateRateLimit(callingSessionId: string): void {
    const now = this.now()
    const cutoff = now - CREATE_RATE_WINDOW_MS
    const recent = (this.createTimestampsBySession.get(callingSessionId) ?? []).filter(
      (ts) => ts >= cutoff
    )
    if (recent.length >= CREATE_RATE_LIMIT) {
      throw new Error(
        `创建会话过于频繁（单会话每分钟上限 ${CREATE_RATE_LIMIT} 个），请稍后再试。`
      )
    }
    recent.push(now)
    this.createTimestampsBySession.set(callingSessionId, recent)
  }

  private async handleCreateSession(
    callingSessionId: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    const callingSession = this.core.getSession(callingSessionId)
    if (!callingSession) {
      throw new Error(`Calling session not found: ${callingSessionId}`)
    }

    const targetProjectId =
      typeof args.projectId === 'string' && args.projectId.trim()
        ? args.projectId.trim()
        : callingSession.projectId
    const targetProject = this.core.getProject(targetProjectId)
    if (!targetProject) {
      throw new Error(`Project not found: ${targetProjectId}`)
    }

    let groupId: string | null | undefined = undefined
    if (typeof args.groupId === 'string' && args.groupId.trim()) {
      const requestedGroupId = args.groupId.trim()
      const ws = this.core.getWorkspace()
      const targetGroup = ws.sessionGroups.find(
        (g) => g.id === requestedGroupId && g.projectId === targetProject.id
      )
      if (!targetGroup) {
        throw new Error(`Session group not found in project: ${requestedGroupId}`)
      }
      if (targetGroup.archivedAt !== null) {
        throw new Error(`Session group is archived and cannot accept new sessions: ${requestedGroupId}`)
      }
      groupId = requestedGroupId
    }

    let engine: EngineId | undefined = undefined
    if (args.engine !== undefined && args.engine !== null && args.engine !== '') {
      if (args.engine !== 'agy' && args.engine !== 'codex') {
        throw new Error(`Unsupported engine: ${String(args.engine)} (expected "agy" or "codex")`)
      }
      engine = args.engine
    }

    const title =
      typeof args.title === 'string' && args.title.trim()
        ? args.title.trim().slice(0, MAX_TITLE_CHARS)
        : undefined

    const promptText = extractPromptText(args.prompt)
    if (promptText && promptText.length > MAX_PROMPT_CHARS) {
      throw new Error(`Prompt exceeds maximum length (${MAX_PROMPT_CHARS} characters).`)
    }

    const tags = sanitizeTags(args.tags)
    const worktree = parseCreateSessionWorktreeArg(args.worktree)

    // Security guardrails on permission mode:
    // 1. Strict privilege ordering: read-only (0) < approve-edits (1) < auto (2) < turbo (3).
    // 2. read-only sessions are forbidden from calling mutating session tools (create_session).
    // 3. Remote-triggered turns with forceApproval cannot spawn auto/turbo sessions.
    // 4. approve-edits sessions cannot escalate to auto/turbo; non-turbo sessions cannot escalate to turbo.
    if (callingSession.mode === 'read-only') {
      throw new Error('只读模式会话禁止通过宿主 MCP 创建或启动新会话（仅允许只读查询工具）。')
    }

    if (worktree && targetProject.vcsType !== 'git') {
      throw new Error(
        `当前项目「${targetProject.name}」的 VCS 类型为「${targetProject.vcsType}」，仅 Git 仓库支持 Worktree（WORKTREE_UNSUPPORTED_VCS）。`
      )
    }

    const security = this.core.getTurnSecurityContext(callingSessionId)
    if (worktree && security.isRemoteTriggered && security.allowRemoteWorktree !== true) {
      throw new Error('主机远端策略未开启「允许远端托管 Worktree」，禁止通过宿主 MCP 创建或绑定 Worktree。')
    }
    let requestedMode = normalizeNullableUnifiedMode(args.mode) ?? undefined
    if (args.mode !== undefined && args.mode !== null && args.mode !== '' && !requestedMode) {
      throw new Error(`Unsupported mode: ${String(args.mode)}`)
    }

    let modeClampedReason: string | undefined
    const resolvedDefaultMode =
      this.core.resolveProjectDefaultMode?.(targetProject.id) ??
      targetProject.defaultMode ??
      'approve-edits'
    const effectiveCandidate = requestedMode ?? resolvedDefaultMode
    if (security.forceApproval) {
      if (effectiveCandidate === 'auto' || effectiveCandidate === 'turbo') {
        requestedMode = 'approve-edits'
        modeClampedReason = '远端受控策略已将新会话权限钳制为 approve-edits。'
      }
    } else if (
      callingSession.mode === 'approve-edits' &&
      (effectiveCandidate === 'auto' || effectiveCandidate === 'turbo')
    ) {
      requestedMode = 'approve-edits'
      modeClampedReason =
        '为防止权限提升，审批模式会话不可创建 auto 或 turbo 会话，已降级为 approve-edits。'
    } else if (effectiveCandidate === 'turbo' && callingSession.mode !== 'turbo') {
      requestedMode = 'approve-edits'
      modeClampedReason = '为防止权限提升，非完全权限会话不可创建 turbo 会话，已降级为 approve-edits。'
    } else if (
      effectiveCandidate === 'turbo' &&
      security.isRemoteTriggered &&
      security.allowRemoteTurbo !== true
    ) {
      requestedMode = 'auto'
      modeClampedReason = '主机未授权远端完全权限（turbo），新会话已钳制为 auto。'
    }

    const effectiveEngineForModel: EngineId = engine ?? targetProject.defaultEngine ?? callingSession.engine
    const resolvedModel =
      typeof args.model === 'string' && args.model.trim()
        ? resolveTierAliasModel(
            args.model,
            effectiveEngineForModel,
            this.core.getCachedEngineModels(effectiveEngineForModel)
          )
        : undefined

    this.enforceCreateRateLimit(callingSessionId)

    let created = await this.core.createSession({
      projectId: targetProject.id,
      ...(groupId !== undefined ? { groupId } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(engine !== undefined ? { engine } : {}),
      ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
      ...(requestedMode !== undefined ? { mode: requestedMode } : {}),
      ...(worktree !== undefined ? { worktree } : {})
    })

    if (tags && tags.length > 0) {
      created = this.core.updateSession(created.id, { tags })
    }

    // Notify all windows & remote clients so the new session appears in the sidebar immediately
    this.core.notifySessionWorkspaceMeta(created)

    let promptSubmitted = false
    let promptError: string | undefined
    if (promptText) {
      try {
        await this.core.startPromptAsync(
          {
            sessionId: created.id,
            text: promptText,
            mode: created.mode,
            model: created.model
          },
          security.isRemoteTriggered || security.forceApproval
            ? {
                isRemoteTriggered: security.isRemoteTriggered,
                forceApproval: security.forceApproval,
                allowRemoteTurbo: security.allowRemoteTurbo === true,
                ...(security.remoteDeviceId ? { remoteDeviceId: security.remoteDeviceId } : {})
              }
            : undefined
        )
        promptSubmitted = true
        created = this.core.getSession(created.id) ?? created
      } catch (err) {
        promptError = err instanceof Error ? err.message : String(err)
      }
    }

    return {
      ok: true,
      session: formatSessionSummary(created, targetProject.name),
      promptSubmitted,
      ...(promptError ? { promptError } : {}),
      ...(modeClampedReason ? { warning: modeClampedReason } : {})
    }
  }

  private handleListSessions(
    callingSessionId: string,
    args: Record<string, unknown>
  ): unknown {
    const callingSession = this.core.getSession(callingSessionId)
    if (!callingSession) {
      throw new Error(`Calling session not found: ${callingSessionId}`)
    }
    const ws = this.core.getWorkspace()
    const projectMap = new Map(ws.projects.map((p) => [p.id, p]))
    const allProjects = args.allProjects === true
    const filterProjectId =
      typeof args.projectId === 'string' && args.projectId.trim()
        ? args.projectId.trim()
        : allProjects
          ? null
          : callingSession.projectId
    const includeArchived = args.includeArchived === true
    const requiredTags = sanitizeTags(args.tags) ?? []
    const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 20
    const limit = Math.max(1, Math.min(100, rawLimit))

    const filtered = ws.sessions
      .filter((s) => !s.tags.includes(SIDE_CHAT_INTERNAL_TAG))
      .filter((s) => (filterProjectId ? s.projectId === filterProjectId : true))
      .filter((s) => (includeArchived ? true : s.archivedAt === null))
      .filter((s) => requiredTags.every((tag) => s.tags.includes(tag)))
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)

    return {
      ok: true,
      currentSessionId: callingSession.id,
      currentProjectId: callingSession.projectId,
      total: filtered.length,
      sessions: filtered
        .slice(0, limit)
        .map((s) => formatSessionSummary(s, projectMap.get(s.projectId)?.name))
    }
  }

  private handleGetSession(
    callingSessionId: string,
    args: Record<string, unknown>
  ): unknown {
    const targetId =
      typeof args.sessionId === 'string' && args.sessionId.trim()
        ? args.sessionId.trim()
        : callingSessionId
    const session = this.core.getSession(targetId)
    if (!session || session.tags.includes(SIDE_CHAT_INTERNAL_TAG)) {
      throw new Error(`Session not found: ${targetId}`)
    }
    const project = this.core.getProject(session.projectId)
    const runtime = this.core.getSessionRuntime(session.id)
    const stats = this.core.getSessionMessageStats(session.id)
    return {
      ok: true,
      session: formatSessionSummary(session, project?.name),
      runtime: {
        status: session.status,
        hasActiveTurn: this.core.hasActiveTurn(session.id),
        pendingApprovalCount: runtime.pendingApprovals.length,
        recoverableError: runtime.recoverableError?.message ?? null
      },
      messages: stats
    }
  }

  private async handleGetSessionMessages(
    callingSessionId: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    const targetId =
      typeof args.sessionId === 'string' && args.sessionId.trim()
        ? args.sessionId.trim()
        : callingSessionId
    const session = this.core.getSession(targetId)
    if (!session || session.tags.includes(SIDE_CHAT_INTERNAL_TAG)) {
      throw new Error(`Session not found: ${targetId}`)
    }
    const project = this.core.getProject(session.projectId)
    const rawMessages = this.core.readSessionMessages
      ? await this.core.readSessionMessages(session.id)
      : []
    const result = querySessionMessagesForMcp(rawMessages, {
      offset: typeof args.offset === 'number' ? args.offset : undefined,
      limit: typeof args.limit === 'number' ? args.limit : undefined,
      query: typeof args.query === 'string' ? args.query : undefined,
      includeToolSummaries: args.includeToolSummaries === true,
      maxCharsPerMessage:
        typeof args.maxCharsPerMessage === 'number' ? args.maxCharsPerMessage : undefined
    })
    return {
      ok: true,
      session: formatSessionSummary(session, project?.name),
      hasActiveTurn: this.core.hasActiveTurn(session.id),
      ...result
    }
  }

  private handleUpdateSession(
    callingSessionId: string,
    args: Record<string, unknown>
  ): unknown {
    const callingSession = this.core.getSession(callingSessionId)
    if (!callingSession) {
      throw new Error(`Calling session not found: ${callingSessionId}`)
    }
    if (callingSession.mode === 'read-only') {
      throw new Error('只读模式会话禁止通过宿主 MCP 修改会话元数据（仅允许只读查询工具）。')
    }

    const targetId =
      typeof args.sessionId === 'string' && args.sessionId.trim()
        ? args.sessionId.trim()
        : callingSessionId
    const existing = this.core.getSession(targetId)
    if (!existing || existing.tags.includes(SIDE_CHAT_INTERNAL_TAG)) {
      throw new Error(`Session not found: ${targetId}`)
    }

    const patch: Partial<Pick<Session, 'title' | 'groupId' | 'pinned' | 'tags' | 'archivedAt'>> = {}
    if (typeof args.title === 'string' && args.title.trim()) {
      patch.title = args.title.trim().slice(0, MAX_TITLE_CHARS)
    }
    if (typeof args.pinned === 'boolean') {
      patch.pinned = args.pinned
    }
    if (typeof args.archived === 'boolean') {
      patch.archivedAt = args.archived ? this.now() : null
    }
    if (args.tags !== undefined) {
      patch.tags = sanitizeTags(args.tags) ?? []
    }
    if (args.groupId !== undefined) {
      if (args.groupId === null || args.groupId === '') {
        patch.groupId = null
      } else if (typeof args.groupId === 'string' && args.groupId.trim()) {
        const nextGroupId = args.groupId.trim()
        const ws = this.core.getWorkspace()
        const exists = ws.sessionGroups.some(
          (g) => g.id === nextGroupId && g.projectId === existing.projectId
        )
        if (!exists) {
          throw new Error(`Session group not found in project: ${nextGroupId}`)
        }
        patch.groupId = nextGroupId
      }
    }

    const updated =
      Object.keys(patch).length > 0 ? this.core.updateSession(existing.id, patch) : existing
    if (Object.keys(patch).length > 0) {
      this.core.notifySessionWorkspaceMeta(updated)
    }
    const project = this.core.getProject(updated.projectId)
    return {
      ok: true,
      session: formatSessionSummary(updated, project?.name)
    }
  }

  private handleListProjects(callingSessionId: string): unknown {
    const callingSession = this.core.getSession(callingSessionId)
    const currentProjectId = callingSession?.projectId ?? null
    const ws = this.core.getWorkspace()
    return {
      ok: true,
      currentProjectId,
      projects: ws.projects.map((p) => ({
        id: p.id,
        name: p.name,
        rootPath: p.rootPath,
        vcsType: p.vcsType,
        defaultEngine: p.defaultEngine,
        defaultModel: p.defaultModel,
        defaultMode: p.defaultMode,
        isCurrentProject: p.id === currentProjectId
      }))
    }
  }

  private async handleListWorktrees(
    callingSessionId: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    const callingSession = this.core.getSession(callingSessionId)
    if (!callingSession) {
      throw new Error(`Calling session not found: ${callingSessionId}`)
    }
    const targetProjectId =
      typeof args.projectId === 'string' && args.projectId.trim()
        ? args.projectId.trim()
        : callingSession.projectId
    const targetProject = this.core.getProject(targetProjectId)
    if (!targetProject) {
      throw new Error(`Project not found: ${targetProjectId}`)
    }
    if (args.includeStatus !== undefined && typeof args.includeStatus !== 'boolean') {
      throw new Error('Invalid includeStatus parameter: expected a boolean.')
    }
    if (!this.core.listWorktrees) {
      throw new Error('Worktree listing is not available on this host.')
    }
    const includeStatus = args.includeStatus !== false
    const worktrees = await this.core.listWorktrees(targetProject.id, { includeStatus })
    const ws = this.core.getWorkspace()
    const mainWorktree = worktrees.find((w) => w.isMain && !w.bare)
    const mainKey = normalizeWorktreePathKey(mainWorktree?.path ?? targetProject.rootPath)
    const boundByKey = new Map<string, string[]>()
    for (const s of ws.sessions) {
      if (s.projectId !== targetProject.id || s.tags.includes(SIDE_CHAT_INTERNAL_TAG)) continue
      const key = s.worktreePath?.trim() ? normalizeWorktreePathKey(s.worktreePath) : mainKey
      if (!key) continue
      const list = boundByKey.get(key)
      if (list) list.push(s.id)
      else boundByKey.set(key, [s.id])
    }

    return {
      ok: true,
      projectId: targetProject.id,
      projectName: targetProject.name,
      vcsType: targetProject.vcsType,
      total: worktrees.length,
      linkedCount: worktrees.filter((w) => !w.isMain && !w.bare).length,
      worktrees: worktrees.map((w) => ({
        path: w.path,
        head: w.head,
        branch: w.branch,
        detached: w.detached,
        bare: w.bare,
        isMain: w.isMain,
        locked: w.locked,
        lockReason: w.lockReason,
        prunable: w.prunable,
        prunableReason: w.prunableReason,
        missing: w.missing,
        dirtyCount: w.dirtyCount,
        ahead: w.ahead,
        behind: w.behind,
        baseRef: w.baseRef,
        mergeStatus: w.mergeStatus,
        boundSessionIds: boundByKey.get(normalizeWorktreePathKey(w.path)) ?? []
      }))
    }
  }
}

class RpcMethodNotFoundError extends Error {}
class RpcInvalidParamsError extends Error {}
