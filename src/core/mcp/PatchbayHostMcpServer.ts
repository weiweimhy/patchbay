import crypto from 'node:crypto'
import http from 'node:http'
import { asRecord } from '@shared/runtimeGuards'
import type { Session } from '@shared/types'
import { isLoopbackAddress, resolveTierAliasModel, safeTokenEqual } from './hostMcpHelpers'
import { MCP_TOOL_DEFINITIONS } from './hostMcpSchemas'
import {
  CREATE_RATE_LIMIT,
  CREATE_RATE_WINDOW_MS,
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
  type HostMcpEndpoint,
  type HostMcpTurnSecurityContext,
  type PatchbayHostMcpCore
} from './hostMcpTypes'
import type { HostMcpHandlerContext } from './handlers/mcpHandlerContext'
import {
  handleGetEngineStatus,
  handleGetSessionReview,
  handleListWorktrees
} from './handlers/reviewAndStatusTools'
import {
  handleCreateSession,
  handleForkSession,
  handleGetSession,
  handleGetSessionMessages,
  handleListSessions,
  handleSearchSessions,
  handleSendSessionPrompt,
  handleUpdateSession
} from './handlers/sessionTools'
import {
  handleCreateProject,
  handleListProjects,
  handleManageProjectGroups,
  handleManageSessionGroups,
  handleRelocateProject,
  handleUpdateProject
} from './handlers/workspaceGroupTools'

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
  private readonly handlerContext: HostMcpHandlerContext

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

    this.handlerContext = {
      core: this.core,
      now: () => this.now(),
      requireCallingSession: (sid) => this.requireCallingSession(sid),
      requireMutableCaller: (sid, actionLabel) => this.requireMutableCaller(sid, actionLabel),
      assertDispatchRateLimit: (sid) => this.assertDispatchRateLimit(sid),
      enforceDispatchRateLimit: (sid) => this.enforceDispatchRateLimit(sid),
      enforceProjectCreateRateLimit: (sid) => this.enforceProjectCreateRateLimit(sid),
      buildPromptSecurityOpts: (security) => this.buildPromptSecurityOpts(security)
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
    this.revokeAllSessionEndpoints()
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
    this.revokeAllSessionEndpoints()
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
        return handleCreateSession(this.handlerContext, callingSessionId, args)
      case 'list_sessions':
        return handleListSessions(this.handlerContext, callingSessionId, args)
      case 'get_session':
        return handleGetSession(this.handlerContext, callingSessionId, args)
      case 'get_session_messages':
        return handleGetSessionMessages(this.handlerContext, callingSessionId, args)
      case 'search_sessions':
        return handleSearchSessions(this.handlerContext, callingSessionId, args)
      case 'update_session':
        return handleUpdateSession(this.handlerContext, callingSessionId, args)
      case 'send_session_prompt':
        return handleSendSessionPrompt(this.handlerContext, callingSessionId, args)
      case 'fork_session':
        return handleForkSession(this.handlerContext, callingSessionId, args)
      case 'list_projects':
        return handleListProjects(this.handlerContext, callingSessionId)
      case 'create_project':
        return handleCreateProject(this.handlerContext, callingSessionId, args)
      case 'manage_project_groups':
        return handleManageProjectGroups(this.handlerContext, callingSessionId, args)
      case 'update_project':
        return handleUpdateProject(this.handlerContext, callingSessionId, args)
      case 'relocate_project':
        return handleRelocateProject(this.handlerContext, callingSessionId, args)
      case 'manage_session_groups':
        return handleManageSessionGroups(this.handlerContext, callingSessionId, args)
      case 'list_worktrees':
        return handleListWorktrees(this.handlerContext, callingSessionId, args)
      case 'get_session_review':
        return handleGetSessionReview(this.handlerContext, callingSessionId, args)
      case 'get_engine_status':
        return handleGetEngineStatus(this.handlerContext, callingSessionId, args)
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
    const recentSession = (this.projectCreateTimestampsBySession.get(callingSessionId) ?? []).filter(
      (ts) => ts >= cutoff
    )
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
}

class RpcMethodNotFoundError extends Error {}
class RpcInvalidParamsError extends Error {}
