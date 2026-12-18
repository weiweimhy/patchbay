import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EventEnvelope, UnifiedEvent } from '@shared/events'
import { SIDE_CHAT_INTERNAL_TAG } from '@shared/sessionTags'
import {
  AgyAcpAdapter,
  extractAgyHttpMcpCapability,
  extractAgySystemPromptAppendCapability,
  extractPatchbayHostMcpCall
} from '@core/adapters/agy/AgyAcpAdapter'
import { CodexAppServerAdapter } from '@core/adapters/codex/CodexAppServerAdapter'
import type { JsonRpcMessage, JsonRpcStdioChildProcess } from '@core/adapters/JsonRpcStdioClient'
import type { IAgentAdapter } from '@core/adapters/types'
import { classifyAgyToolCall, classifyCodexItem } from '@core/diff/toolMutationClassifier'
import {
  PATCHBAY_HOST_MCP_SERVER_NAME,
  PATCHBAY_HOST_MCP_TOKEN_ENV_VAR,
  resolveTierAliasModel,
  type HostMcpEndpoint
} from '@core/mcp/PatchbayHostMcpServer'
import { PatchbayCore } from '@core/services/PatchbayCore'

const tempDirs: string[] = []
const activeCores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createFakeAdapter(
  engine: 'agy' | 'codex',
  onSendPrompt?: (sessionId: string, text: string) => void
): IAgentAdapter {
  return {
    engine,
    ensureSession: vi.fn(async (params) => `ext-${params.sessionId}`),
    sendPrompt: vi.fn(async (params, callbacks) => {
      onSendPrompt?.(params.sessionId, params.text)
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 'turn-1' })
      callbacks.onEvent(params.sessionId, { type: 'text.delta', text: `echo:${params.text}` })
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: 'turn-1',
        stopReason: 'end_turn'
      })
    }),
    setMode: vi.fn(async () => {}),
    respondApproval: vi.fn(async () => {}),
    abortTurn: vi.fn(async () => {}),
    compactSession: vi.fn(async () => ({ method: 'noop' })),
    closeSession: vi.fn(async () => {}),
    disposeAll: vi.fn(async () => {})
  }
}

