import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { EngineId, ModelOption, UnifiedMode } from '@shared/events'
import { asRecord } from '@shared/runtimeGuards'
import { normalizeNullableUnifiedMode } from '@shared/sessionDefaults'
import type {
  EngineQuotaSnapshot,
  FileDiffSummary,
  HandoffFileMeta,
  Project,
  ProjectGroup,
  Session,
  SessionGroup
} from '@shared/types'
import { querySessionMessagesForMcp } from '../services/SessionReferenceService'
import { isPathInsideOrEqual, normalizeWorktreePathKey } from '../vcs/GitWorktreeService'
import {
  assertCanSteerTargetMode,
  clampPrivilegeMode,
  clampTargetSessionMode,
  extractPromptText,
  formatProjectGroupSummary,
  formatProjectSummary,
  formatSessionGroupSummary,
  formatSessionSummary,
  isAgyTierAlias,
  isLoopbackAddress,
  isSideChatSession,
  parseCreateSessionWorktreeArg,
  parseNonNegativeInt,
  resolveTierAliasModel,
  safeTokenEqual,
  sanitizeTags,
  validateBoundedName,
  validateHexColor,
  validateRegisterableProjectPath
} from './hostMcpHelpers'
import { MCP_TOOL_DEFINITIONS } from './hostMcpSchemas'
import {
  CREATE_RATE_LIMIT,
  CREATE_RATE_WINDOW_MS,
  DEFAULT_SEARCH_LIMIT,
  HOST_DISPATCH_RATE_LIMIT,
  HOST_PROJECT_CREATE_RATE_LIMIT,
  MAX_BATCH_PROJECT_ASSIGNMENTS,
  MAX_HANDOFF_CONTENT_CHARS,
  MAX_PROJECT_NAME_CHARS,
  MAX_PROMPT_CHARS,
  MAX_SEARCH_LIMIT,
  MAX_TITLE_CHARS,
  PATCHBAY_HOST_MCP_ALL_TOOLS,
  PATCHBAY_HOST_MCP_MUTATING_TOOLS,
  PATCHBAY_HOST_MCP_READ_ONLY_TOOLS,
  PATCHBAY_HOST_MCP_SERVER_NAME,
  PATCHBAY_HOST_MCP_TOKEN_ENV_VAR,
  PATCHBAY_HOST_SYSTEM_INSTRUCTION,
  PROJECT_CREATE_RATE_LIMIT,
  type HostMcpEndpoint,
  type HostMcpTurnSecurityContext,
  type PatchbayHostMcpCore
} from './hostMcpTypes'

export {
  HOST_DISPATCH_RATE_LIMIT,
  HOST_PROJECT_CREATE_RATE_LIMIT,
  MAX_HANDOFF_CONTENT_CHARS,
  PATCHBAY_HOST_MCP_ALL_TOOLS,
  PATCHBAY_HOST_MCP_MUTATING_TOOLS,
  PATCHBAY_HOST_MCP_READ_ONLY_TOOLS,
  PATCHBAY_HOST_MCP_SERVER_NAME,
  PATCHBAY_HOST_MCP_TOKEN_ENV_VAR,
  PATCHBAY_HOST_SYSTEM_INSTRUCTION,
  PROJECT_CREATE_RATE_LIMIT,
  resolveTierAliasModel,
  type HostMcpEndpoint,
  type HostMcpTurnSecurityContext,
  type PatchbayHostMcpCore
}

const LOOPBACK = '127.0.0.1'
const MAX_BODY_BYTES = 1024 * 1024 // 1 MiB
const MCP_SESSION_ROUTE_PREFIX = '/mcp/sessions/'
const PROTOCOL_VERSION = '2025-03-26'

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: unknown
}

export const DEFAULT_HOST_MCP_START_TIMEOUT_MS = 5_000

export interface PatchbayHostMcpServerOptions {
  now?: () => number
  startTimeoutMs?: number
  createServer?: (
    listener: (req: http.IncomingMessage, res: http.ServerResponse) => void
  ) => http.Server
}

