import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildCodexHostMcpConfig,
  classifyCodexTurnError,
  CodexAppServerAdapter,
  extractCodexUserInputQuestions,
  formatCodexCommandApprovalSummary,
  formatCodexModelReroutedWarning,
  formatCodexPermissionsApprovalSummary,
  isUnsupportedThreadConfigError
} from '@core/adapters/codex/CodexAppServerAdapter'
import type { JsonRpcStdioChildProcess } from '@core/adapters/JsonRpcStdioClient'
import {
  PATCHBAY_HOST_MCP_SERVER_NAME,
  PATCHBAY_HOST_MCP_TOKEN_ENV_VAR,
  type HostMcpEndpoint
} from '@core/mcp/PatchbayHostMcpServer'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { createChatStore } from '@renderer/utils/chatStoreFactory'
import { extractStructuredQuestionAnswers, normalizeQuestionItems } from '@renderer/utils/agentQuestionHelpers'
import type { EventEnvelope, UnifiedEvent } from '@shared/events'

const SAMPLE_MCP: HostMcpEndpoint = {
  serverName: PATCHBAY_HOST_MCP_SERVER_NAME,
  url: 'http://127.0.0.1:43123/mcp/sessions/sess-1',
  token: 'secret-host-mcp-token-xyz',
  headers: [{ name: 'Authorization', value: 'Bearer secret-host-mcp-token-xyz' }],
  systemInstruction: 'Use patchbay MCP tools when asked.'
}

class FakeCodexServerChild extends EventEmitter implements JsonRpcStdioChildProcess {
  public readonly pid = 48175
  public exitCode: number | null = null
  public killed = false
  public readonly stdin = new PassThrough()
  public readonly stdout = new PassThrough()
  public readonly stderr = new PassThrough()
  public readonly requests: Array<{ id?: string | number; method: string; params: Record<string, unknown> }> = []
  public readonly clientResponses: Array<{ id: string | number; result?: unknown; error?: unknown }> = []
  private readonly rejectConfigOnce: Set<string>
  private readonly rejectedOnce = new Set<string>()
  private buf = ''

  constructor(opts?: { rejectConfigOn?: Array<'thread/start' | 'thread/resume'> }) {
    super()
    this.rejectConfigOnce = new Set(opts?.rejectConfigOn ?? [])
    this.stdin.on('data', (chunk) => {
      this.buf += chunk.toString('utf8')
      let nl = this.buf.indexOf('\n')
      while (nl >= 0) {
        const line = this.buf.slice(0, nl).trim()
        this.buf = this.buf.slice(nl + 1)
        if (line) this.handleInbound(JSON.parse(line) as Record<string, unknown>)
        nl = this.buf.indexOf('\n')
      }
    })
  }