async function rpcCall(
  endpoint: HostMcpEndpoint,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>
): Promise<{ status: number; json: Record<string, unknown> | null; headers: Headers }> {
  const res = await fetch(endpoint.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${endpoint.token}`,
      ...extraHeaders
    },
    body: JSON.stringify(body)
  })
  const text = await res.text()
  return {
    status: res.status,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : null,
    headers: res.headers
  }
}

async function callTool(
  endpoint: HostMcpEndpoint,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ isError: boolean; payload: Record<string, unknown> }> {
  const { status, json } = await rpcCall(endpoint, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args }
  })
  expect(status).toBe(200)
  const result = (json?.result ?? {}) as {
    isError?: boolean
    content?: Array<{ type: string; text: string }>
  }
  const text = result.content?.[0]?.text ?? '{}'
  return {
    isError: result.isError === true,
    payload: JSON.parse(text) as Record<string, unknown>
  }
}

afterEach(async () => {
  while (activeCores.length > 0) {
    const core = activeCores.pop()!
    await core.dispose()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('PatchbayHostMcpServer protocol, security & session tools', () => {
  it('enforces Bearer auth, blocks Origin header, and speaks Streamable HTTP MCP', async () => {
    const dataRoot = makeTempDir('pb-host-mcp-data-')
    const repoDir = makeTempDir('pb-host-mcp-repo-')
    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { agy: createFakeAdapter('agy'), codex: createFakeAdapter('codex') }
    })
    activeCores.push(core)

    const project = core.createProject({ name: 'Demo', rootPath: repoDir })
    const session = core.createSession({ projectId: project.id, title: 'Origin Session', mode: 'auto' })
    const endpoint = await core.hostMcp.issueSessionEndpoint(session.id)
    expect(endpoint).not.toBeNull()

    // Unauthorized without header
    const noAuth = await fetch(endpoint!.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
    })
    expect(noAuth.status).toBe(401)

    // Wrong bearer token
    const badAuth = await fetch(endpoint!.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
    })
    expect(badAuth.status).toBe(401)

    // Browser Origin rejected
    const withOrigin = await fetch(endpoint!.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${endpoint!.token}`,
        Origin: 'http://evil.example'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
    })
    expect(withOrigin.status).toBe(403)

    // Streamable HTTP verbs
    const getRes = await fetch(endpoint!.url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${endpoint!.token}` }
    })
    expect(getRes.status).toBe(405)
    expect(getRes.headers.get('allow')).toContain('POST')

    const delRes = await fetch(endpoint!.url, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${endpoint!.token}` }
    })
    expect(delRes.status).toBe(204)

    // Notification -> 202 Accepted
    const notif = await rpcCall(endpoint!, {
      jsonrpc: '2.0',
      method: 'notifications/initialized'
    })
    expect(notif.status).toBe(202)

    // Initialize + tools/list
    const init = await rpcCall(endpoint!, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18' }
    })
    expect(init.status).toBe(200)
    expect(init.headers.get('mcp-session-id')).toBe(`patchbay-${session.id}`)
    expect((init.json?.result as Record<string, unknown>)?.protocolVersion).toBe('2025-06-18')

    const list = await rpcCall(endpoint!, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const tools = ((list.json?.result as { tools?: Array<{ name: string }> })?.tools ?? []).map(
      (t) => t.name
    )
    expect(tools).toEqual(
      expect.arrayContaining([
        'create_session',
        'list_sessions',
        'get_session',
        'update_session',
        'list_projects'
      ])
    )

    // Revoking token immediately blocks access
    core.hostMcp.revokeSessionEndpoint(session.id)
    const afterRevoke = await rpcCall(endpoint!, { jsonrpc: '2.0', id: 3, method: 'ping' })
    expect(afterRevoke.status).toBe(401)
  })

  it('creates an independent top-level session, submits initial prompt asynchronously, and broadcasts workspace refresh', async () => {
    const dataRoot = makeTempDir('pb-host-create-data-')
    const repoDir = makeTempDir('pb-host-create-repo-')
    const promptLog: Array<{ sessionId: string; text: string }> = []
    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: {
        agy: createFakeAdapter('agy', (sid, text) => promptLog.push({ sessionId: sid, text })),
        codex: createFakeAdapter('codex', (sid, text) => promptLog.push({ sessionId: sid, text }))
      }
    })
    activeCores.push(core)

    const project = core.createProject({ name: 'Patchbay', rootPath: repoDir, defaultMode: 'auto' })
    const caller = core.createSession({ projectId: project.id, title: 'Main Chat', mode: 'auto' })
    const endpoint = (await core.hostMcp.issueSessionEndpoint(caller.id))!

    const events: EventEnvelope[] = []
    core.subscribeSessionEvents((env) => events.push(env))

    const res = await callTool(endpoint, 'create_session', {
      title: 'Follow-up Task',
      prompt: [{ text: 'Implement feature X' }],
      tags: ['feature', SIDE_CHAT_INTERNAL_TAG, 'feature']
    })

    expect(res.isError).toBe(false)
    expect(res.payload.ok).toBe(true)
    expect(res.payload.promptSubmitted).toBe(true)
    const created = res.payload.session as Record<string, unknown>
    expect(created.projectId).toBe(project.id)
    expect(created.title).toBe('Follow-up Task')
    expect(created.tags).toEqual(['feature'])

    const dbSession = core.repo.getSession(String(created.id))
    expect(dbSession).not.toBeNull()
    expect(dbSession?.parentSessionId).toBeNull()
    expect(dbSession?.tags).toEqual(['feature'])

    // Verify immediate workspace-refresh event was emitted for the new session
    expect(
      events.some(
        (e) =>
          e.sessionId === String(created.id) &&
          e.event.type === 'session.meta' &&
          e.event.title === 'Follow-up Task'
      )
    ).toBe(true)

    // Allow microtasks for background prompt to finish
    await vi.waitFor(() => {
      expect(promptLog).toEqual([{ sessionId: String(created.id), text: 'Implement feature X' }])
    })
    const messages = core.getSessionMessages(String(created.id))
    expect(messages[0]?.role).toBe('user')
    expect(messages[0]?.content).toBe('Implement feature X')
  })

  it('prevents turbo escalation from non-turbo sessions and enforces per-session rate limit', async () => {
    const dataRoot = makeTempDir('pb-host-sec-data-')
    const repoDir = makeTempDir('pb-host-sec-repo-')
    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { agy: createFakeAdapter('agy'), codex: createFakeAdapter('codex') }
    })
    activeCores.push(core)

    const project = core.createProject({ name: 'SecRepo', rootPath: repoDir })
    const caller = core.createSession({
      projectId: project.id,
      title: 'Standard Chat',
      mode: 'approve-edits'
    })
    const endpoint = (await core.hostMcp.issueSessionEndpoint(caller.id))!

    const res = await callTool(endpoint, 'create_session', {
      title: 'Escalation Attempt',
      mode: 'turbo'
    })
    expect(res.isError).toBe(false)
    expect((res.payload.session as Record<string, unknown>).mode).toBe('approve-edits')
    expect(typeof res.payload.warning).toBe('string')

    // Rate limit: 9 more succeed (total 10), 11th fails
    for (let i = 0; i < 9; i++) {
      const ok = await callTool(endpoint, 'create_session', { title: `Batch ${i}` })
      expect(ok.isError).toBe(false)
    }
    const limited = await callTool(endpoint, 'create_session', { title: 'Batch Overflow' })
    expect(limited.isError).toBe(true)
    expect(String(limited.payload.error)).toContain('过于频繁')
  })

  it('supports list_sessions, get_session, update_session, and list_projects while hiding internal side chats', async () => {
    const dataRoot = makeTempDir('pb-host-crud-data-')
    const repoDir = makeTempDir('pb-host-crud-repo-')
    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { agy: createFakeAdapter('agy'), codex: createFakeAdapter('codex') }
    })
    activeCores.push(core)

    const project = core.createProject({ name: 'Alpha', rootPath: repoDir })
    const group = core.createSessionGroup({ projectId: project.id, name: 'Sprint 1' })
    const caller = core.createSession({ projectId: project.id, title: 'Caller' })
    const sideChat = core.createSession({ projectId: project.id, title: 'Hidden Side' })
    core.updateSession(sideChat.id, { tags: [SIDE_CHAT_INTERNAL_TAG] })

    const endpoint = (await core.hostMcp.issueSessionEndpoint(caller.id))!

    const listed = await callTool(endpoint, 'list_sessions', {})
    expect(listed.isError).toBe(false)
    const ids = ((listed.payload.sessions as Array<{ id: string }>) ?? []).map((s) => s.id)
    expect(ids).toContain(caller.id)
    expect(ids).not.toContain(sideChat.id)

    const hiddenGet = await callTool(endpoint, 'get_session', { sessionId: sideChat.id })
    expect(hiddenGet.isError).toBe(true)

    const updated = await callTool(endpoint, 'update_session', {
      title: 'Renamed Caller',
      pinned: true,
      tags: ['review', SIDE_CHAT_INTERNAL_TAG],
      groupId: group.id
    })
    expect(updated.isError).toBe(false)
    const updSession = updated.payload.session as Record<string, unknown>
    expect(updSession.title).toBe('Renamed Caller')
    expect(updSession.pinned).toBe(true)
    expect(updSession.tags).toEqual(['review'])
    expect(updSession.groupId).toBe(group.id)

    const fetched = await callTool(endpoint, 'get_session', {})
    expect(fetched.isError).toBe(false)
    expect((fetched.payload.session as Record<string, unknown>).title).toBe('Renamed Caller')

    const projects = await callTool(endpoint, 'list_projects', {})
    expect(projects.isError).toBe(false)
    expect(projects.payload.currentProjectId).toBe(project.id)
    expect((projects.payload.projects as Array<{ id: string }>)[0]?.id).toBe(project.id)
  })

  it('resolves agy tier aliases with Helium preferred for flash and without matching xhigh as high', () => {
    const models = [
      { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      { id: 'gemini-helium-xhigh', label: 'Gemini Helium (XHigh)' },
      { id: 'gemini-helium-high', label: 'Gemini Helium (High)' },
      { id: 'gemini-helium-medium', label: 'Gemini Helium (Medium)' },
      { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
      { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)' }
    ]

    expect(resolveTierAliasModel('flash', 'agy', models)).toBe('gemini-helium-high')
    expect(resolveTierAliasModel('flash_lite', 'agy', models)).toBe('gemini-4-hydrogen-high')
    expect(resolveTierAliasModel('pro', 'agy', models)).toBe('gemini-4-neon-high')
    expect(resolveTierAliasModel('gemini-helium-medium', 'agy', models)).toBe(
      'gemini-helium-medium'
    )

    const withoutHelium = [
      { id: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)' },
      { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' }
    ]
    expect(resolveTierAliasModel('flash', 'agy', withoutHelium)).toBe('gemini-4-hydrogen-high')

    const onlyHelium = models.filter((m) => m.id.includes('helium'))
    expect(resolveTierAliasModel('flash_lite', 'agy', onlyHelium)).toBe('gemini-helium-xhigh')

    expect(resolveTierAliasModel('flash', 'agy', [])).toBeUndefined()
    expect(resolveTierAliasModel('flash', 'codex', models)).toBe('flash')
  })
})

class FakeAgyMcpPeer extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid = 61234
  exitCode: number | null = null
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = []
  readonly responses: Array<{ id: string | number; result: unknown }> = []
  private sessionNewAttempts = 0

  constructor(
    private readonly opts: {
      httpMcp?: boolean
      systemPromptAppend?: boolean
      rejectMcpSessionNewOnce?: boolean
    } = {}
  ) {
    super()
    this.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) {
        if (!line.trim()) continue
        const msg = JSON.parse(line) as JsonRpcMessage
        if (msg.id !== undefined && !msg.method) {
          this.responses.push({ id: msg.id, result: msg.result })
          continue
        }
        if (msg.id === undefined || !msg.method) continue
        const params = (msg.params ?? {}) as Record<string, unknown>
        this.requests.push({ method: msg.method, params })

        if (msg.method === 'initialize') {
          this.stdout.write(
            JSON.stringify({
              id: msg.id,
              result: {
                agentCapabilities: {
                  mcpCapabilities: { http: this.opts.httpMcp !== false },
                  _meta: {
                    antigravity: {
                      systemPrompt: { append: this.opts.systemPromptAppend !== false }
                    }
                  }
                }
              }
            }) + '\n'
          )
        } else if (msg.method === 'session/new') {
          this.sessionNewAttempts++
          if (this.opts.rejectMcpSessionNewOnce && this.sessionNewAttempts === 1) {
            this.stdout.write(
              JSON.stringify({ id: msg.id, error: { code: -32602, message: 'mcpServers unsupported' } }) +
                '\n'
            )
          } else {
            this.stdout.write(
              JSON.stringify({ id: msg.id, result: { sessionId: 'agy-mcp-ext-1' } }) + '\n'
            )
          }
        } else {
          this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
        }
      }
    })
  }

  sendPermissionRequest(id: number, toolCall: Record<string, unknown>): void {
    this.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'session/request_permission',
        params: {
          sessionId: 'agy-mcp-ext-1',
          toolCall,
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
          ]
        }
      }) + '\n'
    )
  }

  kill = vi.fn(() => {
    this.exitCode = 0
    this.emit('exit', 0, null)
    return true
  })
}