/**
 * Pure Node.js loopback Streamable HTTP MCP server exposing Patchbay workspace,
 * session orchestration, review, and status tools to embedded `agy acp` and
 * `codex app-server` sessions (Invariant #10: zero Electron imports).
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
  private hostDispatchTimestamps: number[] = []
  private readonly projectCreateTimestampsBySession = new Map<string, number[]>()
  private hostProjectCreateTimestamps: number[] = []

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
      this.createServerFn =
        nowOrOptions?.createServer ?? ((listener) => http.createServer(listener))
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
    this.projectCreateTimestampsBySession.delete(sessionId)
  }

  revokeAllSessionEndpoints(): void {
    this.tokensBySession.clear()
    this.createTimestampsBySession.clear()
    this.hostDispatchTimestamps = []
    this.projectCreateTimestampsBySession.clear()
    this.hostProjectCreateTimestamps = []
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.tokensBySession.clear()
    this.createTimestampsBySession.clear()
    this.hostDispatchTimestamps = []
    this.projectCreateTimestampsBySession.clear()
    this.hostProjectCreateTimestamps = []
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
    this.hostDispatchTimestamps = []
    this.projectCreateTimestampsBySession.clear()
    this.hostProjectCreateTimestamps = []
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
            version: '1.1.0'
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
      case 'search_sessions':
        return this.handleSearchSessions(callingSessionId, args)
      case 'update_session':
        return this.handleUpdateSession(callingSessionId, args)
      case 'send_session_prompt':
        return this.handleSendSessionPrompt(callingSessionId, args)
      case 'fork_session':
        return this.handleForkSession(callingSessionId, args)
      case 'list_projects':
        return this.handleListProjects(callingSessionId)
      case 'create_project':
        return this.handleCreateProject(callingSessionId, args)
      case 'manage_project_groups':
        return this.handleManageProjectGroups(callingSessionId, args)
      case 'update_project':
        return this.handleUpdateProject(callingSessionId, args)
      case 'manage_session_groups':
        return this.handleManageSessionGroups(callingSessionId, args)
      case 'list_worktrees':
        return this.handleListWorktrees(callingSessionId, args)
      case 'get_session_review':
        return this.handleGetSessionReview(callingSessionId, args)
      case 'get_engine_status':
        return this.handleGetEngineStatus(callingSessionId, args)
      default:
        throw new Error(`Unknown Patchbay tool: ${toolName}`)
    }
  }

  private requireCallingSession(callingSessionId: string): Session {
    const callingSession = this.core.getSession(callingSessionId)
    if (!callingSession) {
      throw new Error(`Calling session not found: ${callingSessionId}`)
    }
    return callingSession
  }

  private requireMutableCaller(callingSessionId: string, actionLabel: string): Session {
    const callingSession = this.requireCallingSession(callingSessionId)
    if (callingSession.mode === 'read-only') {
      throw new Error(`只读模式会话禁止通过宿主 MCP ${actionLabel}（仅允许只读查询工具）。`)
    }
    return callingSession
  }

  private assertDispatchRateLimit(callingSessionId: string): {
    now: number
    recentSession: number[]
    recentHost: number[]
  } {
    const now = this.now()
    const cutoff = now - CREATE_RATE_WINDOW_MS
    const recentSession = (this.createTimestampsBySession.get(callingSessionId) ?? []).filter(
      (ts) => ts >= cutoff
    )
    if (recentSession.length >= CREATE_RATE_LIMIT) {
      throw new Error(
        `创建或派发会话过于频繁（单会话每分钟上限 ${CREATE_RATE_LIMIT} 次），请稍后再试。`
      )
    }
    const recentHost = this.hostDispatchTimestamps.filter((ts) => ts >= cutoff)
    if (recentHost.length >= HOST_DISPATCH_RATE_LIMIT) {
      throw new Error(
        `主机全局会话派发过于频繁（每分钟全局上限 ${HOST_DISPATCH_RATE_LIMIT} 次），请稍后再试。`
      )
    }
    return { now, recentSession, recentHost }
  }

  private enforceDispatchRateLimit(callingSessionId: string): void {
    const { now, recentSession, recentHost } = this.assertDispatchRateLimit(callingSessionId)
    recentSession.push(now)
    this.createTimestampsBySession.set(callingSessionId, recentSession)
    recentHost.push(now)
    this.hostDispatchTimestamps = recentHost
  }

  private enforceProjectCreateRateLimit(callingSessionId: string): void {
    const now = this.now()
    const cutoff = now - CREATE_RATE_WINDOW_MS
    const recentSession = (
      this.projectCreateTimestampsBySession.get(callingSessionId) ?? []
    ).filter((ts) => ts >= cutoff)
    if (recentSession.length >= PROJECT_CREATE_RATE_LIMIT) {
      throw new Error(
        `注册项目过于频繁（单会话每分钟上限 ${PROJECT_CREATE_RATE_LIMIT} 次），请稍后再试。`
      )
    }
    const recentHost = this.hostProjectCreateTimestamps.filter((ts) => ts >= cutoff)
    if (recentHost.length >= HOST_PROJECT_CREATE_RATE_LIMIT) {
      throw new Error(
        `主机全局注册项目过于频繁（每分钟全局上限 ${HOST_PROJECT_CREATE_RATE_LIMIT} 次），请稍后再试。`
      )
    }
    recentSession.push(now)
    this.projectCreateTimestampsBySession.set(callingSessionId, recentSession)
    recentHost.push(now)
    this.hostProjectCreateTimestamps = recentHost
  }

  private buildPromptSecurityOpts(security: HostMcpTurnSecurityContext) {
    return security.isRemoteTriggered || security.forceApproval
      ? {
          isRemoteTriggered: security.isRemoteTriggered,
          forceApproval: security.forceApproval,
          allowRemoteTurbo: security.allowRemoteTurbo === true,
          ...(security.remoteDeviceId ? { remoteDeviceId: security.remoteDeviceId } : {})
        }
      : undefined
  }

  // ---------------- Session Creation, Update, Prompt & Fork ----------------

  private async handleCreateSession(
    callingSessionId: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    const callingSession = this.requireMutableCaller(callingSessionId, '创建或启动新会话')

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
        throw new Error(
          `Session group is archived and cannot accept new sessions: ${requestedGroupId}`
        )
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

    if (worktree && targetProject.vcsType !== 'git') {
      throw new Error(
        `当前项目「${targetProject.name}」的 VCS 类型为「${targetProject.vcsType}」，仅 Git 仓库支持 Worktree（WORKTREE_UNSUPPORTED_VCS）。`
      )
    }

    const security = this.core.getTurnSecurityContext(callingSessionId)
    if (worktree && security.isRemoteTriggered && security.allowRemoteWorktree !== true) {
      throw new Error(
        '主机远端策略未开启「允许远端托管 Worktree」，禁止通过宿主 MCP 创建或绑定 Worktree。'
      )
    }

    const parsedMode = normalizeNullableUnifiedMode(args.mode) ?? undefined
    if (args.mode !== undefined && args.mode !== null && args.mode !== '' && !parsedMode) {
      throw new Error(`Unsupported mode: ${String(args.mode)}`)
    }

    const resolvedDefaultMode =
      this.core.resolveProjectDefaultMode?.(targetProject.id) ??
      targetProject.defaultMode ??
      'approve-edits'
    const clamped = clampPrivilegeMode({
      callingMode: callingSession.mode,
      security,
      requestedMode: parsedMode,
      fallbackMode: resolvedDefaultMode
    })

    const effectiveEngineForModel: EngineId =
      engine ?? targetProject.defaultEngine ?? callingSession.engine
    const resolvedModel =
      typeof args.model === 'string' && args.model.trim()
        ? resolveTierAliasModel(
            args.model,
            effectiveEngineForModel,
            this.core.getCachedEngineModels(effectiveEngineForModel)
          )
        : undefined

    this.enforceDispatchRateLimit(callingSessionId)

    let created = await this.core.createSession({
      projectId: targetProject.id,
      ...(groupId !== undefined ? { groupId } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(engine !== undefined ? { engine } : {}),
      ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
      ...(clamped.mode !== undefined ? { mode: clamped.mode } : {}),
      ...(worktree !== undefined ? { worktree } : {})
    })

    if (tags && tags.length > 0) {
      created = this.core.updateSession(created.id, { tags })
    }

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
          this.buildPromptSecurityOpts(security)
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
      ...(clamped.warning ? { warning: clamped.warning } : {})
    }
  }

  private handleUpdateSession(
    callingSessionId: string,
    args: Record<string, unknown>
  ): unknown {
    this.requireMutableCaller(callingSessionId, '修改会话元数据')

    const targetId =
      typeof args.sessionId === 'string' && args.sessionId.trim()
        ? args.sessionId.trim()
        : callingSessionId
    const existing = this.core.getSession(targetId)
    if (!existing || isSideChatSession(existing)) {
      throw new Error(`Session not found: ${targetId}`)
    }

    const patch: Partial<Pick<Session, 'title' | 'groupId' | 'pinned' | 'tags' | 'archivedAt'>> =
      {}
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
        const targetGroup = ws.sessionGroups.find(
          (g) => g.id === nextGroupId && g.projectId === existing.projectId
        )
        if (!targetGroup) {
          throw new Error(`Session group not found in project: ${nextGroupId}`)
        }
        if (targetGroup.archivedAt !== null) {
          throw new Error(
            `Session group is archived and cannot accept sessions: ${nextGroupId}`
          )
        }
        patch.groupId = nextGroupId
      } else {
        throw new Error('Invalid groupId: expected a string or null.')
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

  private async handleSendSessionPrompt(
    callingSessionId: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    const callingSession = this.requireMutableCaller(callingSessionId, '向其他会话发送消息')

    const targetId = typeof args.sessionId === 'string' ? args.sessionId.trim() : ''
    if (!targetId) {
      throw new Error('Missing required parameter: sessionId')
    }
    if (targetId === callingSession.id) {
      throw new Error('禁止向当前调用会话自身发送 Prompt（请直接回复或使用其他目标会话）。')
    }
    const targetSession = this.core.getSession(targetId)
    if (!targetSession || isSideChatSession(targetSession)) {
      throw new Error(`Session not found: ${targetId}`)
    }
    if (targetSession.archivedAt !== null) {
      throw new Error(`目标会话已归档，请先恢复后再发送消息: ${targetId}`)
    }

    const promptText = extractPromptText(args.prompt)
    if (!promptText) {
      throw new Error('Missing required parameter: prompt (must be non-empty).')
    }
    if (promptText.length > MAX_PROMPT_CHARS) {
      throw new Error(`Prompt exceeds maximum length (${MAX_PROMPT_CHARS} characters).`)
    }

    const steer = args.steer === true
    if (args.steer !== undefined && typeof args.steer !== 'boolean') {
      throw new Error('Invalid steer parameter: expected a boolean.')
    }

    const security = this.core.getTurnSecurityContext(callingSessionId)
    const targetProject = this.core.getProject(targetSession.projectId)

    if (this.core.hasActiveTurn(targetSession.id)) {
      if (!steer) {
        throw new Error(
          `目标会话「${targetSession.title}」正在运行中；请通过 get_session 等待完成，或传 steer: true 进行运行中补充。`
        )
      }
      if (!this.core.steerSession) {
        throw new Error('Steer is not available on this host.')
      }
      const activeTurnPolicy = this.core.getActiveTurnPolicyContext?.(targetSession.id)
      assertCanSteerTargetMode(
        callingSession.mode,
        targetSession.mode,
        security,
        activeTurnPolicy
      )
      this.enforceDispatchRateLimit(callingSessionId)
      const steerResult = await this.core.steerSession({
        sessionId: targetSession.id,
        text: promptText
      })
      if (!steerResult.accepted) {
        throw new Error(
          `Steer 失败（${steerResult.reason ?? 'rejected'}）：${steerResult.errorMessage ?? '目标会话暂不支持运行中补充。'}`
        )
      }
      return {
        ok: true,
        action: 'steered',
        session: formatSessionSummary(targetSession, targetProject?.name),
        steerResult
      }
    }

    const parsedMode = normalizeNullableUnifiedMode(args.mode) ?? undefined
    if (args.mode !== undefined && args.mode !== null && args.mode !== '' && !parsedMode) {
      throw new Error(`Unsupported mode: ${String(args.mode)}`)
    }
    const clamped = clampTargetSessionMode({
      callingMode: callingSession.mode,
      targetMode: targetSession.mode,
      security,
      requestedMode: parsedMode
    })
    const effectiveMode = clamped.mode
    const resolvedModel =
      typeof args.model === 'string' && args.model.trim()
        ? resolveTierAliasModel(
            args.model,
            targetSession.engine,
            this.core.getCachedEngineModels(targetSession.engine)
          )
        : targetSession.model

    this.enforceDispatchRateLimit(callingSessionId)
    await this.core.startPromptAsync(
      {
        sessionId: targetSession.id,
        text: promptText,
        mode: effectiveMode,
        model: resolvedModel ?? targetSession.model
      },
      this.buildPromptSecurityOpts(security)
    )
    const refreshed = this.core.getSession(targetSession.id) ?? targetSession
    return {
      ok: true,
      action: 'started',
      session: formatSessionSummary(refreshed, targetProject?.name),
      promptSubmitted: true,
      ...(clamped.warning ? { warning: clamped.warning } : {})
    }
  }

  private async handleForkSession(
    callingSessionId: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    const callingSession = this.requireMutableCaller(callingSessionId, '分叉会话')
    if (!this.core.forkSessionFromMessage) {
      throw new Error('Session forking is not available on this host.')
    }

    const sourceId =
      typeof args.sourceSessionId === 'string' && args.sourceSessionId.trim()
        ? args.sourceSessionId.trim()
        : callingSession.id
    const sourceSession = this.core.getSession(sourceId)
    if (!sourceSession || isSideChatSession(sourceSession)) {
      throw new Error(`Session not found: ${sourceId}`)
    }
    const targetProject = this.core.getProject(sourceSession.projectId)
    if (!targetProject) {
      throw new Error(`Project not found: ${sourceSession.projectId}`)
    }

    // Fail fast on rate limits before reading/parsing full session message history from disk
    this.assertDispatchRateLimit(callingSessionId)

    let targetEngine: EngineId | undefined
    if (args.targetEngine !== undefined && args.targetEngine !== null && args.targetEngine !== '') {
      if (args.targetEngine !== 'agy' && args.targetEngine !== 'codex') {
        throw new Error(
          `Unsupported targetEngine: ${String(args.targetEngine)} (expected "agy" or "codex")`
        )
      }
      targetEngine = args.targetEngine
    }

    const title =
      typeof args.title === 'string' && args.title.trim()
        ? args.title.trim().slice(0, MAX_TITLE_CHARS)
        : undefined
    const promptText = extractPromptText(args.prompt)
    if (promptText && promptText.length > MAX_PROMPT_CHARS) {
      throw new Error(`Prompt exceeds maximum length (${MAX_PROMPT_CHARS} characters).`)
    }

    const worktree = parseCreateSessionWorktreeArg(args.worktree)
    if (worktree && targetProject.vcsType !== 'git') {
      throw new Error(
        `当前项目「${targetProject.name}」的 VCS 类型为「${targetProject.vcsType}」，仅 Git 仓库支持 Worktree（WORKTREE_UNSUPPORTED_VCS）。`
      )
    }

    const security = this.core.getTurnSecurityContext(callingSessionId)
    const effectiveUsesWorktree = Boolean(worktree || sourceSession.worktreePath?.trim())
    if (
      effectiveUsesWorktree &&
      security.isRemoteTriggered &&
      security.allowRemoteWorktree !== true
    ) {
      throw new Error(
        '主机远端策略未开启「允许远端托管 Worktree」，禁止通过宿主 MCP 创建、绑定或继承 Worktree。'
      )
    }

    const parsedMode = normalizeNullableUnifiedMode(args.mode) ?? undefined
    if (args.mode !== undefined && args.mode !== null && args.mode !== '' && !parsedMode) {
      throw new Error(`Unsupported mode: ${String(args.mode)}`)
    }
    const clamped = clampPrivilegeMode({
      callingMode: callingSession.mode,
      security,
      requestedMode: parsedMode,
      fallbackMode: sourceSession.mode
    })
    const effectiveMode = clamped.mode ?? sourceSession.mode

    let upToMessageId =
      typeof args.upToMessageId === 'string' && args.upToMessageId.trim()
        ? args.upToMessageId.trim()
        : undefined
    if (!upToMessageId) {
      const messages = this.core.readSessionMessages
        ? await this.core.readSessionMessages(sourceSession.id)
        : []
      const last = messages[messages.length - 1]
      if (!last) {
        throw new Error(
          `源会话「${sourceSession.title}」尚无对话消息可分叉，请先产生消息或使用 create_session。`
        )
      }
      upToMessageId = last.id
    }

    this.enforceDispatchRateLimit(callingSessionId)

    const result = await this.core.forkSessionFromMessage({
      sourceSessionId: sourceSession.id,
      upToMessageId,
      ...(title !== undefined ? { title } : {}),
      ...(targetEngine !== undefined ? { targetEngine } : {}),
      mode: effectiveMode,
      ...(worktree !== undefined ? { worktree } : {})
    })

    let forked = result.newSession
    this.core.notifySessionWorkspaceMeta(forked)

    let promptSubmitted = false
    let promptError: string | undefined
    if (promptText) {
      try {
        await this.core.startPromptAsync(
          {
            sessionId: forked.id,
            text: promptText,
            mode: forked.mode,
            model: forked.model
          },
          this.buildPromptSecurityOpts(security)
        )
        promptSubmitted = true
        forked = this.core.getSession(forked.id) ?? forked
      } catch (err) {
        promptError = err instanceof Error ? err.message : String(err)
      }
    }

    return {
      ok: true,
      session: formatSessionSummary(forked, targetProject.name),
      sourceSessionId: result.sourceSessionId,
      upToMessageId: result.upToMessageId,
      copiedMessageCount: result.copiedMessageCount,
      forkMode: result.forkMode ?? 'handoff',
      handoff: result.handoff,
      promptSubmitted,
      ...(promptError ? { promptError } : {}),
      ...(clamped.warning ? { warning: clamped.warning } : {})
    }
  }

  // ---------------- Session Listing, Inspection & Search ----------------

  private handleListSessions(
    callingSessionId: string,
    args: Record<string, unknown>
  ): unknown {
    const callingSession = this.requireCallingSession(callingSessionId)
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
    const rawLimit =
      typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 20
    const limit = Math.max(1, Math.min(100, rawLimit))

    const filtered = ws.sessions
      .filter((s) => !isSideChatSession(s))
      .filter((s) => (filterProjectId ? s.projectId === filterProjectId : true))
      .filter((s) => (includeArchived ? true : s.archivedAt === null))
      .filter((s) => requiredTags.every((tag) => s.tags.includes(tag)))
      .sort((a, b) => b.lastActiveAt - a.lastActiveAt)

    const sessionGroups = ws.sessionGroups
      .filter((g) => (filterProjectId ? g.projectId === filterProjectId : true))
      .filter((g) => (includeArchived ? true : g.archivedAt === null))
      .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
      .map(formatSessionGroupSummary)

    return {
      ok: true,
      currentSessionId: callingSession.id,
      currentProjectId: callingSession.projectId,
      total: filtered.length,
      sessionGroups,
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
    if (!session || isSideChatSession(session)) {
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
    if (!session || isSideChatSession(session)) {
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

  private async handleSearchSessions(
    callingSessionId: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    this.requireCallingSession(callingSessionId)
    if (!this.core.searchSessionMessages) {
      throw new Error('Cross-session full-text search is not available on this host.')
    }
    const query = typeof args.query === 'string' ? args.query.trim() : ''
    if (!query) {
      throw new Error('Missing required parameter: query (must be non-empty).')
    }
    if (query.length > 500) {
      throw new Error('Search query exceeds maximum length (500 characters).')
    }

    let projectId: string | null = null
    if (args.projectId !== undefined && args.projectId !== null && args.projectId !== '') {
      if (typeof args.projectId !== 'string' || !args.projectId.trim()) {
        throw new Error('Invalid projectId parameter.')
      }
      const trimmedId = args.projectId.trim()
      if (!this.core.getProject(trimmedId)) {
        throw new Error(`Project not found: ${trimmedId}`)
      }
      projectId = trimmedId
    }

    let engine: EngineId | null = null
    if (args.engine !== undefined && args.engine !== null && args.engine !== '') {
      if (args.engine !== 'agy' && args.engine !== 'codex') {
        throw new Error(`Unsupported engine: ${String(args.engine)} (expected "agy" or "codex")`)
      }
      engine = args.engine
    }

    const includeArchived = args.includeArchived === true
    const rawLimit =
      typeof args.limit === 'number' && Number.isFinite(args.limit)
        ? Math.floor(args.limit)
        : DEFAULT_SEARCH_LIMIT
    const limit = Math.max(1, Math.min(MAX_SEARCH_LIMIT, rawLimit))

    const res = await this.core.searchSessionMessages({
      query,
      projectId,
      engine,
      includeArchived,
      includeSideChats: false,
      limit
    })

    return {
      ok: true,
      query: res.query,
      searchEngine: res.searchEngine ?? 'memory-fallback',
      totalMatches: res.totalMatches,
      truncated: res.truncated,
      scannedSessions: res.scannedSessions,
      hits: res.hits.map((h) => ({
        sessionId: h.sessionId,
        projectId: h.projectId,
        projectName: h.projectName,
        sessionTitle: h.sessionTitle,
        engine: h.engine,
        archived: h.archived,
        messageIndex: h.messageIndex,
        messageId: h.messageId,
        role: h.role,
        timestamp: h.timestamp,
        snippet: h.snippet,
        matchedField: h.matchedField
      }))
    }
  }

  // ---------------- Projects, Project Groups & Session Groups ----------------

  private handleListProjects(callingSessionId: string): unknown {
    const callingSession = this.core.getSession(callingSessionId)
    const currentProjectId = callingSession?.projectId ?? null
    const ws = this.core.getWorkspace()
    const projectGroups = [...(ws.projectGroups ?? [])]
      .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
      .map(formatProjectGroupSummary)
    const projects = [...ws.projects]
      .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
      .map((p) => formatProjectSummary(p, currentProjectId))
    return {
      ok: true,
      currentProjectId,
      projectGroups,
      projects
    }
  }

  private handleCreateProject(
    callingSessionId: string,
    args: Record<string, unknown>
  ): unknown {
    const callingSession = this.requireMutableCaller(callingSessionId, '注册新项目')
    const security = this.core.getTurnSecurityContext(callingSessionId)
    if (security.isRemoteTriggered) {
      throw new Error(
        '远端受控策略禁止通过宿主 MCP 注册新项目（仅允许桌面本地注册）。'
      )
    }
    if (!this.core.createProject) {
      throw new Error('Project creation is not available on this host.')
    }

    const resolvedRootPath = validateRegisterableProjectPath(args.rootPath)
    const dataRoot = this.core.getDataRoot?.()
    if (dataRoot) {
      let realTarget = resolvedRootPath
      try {
        realTarget = fs.realpathSync(resolvedRootPath)
      } catch {
        // keep resolvedRootPath
      }
      let realDataRoot = dataRoot
      try {
        realDataRoot = fs.realpathSync(dataRoot)
      } catch {
        // keep dataRoot
      }
      if (
        isPathInsideOrEqual(dataRoot, resolvedRootPath) ||
        isPathInsideOrEqual(realDataRoot, realTarget)
      ) {
        throw new Error('禁止将 Patchbay 内部数据目录注册为业务项目。')
      }
    }

    const ws = this.core.getWorkspace()
    const validGroupIds = new Set((ws.projectGroups ?? []).map((g) => g.id))

    let name: string | undefined
    if (args.name !== undefined) {
      name = validateBoundedName(args.name, 'name', MAX_PROJECT_NAME_CHARS)
    }

    let groupId: string | null | undefined
    if (args.groupId !== undefined) {
      if (args.groupId === null || args.groupId === '') {
        groupId = null
      } else if (typeof args.groupId === 'string' && args.groupId.trim()) {
        const gid = args.groupId.trim()
        if (!validGroupIds.has(gid)) {
          throw new Error(`ProjectGroup not found: ${gid}`)
        }
        groupId = gid
      } else {
        throw new Error('Invalid groupId: expected a string or null.')
      }
    }

    let defaultEngine: EngineId | undefined
    if (
      args.defaultEngine !== undefined &&
      args.defaultEngine !== null &&
      args.defaultEngine !== ''
    ) {
      if (args.defaultEngine !== 'agy' && args.defaultEngine !== 'codex') {
        throw new Error(
          `Unsupported defaultEngine: ${String(args.defaultEngine)} (expected "agy" or "codex")`
        )
      }
      defaultEngine = args.defaultEngine
    }

    let defaultModel: string | null | undefined
    if (args.defaultModel !== undefined) {
      if (args.defaultModel === null || args.defaultModel === '') {
        defaultModel = null
      } else if (typeof args.defaultModel === 'string' && args.defaultModel.trim()) {
        const trimmedModel = args.defaultModel.trim()
        const engineForModel = defaultEngine ?? this.core.getGlobalDefaultEngine?.() ?? 'agy'
        const resolved = resolveTierAliasModel(
          trimmedModel,
          engineForModel,
          this.core.getCachedEngineModels(engineForModel)
        )
        if (!resolved && engineForModel === 'agy' && isAgyTierAlias(trimmedModel)) {
          throw new Error(
            `模型别名「${trimmedModel}」当前无法解析为已缓存的 agy 模型 ID，请先调用 get_engine_status(refreshModels: true) 或传入完整模型 ID。`
          )
        }
        defaultModel = resolved ?? trimmedModel
      } else {
        throw new Error('Invalid defaultModel: expected a string or null.')
      }
    }

    let defaultMode: UnifiedMode | null | undefined
    let warning: string | undefined
    if (args.defaultMode !== undefined && args.defaultMode !== null && args.defaultMode !== '') {
      const parsedMode = normalizeNullableUnifiedMode(args.defaultMode)
      if (!parsedMode) {
        throw new Error(`Unsupported defaultMode: ${String(args.defaultMode)}`)
      }
      const clamped = clampPrivilegeMode({
        callingMode: callingSession.mode,
        security,
        requestedMode: parsedMode,
        fallbackMode: parsedMode
      })
      defaultMode = clamped.mode ?? parsedMode
      warning = clamped.warning
    } else {
      const inheritedGlobalMode = this.core.getGlobalDefaultMode?.() ?? 'approve-edits'
      const globalCheck = clampPrivilegeMode({
        callingMode: callingSession.mode,
        security,
        requestedMode: inheritedGlobalMode,
        fallbackMode: inheritedGlobalMode
      })
      if (globalCheck.warning && globalCheck.mode) {
        defaultMode = globalCheck.mode
        warning = `当前全局默认权限（${inheritedGlobalMode}）高于调用会话权限（${callingSession.mode}），新项目 defaultMode 已自动钳制为 ${globalCheck.mode}。`
      } else if (args.defaultMode === null || args.defaultMode === '') {
        defaultMode = null
      }
    }

    const targetKey = normalizeWorktreePathKey(resolvedRootPath)
    const existing = ws.projects.find((p) => normalizeWorktreePathKey(p.rootPath) === targetKey)
    if (existing) {
      return {
        ok: true,
        created: false,
        project: formatProjectSummary(existing, callingSession.projectId),
        note: '该目录已注册为现有项目，已直接返回现有项目（未修改其既有配置；如需修改请调用 update_project）。'
      }
    }

    this.enforceProjectCreateRateLimit(callingSessionId)

    const created = this.core.createProject({
      rootPath: resolvedRootPath,
      ...(name !== undefined ? { name } : {}),
      ...(groupId !== undefined ? { groupId } : {}),
      ...(defaultEngine !== undefined ? { defaultEngine } : {}),
      ...(defaultModel !== undefined ? { defaultModel } : {}),
      ...(defaultMode !== undefined ? { defaultMode } : {})
    })
    this.core.notifySessionWorkspaceMeta(callingSession)

    return {
      ok: true,
      created: true,
      project: formatProjectSummary(created, callingSession.projectId),
      ...(warning ? { warning } : {})
    }
  }

  private handleManageProjectGroups(
    callingSessionId: string,
    args: Record<string, unknown>
  ): unknown {
    const callingSession = this.requireMutableCaller(callingSessionId, '管理项目分组')
    const action = typeof args.action === 'string' ? args.action.trim() : ''

    if (action === 'create') {
      if (!this.core.createProjectGroup) {
        throw new Error('Project group creation is not available on this host.')
      }
      const name = validateBoundedName(args.name, 'name')
      const color = args.color !== undefined && args.color !== null ? validateHexColor(args.color) : undefined
      if (args.collapsed !== undefined && typeof args.collapsed !== 'boolean') {
        throw new Error('Invalid collapsed parameter: expected a boolean.')
      }
      let created = this.core.createProjectGroup({ name, ...(color ? { color } : {}) })
      if (args.collapsed === true && this.core.updateProjectGroup) {
        created = this.core.updateProjectGroup(created.id, { collapsed: true })
      }
      this.core.notifySessionWorkspaceMeta(callingSession)
      return {
        ok: true,
        action: 'create',
        group: formatProjectGroupSummary(created)
      }
    }

    if (action === 'update') {
      if (!this.core.updateProjectGroup) {
        throw new Error('Project group update is not available on this host.')
      }
      const groupId = typeof args.groupId === 'string' ? args.groupId.trim() : ''
      if (!groupId) throw new Error('Missing required parameter: groupId')
      const ws = this.core.getWorkspace()
      const existing = (ws.projectGroups ?? []).find((g) => g.id === groupId)
      if (!existing) throw new Error(`ProjectGroup not found: ${groupId}`)

      const patch: Partial<Pick<ProjectGroup, 'name' | 'color' | 'sortOrder' | 'collapsed'>> = {}
      if (args.name !== undefined) patch.name = validateBoundedName(args.name, 'name')
      if (args.color !== undefined) patch.color = validateHexColor(args.color)
      if (args.collapsed !== undefined) {
        if (typeof args.collapsed !== 'boolean') {
          throw new Error('Invalid collapsed parameter: expected a boolean.')
        }
        patch.collapsed = args.collapsed
      }
      if (args.sortOrder !== undefined) {
        patch.sortOrder = parseNonNegativeInt(args.sortOrder, 'sortOrder')
      }

      const updated =
        Object.keys(patch).length > 0 ? this.core.updateProjectGroup(groupId, patch) : existing
      if (Object.keys(patch).length > 0) {
        this.core.notifySessionWorkspaceMeta(callingSession)
      }
      return {
        ok: true,
        action: 'update',
        group: formatProjectGroupSummary(updated)
      }
    }

    if (action === 'reorder') {
      if (!this.core.reorderProjectGroups) {
        throw new Error('Project group reordering is not available on this host.')
      }
      if (!Array.isArray(args.orderedIds) || args.orderedIds.length === 0) {
        throw new Error('Missing required parameter: orderedIds (must be a non-empty array).')
      }
      const ws = this.core.getWorkspace()
      const existingGroups = ws.projectGroups ?? []
      const existingIds = new Set(existingGroups.map((g) => g.id))
      const requested: string[] = []
      const seen = new Set<string>()
      for (const rawId of args.orderedIds) {
        if (typeof rawId !== 'string' || !rawId.trim()) {
          throw new Error('Invalid orderedIds element: expected non-empty string.')
        }
        const id = rawId.trim()
        if (seen.has(id)) throw new Error(`Duplicate groupId in orderedIds: ${id}`)
        if (!existingIds.has(id)) throw new Error(`ProjectGroup not found: ${id}`)
        seen.add(id)
        requested.push(id)
      }
      const remaining = existingGroups
        .filter((g) => !seen.has(g.id))
        .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
        .map((g) => g.id)
      const fullOrder = [...requested, ...remaining]
      this.core.reorderProjectGroups(fullOrder)
      this.core.notifySessionWorkspaceMeta(callingSession)
      const updatedGroups = [...(this.core.getWorkspace().projectGroups ?? [])]
        .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
        .map(formatProjectGroupSummary)
      return {
        ok: true,
        action: 'reorder',
        projectGroups: updatedGroups
      }
    }

    throw new Error(`Unsupported action: "${action}" (expected "create", "update", or "reorder").`)
  }

  private handleUpdateProject(
    callingSessionId: string,
    args: Record<string, unknown>
  ): unknown {
    const callingSession = this.requireMutableCaller(callingSessionId, '修改项目配置或分组归属')
    const security = this.core.getTurnSecurityContext(callingSessionId)
    const ws = this.core.getWorkspace()
    const validGroupIds = new Set((ws.projectGroups ?? []).map((g) => g.id))

    if (args.assignments !== undefined) {
      if (!this.core.reorderProjects) {
        throw new Error('Batch project assignment is not available on this host.')
      }
      if (
        args.projectId !== undefined ||
        args.name !== undefined ||
        args.defaultEngine !== undefined ||
        args.defaultModel !== undefined ||
        args.defaultMode !== undefined
      ) {
        throw new Error(
          'Cannot combine batch "assignments" with single-project update fields in the same call.'
        )
      }
      if (!Array.isArray(args.assignments) || args.assignments.length === 0) {
        throw new Error('Invalid assignments: expected a non-empty array.')
      }
      if (args.assignments.length > MAX_BATCH_PROJECT_ASSIGNMENTS) {
        throw new Error(
          `Batch assignments exceed maximum size (${MAX_BATCH_PROJECT_ASSIGNMENTS}).`
        )
      }

      const seenProjects = new Set<string>()
      const seenExplicitOrdersByBucket = new Map<string, Set<number>>()
      const requestedEntries: Array<{
        id: string
        groupId: string | null
        explicitSortOrder?: number
        inputIndex: number
      }> = []

      for (let i = 0; i < args.assignments.length; i++) {
        const rawEntry = args.assignments[i]
        if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
          throw new Error('Invalid assignment item: expected an object.')
        }
        const entry = rawEntry as Record<string, unknown>
        const pid = typeof entry.projectId === 'string' ? entry.projectId.trim() : ''
        if (!pid) throw new Error('Assignment item missing valid projectId.')
        if (seenProjects.has(pid)) throw new Error(`Duplicate projectId in assignments: ${pid}`)
        if (!this.core.getProject(pid)) throw new Error(`Project not found: ${pid}`)
        seenProjects.add(pid)

        let groupId: string | null
        if (entry.groupId === null || entry.groupId === '') {
          groupId = null
        } else if (typeof entry.groupId === 'string' && entry.groupId.trim()) {
          const gid = entry.groupId.trim()
          if (!validGroupIds.has(gid)) {
            throw new Error(`ProjectGroup not found: ${gid}`)
          }
          groupId = gid
        } else {
          throw new Error(`Invalid groupId for project ${pid}: expected string or null.`)
        }

        const bucketKey = groupId ?? '__ungrouped__'
        let explicitSortOrder: number | undefined
        if (entry.sortOrder !== undefined) {
          explicitSortOrder = parseNonNegativeInt(entry.sortOrder, 'sortOrder')
          let bucketOrders = seenExplicitOrdersByBucket.get(bucketKey)
          if (!bucketOrders) {
            bucketOrders = new Set<number>()
            seenExplicitOrdersByBucket.set(bucketKey, bucketOrders)
          }
          if (bucketOrders.has(explicitSortOrder)) {
            throw new Error(
              `Duplicate sortOrder (${explicitSortOrder}) within target group "${groupId ?? 'ungrouped'}".`
            )
          }
          bucketOrders.add(explicitSortOrder)
        }

        requestedEntries.push({
          id: pid,
          groupId,
          ...(explicitSortOrder !== undefined ? { explicitSortOrder } : {}),
          inputIndex: i
        })
      }

      // Compute contiguous, collision-free sortOrder across all members of every touched group
      const touchedGroups = new Set<string | null>()
      for (const req of requestedEntries) {
        touchedGroups.add(req.groupId)
        const prev = this.core.getProject(req.id)
        if (prev && prev.groupId !== req.groupId) {
          touchedGroups.add(prev.groupId)
        }
      }

      const reorderItems: Array<{ id: string; groupId: string | null; sortOrder: number }> = []
      for (const groupId of touchedGroups) {
        const assignedHere = requestedEntries.filter((e) => e.groupId === groupId)
        const untouchedHere = ws.projects
          .filter((p) => p.groupId === groupId && !seenProjects.has(p.id))
          .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)

        const explicitAssigned = assignedHere
          .filter((e) => e.explicitSortOrder !== undefined)
          .sort((a, b) => a.explicitSortOrder! - b.explicitSortOrder! || a.inputIndex - b.inputIndex)
        const implicitAssigned = assignedHere
          .filter((e) => e.explicitSortOrder === undefined)
          .sort((a, b) => a.inputIndex - b.inputIndex)

        const baseQueue: string[] = [
          ...implicitAssigned.map((e) => e.id),
          ...untouchedHere.map((p) => p.id)
        ]
        const finalIds: string[] = [...baseQueue]
        for (const item of explicitAssigned) {
          const insertIdx = Math.min(item.explicitSortOrder!, finalIds.length)
          finalIds.splice(insertIdx, 0, item.id)
        }

        finalIds.forEach((id, idx) => {
          reorderItems.push({ id, groupId, sortOrder: idx })
        })
      }

      this.core.reorderProjects(reorderItems)
      this.core.notifySessionWorkspaceMeta(callingSession)

      const updatedProjects = requestedEntries
        .map((item) => this.core.getProject(item.id))
        .filter((p): p is Project => p !== null)
        .map((p) => formatProjectSummary(p, callingSession.projectId))

      return {
        ok: true,
        updatedCount: updatedProjects.length,
        projects: updatedProjects
      }
    }

    if (security.isRemoteTriggered) {
      throw new Error(
        '远端受控策略禁止通过宿主 MCP 修改单项目配置（仅允许桌面本地修改或使用 assignments 批量整理分组）。'
      )
    }

    if (!this.core.updateProject) {
      throw new Error('Project update is not available on this host.')
    }
    const projectId =
      typeof args.projectId === 'string' && args.projectId.trim()
        ? args.projectId.trim()
        : callingSession.projectId
    const existing = this.core.getProject(projectId)
    if (!existing) throw new Error(`Project not found: ${projectId}`)

    const patch: Partial<
      Pick<Project, 'name' | 'groupId' | 'sortOrder' | 'defaultEngine' | 'defaultModel' | 'defaultMode'>
    > = {}
    let warning: string | undefined

    if (args.name !== undefined) {
      patch.name = validateBoundedName(args.name, 'name', MAX_PROJECT_NAME_CHARS)
    }
    if (args.groupId !== undefined) {
      if (args.groupId === null || args.groupId === '') {
        patch.groupId = null
      } else if (typeof args.groupId === 'string' && args.groupId.trim()) {
        const gid = args.groupId.trim()
        if (!validGroupIds.has(gid)) throw new Error(`ProjectGroup not found: ${gid}`)
        patch.groupId = gid
      } else {
        throw new Error('Invalid groupId: expected a string or null.')
      }
    }
    if (args.sortOrder !== undefined) {
      patch.sortOrder = parseNonNegativeInt(args.sortOrder, 'sortOrder')
    }
    if (args.defaultEngine !== undefined) {
      if (args.defaultEngine !== 'agy' && args.defaultEngine !== 'codex') {
        throw new Error(
          `Unsupported defaultEngine: ${String(args.defaultEngine)} (expected "agy" or "codex")`
        )
      }
      patch.defaultEngine = args.defaultEngine
    }
    if (args.defaultModel !== undefined) {
      if (args.defaultModel === null || args.defaultModel === '') {
        patch.defaultModel = null
      } else if (typeof args.defaultModel === 'string' && args.defaultModel.trim()) {
        const trimmedModel = args.defaultModel.trim()
        const engineForModel = patch.defaultEngine ?? existing.defaultEngine
        const resolved = resolveTierAliasModel(
          trimmedModel,
          engineForModel,
          this.core.getCachedEngineModels(engineForModel)
        )
        if (!resolved && engineForModel === 'agy' && isAgyTierAlias(trimmedModel)) {
          throw new Error(
            `模型别名「${trimmedModel}」当前无法解析为已缓存的 agy 模型 ID，请先调用 get_engine_status(refreshModels: true) 或传入完整模型 ID。`
          )
        }
        patch.defaultModel = resolved ?? trimmedModel
      } else {
        throw new Error('Invalid defaultModel: expected a string or null.')
      }
    }
    if (args.defaultMode !== undefined) {
      if (args.defaultMode === null || args.defaultMode === '') {
        const inheritedGlobalMode = this.core.getGlobalDefaultMode?.() ?? 'approve-edits'
        const globalCheck = clampPrivilegeMode({
          callingMode: callingSession.mode,
          security,
          requestedMode: inheritedGlobalMode,
          fallbackMode: inheritedGlobalMode
        })
        if (globalCheck.warning) {
          throw new Error(
            `当前全局默认权限（${inheritedGlobalMode}）高于调用会话权限（${callingSession.mode}），禁止清空项目 defaultMode 以免间接提权。`
          )
        }
        patch.defaultMode = null
      } else {
        const parsedMode = normalizeNullableUnifiedMode(args.defaultMode)
        if (!parsedMode) {
          throw new Error(`Unsupported defaultMode: ${String(args.defaultMode)}`)
        }
        const clamped = clampPrivilegeMode({
          callingMode: callingSession.mode,
          security,
          requestedMode: parsedMode,
          fallbackMode: parsedMode
        })
        patch.defaultMode = clamped.mode ?? parsedMode
        warning = clamped.warning
      }
    }

    const updated =
      Object.keys(patch).length > 0 ? this.core.updateProject(existing.id, patch) : existing
    if (Object.keys(patch).length > 0) {
      this.core.notifySessionWorkspaceMeta(callingSession)
    }

    return {
      ok: true,
      project: formatProjectSummary(updated, callingSession.projectId),
      ...(warning ? { warning } : {})
    }
  }

  private handleManageSessionGroups(
    callingSessionId: string,
    args: Record<string, unknown>
  ): unknown {
    const callingSession = this.requireMutableCaller(callingSessionId, '管理会话分组')
    const action = typeof args.action === 'string' ? args.action.trim() : ''

    if (action === 'create') {
      if (!this.core.createSessionGroup) {
        throw new Error('Session group creation is not available on this host.')
      }
      const targetProjectId =
        typeof args.projectId === 'string' && args.projectId.trim()
          ? args.projectId.trim()
          : callingSession.projectId
      if (!this.core.getProject(targetProjectId)) {
        throw new Error(`Project not found: ${targetProjectId}`)
      }
      const name = validateBoundedName(args.name, 'name')
      if (args.collapsed !== undefined && typeof args.collapsed !== 'boolean') {
        throw new Error('Invalid collapsed parameter: expected a boolean.')
      }
      let created = this.core.createSessionGroup({ projectId: targetProjectId, name })
      if (args.collapsed === true && this.core.updateSessionGroup) {
        created = this.core.updateSessionGroup(created.id, { collapsed: true })
      }
      this.core.notifySessionWorkspaceMeta(callingSession)
      return {
        ok: true,
        action: 'create',
        group: formatSessionGroupSummary(created)
      }
    }

    if (action === 'update') {
      if (!this.core.updateSessionGroup) {
        throw new Error('Session group update is not available on this host.')
      }
      const groupId = typeof args.groupId === 'string' ? args.groupId.trim() : ''
      if (!groupId) throw new Error('Missing required parameter: groupId')
      const ws = this.core.getWorkspace()
      const existing = ws.sessionGroups.find((g) => g.id === groupId)
      if (!existing) throw new Error(`SessionGroup not found: ${groupId}`)

      const patch: Partial<Pick<SessionGroup, 'name' | 'sortOrder' | 'collapsed' | 'archivedAt'>> =
        {}
      if (args.name !== undefined) patch.name = validateBoundedName(args.name, 'name')
      if (args.collapsed !== undefined) {
        if (typeof args.collapsed !== 'boolean') {
          throw new Error('Invalid collapsed parameter: expected a boolean.')
        }
        patch.collapsed = args.collapsed
      }
      if (args.archived !== undefined) {
        if (typeof args.archived !== 'boolean') {
          throw new Error('Invalid archived parameter: expected a boolean.')
        }
        patch.archivedAt = args.archived ? this.now() : null
      }
      if (args.sortOrder !== undefined) {
        patch.sortOrder = parseNonNegativeInt(args.sortOrder, 'sortOrder')
      }

      const updated =
        Object.keys(patch).length > 0 ? this.core.updateSessionGroup(groupId, patch) : existing
      if (Object.keys(patch).length > 0) {
        this.core.notifySessionWorkspaceMeta(callingSession)
      }
      return {
        ok: true,
        action: 'update',
        group: formatSessionGroupSummary(updated)
      }
    }

    if (action === 'reorder') {
      if (!this.core.reorderSessionGroups) {
        throw new Error('Session group reordering is not available on this host.')
      }
      const targetProjectId =
        typeof args.projectId === 'string' && args.projectId.trim()
          ? args.projectId.trim()
          : callingSession.projectId
      if (!this.core.getProject(targetProjectId)) {
        throw new Error(`Project not found: ${targetProjectId}`)
      }
      if (!Array.isArray(args.orderedIds) || args.orderedIds.length === 0) {
        throw new Error('Missing required parameter: orderedIds (must be a non-empty array).')
      }
      const ws = this.core.getWorkspace()
      const projectGroups = ws.sessionGroups.filter((g) => g.projectId === targetProjectId)
      const validIds = new Set(projectGroups.map((g) => g.id))
      const requested: string[] = []
      const seen = new Set<string>()
      for (const rawId of args.orderedIds) {
        if (typeof rawId !== 'string' || !rawId.trim()) {
          throw new Error('Invalid orderedIds element: expected non-empty string.')
        }
        const id = rawId.trim()
        if (seen.has(id)) throw new Error(`Duplicate groupId in orderedIds: ${id}`)
        if (!validIds.has(id)) {
          throw new Error(`SessionGroup not found in project: ${id}`)
        }
        seen.add(id)
        requested.push(id)
      }
      const remaining = projectGroups
        .filter((g) => !seen.has(g.id))
        .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
        .map((g) => g.id)
      const fullOrder = [...requested, ...remaining]
      this.core.reorderSessionGroups(targetProjectId, fullOrder)
      this.core.notifySessionWorkspaceMeta(callingSession)
      const updatedGroups = this.core
        .getWorkspace()
        .sessionGroups.filter((g) => g.projectId === targetProjectId)
        .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
        .map(formatSessionGroupSummary)
      return {
        ok: true,
        action: 'reorder',
        projectId: targetProjectId,
        sessionGroups: updatedGroups
      }
    }

    throw new Error(`Unsupported action: "${action}" (expected "create", "update", or "reorder").`)
  }

  // ---------------- Worktrees, Review Context & Engine Status ----------------

  private async handleListWorktrees(
    callingSessionId: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    const callingSession = this.requireCallingSession(callingSessionId)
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
      if (s.projectId !== targetProject.id || isSideChatSession(s)) continue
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

  private async handleGetSessionReview(
    callingSessionId: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    this.requireCallingSession(callingSessionId)
    const targetId =
      typeof args.sessionId === 'string' && args.sessionId.trim()
        ? args.sessionId.trim()
        : callingSessionId
    const session = this.core.getSession(targetId)
    if (!session || isSideChatSession(session)) {
      throw new Error(`Session not found: ${targetId}`)
    }
    const project = this.core.getProject(session.projectId)

    const includeDiffs = args.includeDiffs !== false
    const includeHandoffs = args.includeHandoffs !== false
    const includeLineage = args.includeLineage !== false
    const handoffFileName =
      typeof args.handoffFileName === 'string' && args.handoffFileName.trim()
        ? args.handoffFileName.trim()
        : undefined

    let diffs: FileDiffSummary[] | undefined
    let diffTotals:
      | {
          totalFiles: number
          pendingFiles: number
          totalAddedLines: number
          totalRemovedLines: number
          conflictCount: number
        }
      | undefined
    if (includeDiffs && this.core.listSessionDiffs) {
      diffs = await this.core.listSessionDiffs(session.id)
      diffTotals = {
        totalFiles: diffs.length,
        pendingFiles: diffs.filter((d) => d.status !== 'accepted' && d.status !== 'reverted').length,
        totalAddedLines: diffs.reduce((acc, d) => acc + d.addedLineCount, 0),
        totalRemovedLines: diffs.reduce((acc, d) => acc + d.removedLineCount, 0),
        conflictCount: diffs.filter((d) => d.externalConflict).length
      }
    }

    let handoffs: HandoffFileMeta[] | undefined
    if (includeHandoffs && this.core.listSessionHandoffs) {
      handoffs = this.core.listSessionHandoffs(session.id)
    }

    let handoffDocument:
      | { fileName: string; sizeBytes: number; truncated: boolean; content: string }
      | undefined
    if (handoffFileName) {
      if (!this.core.readSessionHandoff) {
        throw new Error('Reading session handoffs is not available on this host.')
      }
      const doc = await this.core.readSessionHandoff(
        session.id,
        handoffFileName,
        MAX_HANDOFF_CONTENT_CHARS * 4 + 64
      )
      const truncated = doc.bytesTruncated === true || doc.content.length > MAX_HANDOFF_CONTENT_CHARS
      handoffDocument = {
        fileName: doc.fileName,
        sizeBytes: doc.size,
        truncated,
        content: doc.content.length > MAX_HANDOFF_CONTENT_CHARS
          ? doc.content.slice(0, MAX_HANDOFF_CONTENT_CHARS)
          : doc.content
      }
    }

    let lineage:
      | {
          parent: ReturnType<typeof formatSessionSummary> | null
          children: Array<ReturnType<typeof formatSessionSummary>>
          handoffFileName: string | null
        }
      | undefined
    if (includeLineage && this.core.getSessionLineage) {
      const rawLineage = this.core.getSessionLineage(session.id)
      const parent =
        rawLineage.parent && !isSideChatSession(rawLineage.parent)
          ? formatSessionSummary(
              rawLineage.parent,
              this.core.getProject(rawLineage.parent.projectId)?.name
            )
          : null
      const children = rawLineage.children
        .filter((c) => !isSideChatSession(c))
        .map((c) => formatSessionSummary(c, this.core.getProject(c.projectId)?.name))
      lineage = {
        parent,
        children,
        handoffFileName: rawLineage.handoffFileName
      }
    }

    return {
      ok: true,
      session: formatSessionSummary(session, project?.name),
      ...(diffs !== undefined ? { diffTotals, diffs } : {}),
      ...(handoffs !== undefined ? { handoffs } : {}),
      ...(handoffDocument !== undefined ? { handoffDocument } : {}),
      ...(lineage !== undefined ? { lineage } : {})
    }
  }

  private async handleGetEngineStatus(
    callingSessionId: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    this.requireCallingSession(callingSessionId)

    let targetEngines: EngineId[] = ['agy', 'codex']
    if (args.engine !== undefined && args.engine !== null && args.engine !== '') {
      if (args.engine !== 'agy' && args.engine !== 'codex') {
        throw new Error(`Unsupported engine: ${String(args.engine)} (expected "agy" or "codex")`)
      }
      targetEngines = [args.engine]
    }
    const refreshModels = args.refreshModels === true
    const refreshQuotas = args.refreshQuotas === true

    const targetSessionId =
      typeof args.sessionId === 'string' && args.sessionId.trim()
        ? args.sessionId.trim()
        : callingSessionId
    const targetSession = this.core.getSession(targetSessionId)
    if (!targetSession || isSideChatSession(targetSession)) {
      throw new Error(`Session not found: ${targetSessionId}`)
    }

    const modelsByEngine = new Map<EngineId, ModelOption[]>()
    for (const eng of targetEngines) {
      if (refreshModels && this.core.listEngineModels) {
        modelsByEngine.set(eng, await this.core.listEngineModels(eng, { refresh: true }))
      } else {
        modelsByEngine.set(eng, this.core.getCachedEngineModels(eng))
      }
    }

    let quotaSnapshots: EngineQuotaSnapshot[] = []
    if (refreshQuotas && this.core.refreshEngineQuotas) {
      quotaSnapshots = await this.core.refreshEngineQuotas(targetEngines)
    } else if (this.core.getCachedEngineQuotas) {
      quotaSnapshots = this.core.getCachedEngineQuotas()
    }
    const quotaByEngine = new Map(quotaSnapshots.map((q) => [q.engine, q]))

    const engines = targetEngines.map((eng) => {
      const models = (modelsByEngine.get(eng) ?? []).map((m) => ({
        id: m.id,
        label: m.label,
        ...(m.isDefault ? { isDefault: true } : {}),
        ...(m.thoughtLevels?.length ? { thoughtLevels: m.thoughtLevels } : {}),
        ...(m.defaultThoughtLevel ? { defaultThoughtLevel: m.defaultThoughtLevel } : {}),
        ...(m.serviceTiers?.length ? { serviceTiers: m.serviceTiers } : {})
      }))
      const quota = quotaByEngine.get(eng)
      return {
        engine: eng,
        modelCount: models.length,
        models,
        quota: quota
          ? {
              updatedAt: quota.updatedAt,
              rateLimit: quota.rateLimit
            }
          : {
              updatedAt: null,
              rateLimit: null
            }
      }
    })

    const sessionUsage = this.core.getSessionUsageSummary
      ? this.core.getSessionUsageSummary(targetSession.id)
      : null

    return {
      ok: true,
      engines,
      sessionId: targetSession.id,
      sessionUsage
    }
  }
}

class RpcMethodNotFoundError extends Error {}
class RpcInvalidParamsError extends Error {}