  private sendJson(payload: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`)
  }

  public sendServerRequest(id: string | number, method: string, params: Record<string, unknown>): void {
    this.sendJson({ jsonrpc: '2.0', id, method, params })
  }

  public sendNotification(method: string, params: Record<string, unknown>): void {
    this.sendJson({ jsonrpc: '2.0', method, params })
  }

  private handleInbound(msg: Record<string, unknown>): void {
    if (typeof msg.method === 'string') {
      const id = msg.id as string | number | undefined
      const params = (msg.params ?? {}) as Record<string, unknown>
      this.requests.push({ id, method: msg.method, params })

      if (msg.method === 'initialize' && id !== undefined) {
        this.sendJson({ jsonrpc: '2.0', id, result: { userAgent: 'codex/0.175.0' } })
        return
      }
      if (msg.method === 'thread/start' && id !== undefined) {
        if (
          this.rejectConfigOnce.has('thread/start') &&
          params.config !== undefined &&
          !this.rejectedOnce.has('thread/start')
        ) {
          this.rejectedOnce.add('thread/start')
          this.sendJson({
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Invalid params: unknown field `config`' }
          })
          return
        }
        this.sendJson({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-started-1' } } })
        return
      }
      if (msg.method === 'thread/resume' && id !== undefined) {
        if (
          this.rejectConfigOnce.has('thread/resume') &&
          params.config !== undefined &&
          !this.rejectedOnce.has('thread/resume')
        ) {
          this.rejectedOnce.add('thread/resume')
          this.sendJson({
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Invalid params: unsupported config field' }
          })
          return
        }
        this.sendJson({
          jsonrpc: '2.0',
          id,
          result: { thread: { id: String(params.threadId ?? 'thr-resumed-1') } }
        })
        return
      }
      if (msg.method === 'model/list' && id !== undefined) {
        this.sendJson({ jsonrpc: '2.0', id, result: { data: [] } })
        return
      }
      if (msg.method === 'turn/start' && id !== undefined) {
        this.sendJson({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-1' } } })
        this.sendNotification('turn/started', { turn: { id: 'turn-1' } })
        return
      }
      return
    }

    if (msg.id !== undefined) {
      this.clientResponses.push({
        id: msg.id as string | number,
        result: msg.result,
        error: msg.error
      })
    }
  }

  public kill(): boolean {
    if (this.killed) return true
    this.killed = true
    this.exitCode = 0
    this.emit('close', 0, null)
    return true
  }
}

const tempDirs: string[] = []
const coresToClose: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (coresToClose.length > 0) {
    const core = coresToClose.pop()!
    await core.dispose().catch(() => {})
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('P8.1 Codex 0.175 config migration & graceful fallback', () => {
  it('injects host MCP via thread/start and thread/resume config without CLI -c flags and keeps experimentalApi=false', async () => {
    const capturedArgsList: string[][] = []
    const capturedEnvs: Array<NodeJS.ProcessEnv | undefined> = []
    const peers: FakeCodexServerChild[] = []

    const adapter = new CodexAppServerAdapter({
      resolveHostMcp: async () => SAMPLE_MCP,
      clientOptions: {
        spawnFn: (_cmd, args, opts) => {
          capturedArgsList.push([...args])
          capturedEnvs.push(opts.env)
          const peer = new FakeCodexServerChild()
          peers.push(peer)
          return peer
        },
        killProcessTree: async (_pid, fb) => { fb?.() },
        killProcessTreeSync: (_pid, fb) => { fb?.() }
      }
    })

    // 1. Fresh thread/start
    await adapter.ensureSession(
      { sessionId: 's-start', cwd: process.cwd(), mode: 'approve-edits' },
      { onEvent: () => {} }
    )
    expect(capturedArgsList[0]).toEqual(['app-server'])
    expect(capturedEnvs[0]?.[PATCHBAY_HOST_MCP_TOKEN_ENV_VAR]).toBe(SAMPLE_MCP.token)

    const initReq = peers[0]!.requests.find((r) => r.method === 'initialize')
    expect((initReq?.params.capabilities as Record<string, unknown>)?.experimentalApi).toBe(false)

    const startReq = peers[0]!.requests.find((r) => r.method === 'thread/start')
    expect(startReq?.params.config).toEqual(buildCodexHostMcpConfig(SAMPLE_MCP))
    expect(startReq?.params.developerInstructions).toBe(SAMPLE_MCP.systemInstruction)
    expect(JSON.stringify(startReq?.params)).not.toContain(SAMPLE_MCP.token)

    // 2. Resumed thread/resume
    await adapter.ensureSession(
      {
        sessionId: 's-resume',
        cwd: process.cwd(),
        mode: 'approve-edits',
        externalSessionId: 'thr-existing-99'
      },
      { onEvent: () => {} }
    )
    expect(capturedArgsList[1]).toEqual(['app-server'])
    const resumeReq = peers[1]!.requests.find((r) => r.method === 'thread/resume')
    expect(resumeReq?.params.config).toEqual(buildCodexHostMcpConfig(SAMPLE_MCP))
    expect(resumeReq?.params.developerInstructions).toBe(SAMPLE_MCP.systemInstruction)

    await adapter.disposeAll()
  })

  it('falls back safely without config and emits non-fatal warning when server rejects thread/start or thread/resume config', async () => {
    expect(isUnsupportedThreadConfigError(new Error('unknown field `config`'))).toBe(true)
    expect(isUnsupportedThreadConfigError(new Error('Invalid params: unsupported config'))).toBe(true)
    expect(isUnsupportedThreadConfigError(new Error('thread not found'))).toBe(false)

    // Fallback on thread/start
    const startPeer = new FakeCodexServerChild({ rejectConfigOn: ['thread/start'] })
    const startEvents: UnifiedEvent[] = []
    const startAdapter = new CodexAppServerAdapter({
      resolveHostMcp: async () => SAMPLE_MCP,
      clientOptions: {
        spawnFn: () => startPeer,
        killProcessTree: async (_pid, fb) => { fb?.() },
        killProcessTreeSync: (_pid, fb) => { fb?.() }
      }
    })
    const thrId1 = await startAdapter.ensureSession(
      { sessionId: 's-fb-start', cwd: process.cwd(), mode: 'approve-edits' },
      { onEvent: (_sid, ev) => startEvents.push(ev) }
    )
    expect(thrId1).toBe('thr-started-1')
    const startReqs = startPeer.requests.filter((r) => r.method === 'thread/start')
    expect(startReqs).toHaveLength(2)
    expect(startReqs[0]!.params.config).toBeDefined()
    expect(startReqs[1]!.params.config).toBeUndefined()
    expect(startReqs[1]!.params.developerInstructions).toBeUndefined()
    expect(startEvents.some((e) => e.type === 'warning' && e.message.includes('降级'))).toBe(true)
    await startAdapter.disposeAll()

    // Fallback on thread/resume
    const resumePeer = new FakeCodexServerChild({ rejectConfigOn: ['thread/resume'] })
    const resumeEvents: UnifiedEvent[] = []
    const resumeAdapter = new CodexAppServerAdapter({
      resolveHostMcp: async () => SAMPLE_MCP,
      clientOptions: {
        spawnFn: () => resumePeer,
        killProcessTree: async (_pid, fb) => { fb?.() },
        killProcessTreeSync: (_pid, fb) => { fb?.() }
      }
    })
    const thrId2 = await resumeAdapter.ensureSession(
      {
        sessionId: 's-fb-resume',
        cwd: process.cwd(),
        mode: 'approve-edits',
        externalSessionId: 'thr-old-7'
      },
      { onEvent: (_sid, ev) => resumeEvents.push(ev) }
    )
    expect(thrId2).toBe('thr-old-7')
    const resumeReqs = resumePeer.requests.filter((r) => r.method === 'thread/resume')
    expect(resumeReqs).toHaveLength(2)
    expect(resumeReqs[0]!.params.config).toBeDefined()
    expect(resumeReqs[1]!.params.config).toBeUndefined()
    expect(resumeEvents.some((e) => e.type === 'warning' && e.message.includes('降级'))).toBe(true)
    await resumeAdapter.disposeAll()
  })
})

describe('P8.1 Codex server requests: permissions, command kinds, network, serverRequest/resolved, requestUserInput', () => {
  it('handles item/permissions/requestApproval across allow, deny, read-only lock, and turbo modes', async () => {
    const peer = new FakeCodexServerChild()
    const events: UnifiedEvent[] = []
    const adapter = new CodexAppServerAdapter({
      clientOptions: {
        spawnFn: () => peer,
        killProcessTree: async (_pid, fb) => { fb?.() },
        killProcessTreeSync: (_pid, fb) => { fb?.() }
      }
    })

    await adapter.ensureSession(
      { sessionId: 's-perm', cwd: process.cwd(), mode: 'approve-edits' },
      { onEvent: (_sid, ev) => events.push(ev) }
    )

    const permPayload = {
      threadId: 'thr-started-1',
      turnId: 'turn-1',
      itemId: 'item-perm-1',
      environmentId: null,
      startedAtMs: Date.now(),
      cwd: 'D:\\repos\\patchbay',
      reason: '需要下载构建依赖',
      permissions: {
        network: { enabled: true },
        fileSystem: {
          read: ['C:\\shared\\cache'],
          write: ['D:\\repos\\patchbay\\out']
        }
      }
    }

    // 1. approve-edits -> allow
    peer.sendServerRequest(501, 'item/permissions/requestApproval', permPayload)
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'approval.request')).toBe(true)
    })
    const req1 = events.find((e) => e.type === 'approval.request')
    expect(req1?.type).toBe('approval.request')
    if (req1?.type === 'approval.request') {
      expect(req1.kind).toBe('other')
      expect(req1.summary).toContain('写入目录')
      expect(req1.summary).toContain('网络访问')
      expect(req1.summary).toContain('需要下载构建依赖')
      // Invariant #4: never leak raw protocol keys
      expect(JSON.stringify(req1.rawPayload)).not.toContain('thr-started-1')
      expect(JSON.stringify(req1.rawPayload)).not.toContain('startedAtMs')

      await adapter.respondApproval('s-perm', req1.requestId, 'allow')
    }
    const respAllow = peer.clientResponses.find((r) => r.id === 501)
    expect(respAllow?.result).toEqual({
      permissions: {
        network: { enabled: true },
        fileSystem: {
          read: ['C:\\shared\\cache'],
          write: ['D:\\repos\\patchbay\\out']
        }
      },
      scope: 'turn'
    })

    // 2. approve-edits -> deny returns empty permissions profile
    events.length = 0
    peer.sendServerRequest(502, 'item/permissions/requestApproval', permPayload)
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'approval.request')).toBe(true)
    })
    const req2 = events.find((e) => e.type === 'approval.request')
    if (req2?.type === 'approval.request') {
      await adapter.respondApproval('s-perm', req2.requestId, 'deny')
    }
    expect(peer.clientResponses.find((r) => r.id === 502)?.result).toEqual({
      permissions: {},
      scope: 'turn'
    })

    // 3. read-only mode -> auto-declines immediately with empty permissions & Chinese warning
    events.length = 0
    await adapter.setMode('s-perm', 'read-only')
    peer.sendServerRequest(503, 'item/permissions/requestApproval', permPayload)
    await vi.waitFor(() => {
      expect(peer.clientResponses.some((r) => r.id === 503)).toBe(true)
    })
    expect(peer.clientResponses.find((r) => r.id === 503)?.result).toEqual({
      permissions: {},
      scope: 'turn'
    })
    expect(events.some((e) => e.type === 'approval.request')).toBe(false)
    expect(events.some((e) => e.type === 'warning' && e.message.includes('只读模式锁'))).toBe(true)

    // 4. turbo mode -> auto-accepts with requested permissions
    events.length = 0
    await adapter.setMode('s-perm', 'turbo')
    peer.sendServerRequest(504, 'item/permissions/requestApproval', permPayload)
    await vi.waitFor(() => {
      expect(peer.clientResponses.some((r) => r.id === 504)).toBe(true)
    })
    expect(peer.clientResponses.find((r) => r.id === 504)?.result).toEqual({
      permissions: {
        network: { enabled: true },
        fileSystem: {
          read: ['C:\\shared\\cache'],
          write: ['D:\\repos\\patchbay\\out']
        }
      },
      scope: 'turn'
    })
    expect(events.some((e) => e.type === 'approval.request')).toBe(false)

    // File-only permission summary maps kind='file'
    const fileOnly = formatCodexPermissionsApprovalSummary({
      permissions: {
        fileSystem: {
          read: null,
          write: null,
          entries: [{ path: { type: 'path', path: '/tmp/out' }, access: 'write' }]
        },
        network: null
      }
    })
    expect(fileOnly.kind).toBe('file')
    expect(fileOnly.summary).toContain('/tmp/out')

    await adapter.disposeAll()
  })

  it('formats writeStdin, humanCommand, and networkApprovalContext clearly while keeping rawPayload sanitized', async () => {
    expect(
      formatCodexCommandApprovalSummary({
        kind: 'writeStdin',
        command: 'yes',
        reason: 'Confirm migration'
      })
    ).toEqual({
      summary: '[终端输入] yes',
      actionKind: 'writeStdin'
    })

    expect(
      formatCodexCommandApprovalSummary({
        kind: 'humanCommand',
        command: 'npm publish'
      })
    ).toEqual({
      summary: '[人工命令] npm publish',
      actionKind: 'humanCommand'
    })

    expect(
      formatCodexCommandApprovalSummary({
        kind: 'command',
        command: 'curl https://api.github.com/repos',
        networkApprovalContext: { host: 'api.github.com', protocol: 'https' }
      })
    ).toEqual({
      summary: '[网络访问 https://api.github.com] curl https://api.github.com/repos',
      actionKind: 'command',
      networkHost: 'api.github.com'
    })

    // Live adapter read-only interception & rawPayload redaction
    const peer = new FakeCodexServerChild()
    const events: UnifiedEvent[] = []
    const adapter = new CodexAppServerAdapter({
      clientOptions: {
        spawnFn: () => peer,
        killProcessTree: async (_pid, fb) => { fb?.() },
        killProcessTreeSync: (_pid, fb) => { fb?.() }
      }
    })
    await adapter.ensureSession(
      { sessionId: 's-cmd', cwd: process.cwd(), mode: 'approve-edits' },
      { onEvent: (_sid, ev) => events.push(ev) }
    )
    peer.sendServerRequest(601, 'item/commandExecution/requestApproval', {
      kind: 'writeStdin',
      threadId: 'thr-secret-id',
      turnId: 'turn-1',
      itemId: 'item-1',
      startedAtMs: 123456,
      command: 'y\n',
      networkApprovalContext: { host: 'registry.npmjs.org', protocol: 'https' }
    })
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'approval.request')).toBe(true)
    })
    const req = events.find((e) => e.type === 'approval.request')
    expect(req?.type).toBe('approval.request')
    if (req?.type === 'approval.request') {
      expect(req.summary).toContain('[终端输入]')
      expect(req.summary).toContain('https://registry.npmjs.org')
      expect(JSON.stringify(req.rawPayload)).not.toContain('thr-secret-id')
      expect(JSON.stringify(req.rawPayload)).not.toContain('123456')
    }
    await adapter.disposeAll()
  })

  it('cleans zombie approvals by matching serverRequest/resolved requestId against rpcId end-to-end across Adapter, Core, and ChatStore', async () => {
    const peer = new FakeCodexServerChild()
    const codexAdapter = new CodexAppServerAdapter({
      clientOptions: {
        spawnFn: () => peer,
        killProcessTree: async (_pid, fb) => { fb?.() },
        killProcessTreeSync: (_pid, fb) => { fb?.() }
      }
    })

    const dataRoot = makeTempDir('pb-p81-resolved-data-')
    const projDir = makeTempDir('pb-p81-resolved-proj-')
    const core = new PatchbayCore({
      dataRoot,
      adapters: { codex: codexAdapter }
    })
    coresToClose.push(core)

    const proj = core.createProject({ rootPath: projDir })
    const sess = core.createSession({ projectId: proj.id, engine: 'codex', mode: 'approve-edits' })
    const receivedEnvelopes: EventEnvelope[] = []
    core.subscribeSessionEvents((env) => receivedEnvelopes.push(env))

    const chatStore = createChatStore({
      transport: {
        getSessionMessages: async (sid) => core.getSessionMessages(sid),
        getSessionRuntime: async (sid) => core.getSessionRuntime(sid),
        getSessionUsageSummary: async (sid) => core.getSessionUsageSummary(sid),
        sendPrompt: async (inp) => core.sendPrompt(inp),
        setSessionMode: async (sid, m) => core.setSessionMode(sid, m),
        respondApproval: async (inp) => core.respondApproval(inp),
        respondUserInput: async (inp) => core.respondUserInput(inp),
        abortTurn: async (sid) => core.abortTurn(sid),
        resumeSession: async (sid) => core.resumeSession(sid),
        triggerCompact: async (sid, r) => core.triggerCompact(sid, r)
      },
      refreshWorkspace: async () => {}
    })
    core.subscribeSessionEvents((env) => chatStore.getState().handleEnvelope(env))

    const promptPromise = core.sendPrompt({
      sessionId: sess.id,
      text: 'run command'
    })

    await vi.waitFor(() => {
      expect(peer.requests.some((r) => r.method === 'turn/start')).toBe(true)
    })

    // Server sends approval request with rpcId = 777 (Adapter assigns random UUID internally)
    peer.sendServerRequest(777, 'item/commandExecution/requestApproval', {
      kind: 'command',
      threadId: 'thr-started-1',
      turnId: 'turn-1',
      itemId: 'item-cmd-7',
      startedAtMs: Date.now(),
      command: 'npm test'
    })

    await vi.waitFor(() => {
      expect(core.getSessionRuntime(sess.id).pendingApprovals).toHaveLength(1)
      expect(chatStore.getState().approvalsBySession[sess.id]).toHaveLength(1)
    })
    const pendingReqId = core.getSessionRuntime(sess.id).pendingApprovals[0]!.requestId
    expect(pendingReqId).not.toBe('777')
    expect(core.repo.getSession(sess.id)?.status).toBe('waiting-approval')

    // Server cancels/times out rpcId 777 via serverRequest/resolved
    peer.sendNotification('serverRequest/resolved', {
      threadId: 'thr-started-1',
      requestId: 777
    })

    await vi.waitFor(() => {
      expect(core.getSessionRuntime(sess.id).pendingApprovals).toHaveLength(0)
      expect(chatStore.getState().approvalsBySession[sess.id]).toHaveLength(0)
    })

    expect(core.repo.getSession(sess.id)?.status).toBe('running')
    const resolvedEnv = receivedEnvelopes.find(
      (e) => e.event.type === 'approval.resolved' && e.event.requestId === pendingReqId
    )
    expect(resolvedEnv?.event.type).toBe('approval.resolved')
    if (resolvedEnv?.event.type === 'approval.resolved') {
      expect(resolvedEnv.event.resolvedBy).toBe('server')
    }

    // Late manual response after server cleanup reports clear error instead of hanging
    await expect(
      core.respondApproval({ sessionId: sess.id, requestId: pendingReqId, decision: 'allow' })
    ).rejects.toThrow(/服务端/)

    peer.sendNotification('turn/completed', { turn: { id: 'turn-1', status: 'completed' } })
    await promptPromise
  })

  it('passively handles item/tool/requestUserInput end-to-end and cleans up on serverRequest/resolved', async () => {
    const parsedQ = extractCodexUserInputQuestions({
      questions: [
        {
          id: 'target_env',
          header: '部署环境',
          question: '选择目标环境？',
          isOther: true,
          isSecret: false,
          options: [
            { label: 'staging', description: '预发布环境' },
            { label: 'prod', description: '生产环境' }
          ]
        }
      ]
    })
    expect(parsedQ.questions).toHaveLength(1)
    expect(parsedQ.questions[0]!.options[0]).toBe('staging — 预发布环境')
    const normalized = normalizeQuestionItems(parsedQ.questions)
    const structured = extractStructuredQuestionAnswers(normalized, {
      target_env: { selectedIndices: [0], customEnabled: false, customText: '' }
    })
    expect(structured).toEqual({ target_env: ['staging — 预发布环境'] })

    const peer = new FakeCodexServerChild()
    const codexAdapter = new CodexAppServerAdapter({
      clientOptions: {
        spawnFn: () => peer,
        killProcessTree: async (_pid, fb) => { fb?.() },
        killProcessTreeSync: (_pid, fb) => { fb?.() }
      }
    })
    const dataRoot = makeTempDir('pb-p81-userinput-data-')
    const projDir = makeTempDir('pb-p81-userinput-proj-')
    const core = new PatchbayCore({
      dataRoot,
      adapters: { codex: codexAdapter }
    })
    coresToClose.push(core)

    const proj = core.createProject({ rootPath: projDir })
    const sess = core.createSession({ projectId: proj.id, engine: 'codex', mode: 'approve-edits' })
    const chatStore = createChatStore({
      transport: {
        getSessionMessages: async (sid) => core.getSessionMessages(sid),
        getSessionRuntime: async (sid) => core.getSessionRuntime(sid),
        getSessionUsageSummary: async (sid) => core.getSessionUsageSummary(sid),
        sendPrompt: async (inp) => core.sendPrompt(inp),
        setSessionMode: async (sid, m) => core.setSessionMode(sid, m),
        respondApproval: async (inp) => core.respondApproval(inp),
        respondUserInput: async (inp) => core.respondUserInput(inp),
        abortTurn: async (sid) => core.abortTurn(sid),
        resumeSession: async (sid) => core.resumeSession(sid),
        triggerCompact: async (sid, r) => core.triggerCompact(sid, r)
      },
      refreshWorkspace: async () => {}
    })
    core.subscribeSessionEvents((env) => chatStore.getState().handleEnvelope(env))

    const promptPromise = core.sendPrompt({ sessionId: sess.id, text: 'deploy' })
    await vi.waitFor(() => {
      expect(peer.requests.some((r) => r.method === 'turn/start')).toBe(true)
    })

    // 1. Server sends item/tool/requestUserInput (rpcId 801)
    peer.sendServerRequest(801, 'item/tool/requestUserInput', {
      threadId: 'thr-started-1',
      turnId: 'turn-1',
      itemId: 'item-ask-1',
      isBlocking: true,
      autoResolutionMs: null,
      questions: [
        {
          id: 'target_env',
          header: '部署环境',
          question: '选择目标环境？',
          isOther: true,
          isSecret: false,
          options: [
            { label: 'staging', description: '预发布环境' },
            { label: 'prod', description: '生产环境' }
          ]
        },
        {
          id: 'api_key',
          header: '密钥',
          question: '输入临时令牌',
          isOther: true,
          isSecret: true,
          options: null
        }
      ]
    })

    await vi.waitFor(() => {
      const st = chatStore.getState().streamingBySession[sess.id]
      expect(st?.questionRequestId).toBeTruthy()
      expect(st?.questions).toHaveLength(2)
    })
    const reqId = chatStore.getState().streamingBySession[sess.id]!.questionRequestId!
    expect(chatStore.getState().streamingBySession[sess.id]!.questions[1]!.isSecret).toBe(true)

    // User submits via store -> adapter maps display label back to original Codex option label
    const ok = await chatStore.getState().respondUserInput(sess.id, reqId, {
      target_env: ['staging — 预发布环境'],
      api_key: ['tok-123']
    })
    expect(ok).toBe(true)

    await vi.waitFor(() => {
      expect(peer.clientResponses.some((r) => r.id === 801)).toBe(true)
    })
    expect(peer.clientResponses.find((r) => r.id === 801)?.result).toEqual({
      answers: {
        target_env: { answers: ['staging'] },
        api_key: { answers: ['tok-123'] }
      }
    })
    expect(chatStore.getState().streamingBySession[sess.id]?.questionRequestId).toBeUndefined()
    expect(chatStore.getState().streamingBySession[sess.id]?.questions).toEqual([])

    // 2. Another requestUserInput cancelled by serverRequest/resolved clears streaming questions
    peer.sendServerRequest(802, 'item/tool/requestUserInput', {
      threadId: 'thr-started-1',
      turnId: 'turn-1',
      itemId: 'item-ask-2',
      isBlocking: true,
      autoResolutionMs: null,
      questions: [
        {
          id: 'q2',
          header: '确认',
          question: '是否继续？',
          isOther: false,
          isSecret: false,
          options: [{ label: '继续', description: '' }]
        }
      ]
    })
    await vi.waitFor(() => {
      expect(chatStore.getState().streamingBySession[sess.id]?.questionRequestId).toBeTruthy()
    })
    peer.sendNotification('serverRequest/resolved', { threadId: 'thr-started-1', requestId: 802 })
    await vi.waitFor(() => {
      expect(chatStore.getState().streamingBySession[sess.id]?.questionRequestId).toBeUndefined()
      expect(chatStore.getState().streamingBySession[sess.id]?.questions).toEqual([])
    })

    peer.sendNotification('turn/completed', { turn: { id: 'turn-1', status: 'completed' } })
    await promptPromise
  })
})

describe('P8.1 CodexErrorInfo classification & model/rerouted notification', () => {
  it('maps CodexErrorInfo variants and misalignment details to UnifiedErrorCode and actionable Chinese messages', () => {
    const cases: Array<{ info: unknown; expectedCode?: string; expectedText: string; extra?: Record<string, unknown> }> = [
      { info: 'usageLimitExceeded', expectedCode: 'rate-limit', expectedText: '额度已用尽' },
      { info: 'rateLimitExceeded', expectedCode: 'rate-limit', expectedText: '速率限制' },
      { info: 'apiKeySpendLimitExceeded', expectedCode: 'spend-limit', expectedText: 'API Key' },
      { info: 'projectSpendLimitExceeded', expectedCode: 'spend-limit', expectedText: '项目已达到' },
      { info: 'organizationSpendLimitExceeded', expectedCode: 'spend-limit', expectedText: '组织已达到' },
      { info: 'gatewaySpendLimitExceeded', expectedCode: 'spend-limit', expectedText: '网关已达到' },
      { info: 'sessionBudgetExceeded', expectedCode: 'spend-limit', expectedText: '预算上限' },
      { info: 'contextWindowExceeded', expectedCode: 'context-window', expectedText: '压缩上下文' },
      { info: 'modelNotFound', expectedCode: 'model-not-found', expectedText: '不存在或已退役' },
      { info: 'sandboxError', expectedCode: 'sandbox-error', expectedText: '沙箱执行失败' },
      {
        info: 'misalignmentPolicyViolation',
        expectedCode: 'safety-policy',
        expectedText: '公开合规说明内容',
        extra: {
          misalignment: {
            errorType: 'cyber',
            detailedExplanation: '公开合规说明内容',
            steer: null
          }
        }
      },
      { info: 'unauthorized', expectedCode: 'unauthorized', expectedText: 'codex login' },
      { info: 'serverOverloaded', expectedCode: 'server-overloaded', expectedText: '繁忙' },
      {
        info: { httpConnectionFailed: { httpStatusCode: 503 } },
        expectedCode: undefined,
        expectedText: 'HTTP 503'
      }
    ]

    for (const c of cases) {
      const res = classifyCodexTurnError({
        message: 'upstream raw message',
        codexErrorInfo: c.info,
        additionalDetails: null,
        misalignment: null,
        ...c.extra
      })
      expect(res.code).toBe(c.expectedCode)
      expect(res.message).toContain(c.expectedText)
    }
  })

  it('emits structured error events and model/rerouted non-fatal warnings from CodexAppServerAdapter', async () => {
    const peer = new FakeCodexServerChild()
    const events: UnifiedEvent[] = []
    const adapter = new CodexAppServerAdapter({
      clientOptions: {
        spawnFn: () => peer,
        killProcessTree: async (_pid, fb) => { fb?.() },
        killProcessTreeSync: (_pid, fb) => { fb?.() }
      }
    })
    await adapter.ensureSession(
      { sessionId: 's-err', cwd: process.cwd(), mode: 'approve-edits' },
      { onEvent: (_sid, ev) => events.push(ev) }
    )

    // 1. model/rerouted -> warning
    peer.sendNotification('model/rerouted', {
      threadId: 'thr-started-1',
      turnId: 'turn-1',
      fromModel: 'gpt-5.4-codex',
      toModel: 'gpt-5.4-safe',
      reason: 'highRiskCyberActivity'
    })
    // 2. willRetry=true error -> warning
    peer.sendNotification('error', {
      threadId: 'thr-started-1',
      turnId: 'turn-1',
      willRetry: true,
      error: {
        message: '429 rate limited',
        codexErrorInfo: 'rateLimitExceeded',
        additionalDetails: null,
        misalignment: null
      }
    })
    // 3. willRetry=false error -> error with code
    peer.sendNotification('error', {
      threadId: 'thr-started-1',
      turnId: 'turn-1',
      willRetry: false,
      error: {
        message: 'model deprecated',
        codexErrorInfo: 'modelNotFound',
        additionalDetails: null,
        misalignment: null
      }
    })

    await vi.waitFor(() => {
      expect(events).toHaveLength(3)
    })

    expect(events[0]).toEqual({
      type: 'warning',
      message: formatCodexModelReroutedWarning({
        fromModel: 'gpt-5.4-codex',
        toModel: 'gpt-5.4-safe',
        reason: 'highRiskCyberActivity'
      })
    })
    expect(events[0]!.type === 'warning' && events[0]!.message).toContain('gpt-5.4-codex')
    expect(events[0]!.type === 'warning' && events[0]!.message).toContain('gpt-5.4-safe')
    expect(events[0]!.type === 'warning' && events[0]!.message).toContain('高风险网络安全策略路由')

    expect(events[1]!.type).toBe('warning')
    expect(events[1]!.type === 'warning' && events[1]!.message).toContain('速率限制')

    expect(events[2]).toMatchObject({
      type: 'error',
      code: 'model-not-found',
      fatal: false
    })
    expect(events[2]!.type === 'error' && events[2]!.message).toContain('不存在或已退役')

    await adapter.disposeAll()
  })

  it('keeps zero CLI -c flags in CodexAppServerAdapter source', () => {
    const adapterSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/core/adapters/codex/CodexAppServerAdapter.ts'),
      'utf8'
    )
    expect(adapterSrc).not.toMatch(/codexArgs\.push\(\s*['"]-c['"]/)
    expect(adapterSrc).not.toMatch(/['"]--config['"]/)
  })
})