class FakeCodexMcpPeer extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid = 61235
  exitCode: number | null = null
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = []

  constructor() {
    super()
    this.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) {
        if (!line.trim()) continue
        const msg = JSON.parse(line) as JsonRpcMessage
        if (msg.id === undefined || !msg.method) continue
        const params = (msg.params ?? {}) as Record<string, unknown>
        this.requests.push({ method: msg.method, params })
        if (msg.method === 'initialize') {
          this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
        } else if (msg.method === 'thread/start') {
          this.stdout.write(
            JSON.stringify({ id: msg.id, result: { thread: { id: 'codex-thread-1' } } }) + '\n'
          )
        } else {
          this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
        }
      }
    })
  }

  kill = vi.fn(() => {
    this.exitCode = 0
    this.emit('exit', 0, null)
    return true
  })
}

describe('AgyAcpAdapter & CodexAppServerAdapter host MCP wiring', () => {
  const sampleEndpoint: HostMcpEndpoint = {
    serverName: PATCHBAY_HOST_MCP_SERVER_NAME,
    url: 'http://127.0.0.1:45678/mcp/sessions/sess-1',
    token: 'secret-tok-123',
    headers: [{ name: 'Authorization', value: 'Bearer secret-tok-123' }],
    systemInstruction: 'Use patchbay MCP tools.'
  }

  it('extracts ACP capabilities and attaches mcpServers + systemPrompt.append, with fallback on rejection', async () => {
    expect(
      extractAgyHttpMcpCapability({ agentCapabilities: { mcpCapabilities: { http: true } } })
    ).toBe(true)
    expect(
      extractAgySystemPromptAppendCapability({
        agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } }
      })
    ).toBe(true)

    const peer1 = new FakeAgyMcpPeer()
    const adapter1 = new AgyAcpAdapter({
      resolveHostMcp: async () => sampleEndpoint,
      clientOptions: {
        spawnFn: () => peer1,
        killProcessTree: async (_pid, fb) => { fb?.() },
        killProcessTreeSync: (_pid, fb) => { fb?.() }
      }
    })

    await adapter1.ensureSession(
      { sessionId: 'sess-1', cwd: process.cwd(), mode: 'auto' },
      { onEvent: () => {} }
    )
    const sessionNew = peer1.requests.find((r) => r.method === 'session/new')
    expect(sessionNew?.params.mcpServers).toEqual([
      {
        type: 'http',
        name: 'patchbay',
        url: sampleEndpoint.url,
        headers: sampleEndpoint.headers
      }
    ])
    expect(sessionNew?.params._meta).toEqual({
      antigravity: { systemPrompt: { append: sampleEndpoint.systemInstruction } }
    })
    await adapter1.disposeAll()

    // Fallback when session/new rejects mcpServers
    const peer2 = new FakeAgyMcpPeer({ rejectMcpSessionNewOnce: true })
    const warnings: UnifiedEvent[] = []
    const adapter2 = new AgyAcpAdapter({
      resolveHostMcp: async () => sampleEndpoint,
      clientOptions: {
        spawnFn: () => peer2,
        killProcessTree: async (_pid, fb) => { fb?.() },
        killProcessTreeSync: (_pid, fb) => { fb?.() }
      }
    })
    await adapter2.ensureSession(
      { sessionId: 'sess-2', cwd: process.cwd(), mode: 'auto' },
      { onEvent: (_sid, ev) => warnings.push(ev) }
    )
    const newCalls = peer2.requests.filter((r) => r.method === 'session/new')
    expect(newCalls).toHaveLength(2)
    expect(newCalls[1]?.params.mcpServers).toEqual([])
    expect(warnings.some((e) => e.type === 'warning')).toBe(true)
    await adapter2.disposeAll()
  })

  it('auto-approves read-only host tools in read-only mode, auto-approves create_session in auto mode, and prompts cleanly in approve-edits mode', async () => {
    const peer = new FakeAgyMcpPeer()
    const events: UnifiedEvent[] = []
    const adapter = new AgyAcpAdapter({
      resolveHostMcp: async () => sampleEndpoint,
      clientOptions: {
        spawnFn: () => peer,
        killProcessTree: async (_pid, fb) => { fb?.() },
        killProcessTreeSync: (_pid, fb) => { fb?.() }
      }
    })

    await adapter.ensureSession(
      { sessionId: 'sess-perm', cwd: process.cwd(), mode: 'read-only' },
      { onEvent: (_sid, ev) => events.push(ev) }
    )

    // Read-only host MCP tool auto-approved even in read-only mode
    peer.sendPermissionRequest(901, {
      name: 'call_mcp_tool',
      kind: 'execute',
      title: 'MCP Tool list_sessions',
      rawInput: { ServerName: 'patchbay', ToolName: 'list_sessions', Arguments: {} }
    })
    await vi.waitFor(() => {
      expect(peer.responses.some((r) => r.id === 901)).toBe(true)
    })
    expect(peer.responses.find((r) => r.id === 901)?.result).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow' }
    })

    // Switch to auto -> create_session auto-approved
    await adapter.setMode('sess-perm', 'auto')
    peer.sendPermissionRequest(902, {
      name: 'call_mcp_tool',
      kind: 'execute',
      title: 'MCP Tool create_session',
      rawInput: {
        ServerName: 'patchbay',
        ToolName: 'create_session',
        Arguments: { title: 'Auto Child' }
      }
    })
    await vi.waitFor(() => {
      expect(peer.responses.some((r) => r.id === 902)).toBe(true)
    })
    expect(peer.responses.find((r) => r.id === 902)?.result).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow' }
    })

    // Switch to approve-edits -> create_session surfaces clean approval request
    await adapter.setMode('sess-perm', 'approve-edits')
    peer.sendPermissionRequest(903, {
      name: 'call_mcp_tool',
      kind: 'execute',
      title: 'MCP Tool create_session',
      rawInput: {
        ServerName: 'patchbay',
        ToolName: 'create_session',
        Arguments: { title: 'Manual Review' }
      }
    })
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'approval.request')).toBe(true)
    })
    const approval = events.find((e) => e.type === 'approval.request')
    expect(approval && approval.type === 'approval.request' ? approval.summary : '').toBe(
      'Patchbay：新建会话「Manual Review」'
    )
    expect(approval && approval.type === 'approval.request' ? approval.kind : '').toBe('other')

    await adapter.disposeAll()
  })

  it('passes Codex host MCP URL via thread/start config without CLI -c flags, token strictly via env, and developerInstructions via thread/start', async () => {
    let capturedArgs: string[] = []
    let capturedEnv: NodeJS.ProcessEnv | undefined
    const peer = new FakeCodexMcpPeer()
    const adapter = new CodexAppServerAdapter({
      resolveHostMcp: async () => sampleEndpoint,
      clientOptions: {
        spawnFn: (_cmd, args, opts) => {
          capturedArgs = [...args]
          capturedEnv = opts.env
          return peer
        },
        killProcessTree: async (_pid, fb) => { fb?.() },
        killProcessTreeSync: (_pid, fb) => { fb?.() }
      }
    })

    await adapter.ensureSession(
      { sessionId: 'sess-codex-1', cwd: process.cwd(), mode: 'approve-edits' },
      { onEvent: () => {} }
    )

    expect(capturedArgs).toEqual(['app-server'])
    expect(capturedArgs).not.toContain('-c')
    expect(capturedArgs).not.toContain('--config')
    // Token must NEVER appear in command-line args
    expect(capturedArgs.join(' ')).not.toContain(sampleEndpoint.token)
    expect(capturedEnv?.[PATCHBAY_HOST_MCP_TOKEN_ENV_VAR]).toBe(sampleEndpoint.token)

    const startReq = peer.requests.find((r) => r.method === 'thread/start')
    expect(startReq?.params.config).toEqual({
      'mcp_servers.patchbay.url': sampleEndpoint.url,
      'mcp_servers.patchbay.bearer_token_env_var': PATCHBAY_HOST_MCP_TOKEN_ENV_VAR
    })
    expect(JSON.stringify(startReq?.params ?? {})).not.toContain(sampleEndpoint.token)
    expect(startReq?.params.developerInstructions).toBe(sampleEndpoint.systemInstruction)
    await adapter.disposeAll()
  })

  it('classifies Patchbay host MCP tool calls as non-mutating for diff tracking', () => {
    expect(
      extractPatchbayHostMcpCall({
        name: 'call_mcp_tool',
        rawInput: { ServerName: 'patchbay', ToolName: 'create_session', Arguments: { title: 'A' } }
      })
    ).toEqual({ toolName: 'create_session', arguments: { title: 'A' } })

    expect(
      classifyAgyToolCall({
        name: 'call_mcp_tool',
        kind: 'execute',
        rawInput: { ServerName: 'patchbay', ToolName: 'create_session', Arguments: { title: 'A' } }
      })
    ).toEqual({ kind: 'none' })

    expect(
      classifyCodexItem({
        type: 'mcpToolCall',
        server: 'patchbay',
        tool: 'create_session'
      })
    ).toEqual({ kind: 'none' })
  })
})
