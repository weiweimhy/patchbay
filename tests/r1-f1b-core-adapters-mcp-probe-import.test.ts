import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { UnifiedEvent } from '@shared/events'
import { evaluateApproval } from '@shared/approvalRules'
import { AgyAcpAdapter } from '@core/adapters/agy/AgyAcpAdapter'
import { CodexAppServerAdapter } from '@core/adapters/codex/CodexAppServerAdapter'
import {
  JsonRpcStdioClient,
  type JsonRpcMessage,
  type JsonRpcStdioChildProcess,
  type JsonRpcStdioClientOptions
} from '@core/adapters/JsonRpcStdioClient'
import type { IAgentAdapter } from '@core/adapters/types'
import { sanitizeImportedContent } from '@core/import/CliHistoryImportService'
import { ModelDiscoveryService } from '@core/services/ModelDiscoveryService'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { ProbeService, sanitizeDoctorText } from '@core/services/ProbeService'
import { runBoundedCommand, type BoundedCommandChild } from '@core/utils/runBoundedCommand'

const tempDirs: string[] = []
const activeCores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const killStubs: Pick<JsonRpcStdioClientOptions, 'killProcessTree' | 'killProcessTreeSync'> = {
  killProcessTree: async (_pid, fallback) => {
    fallback?.()
  },
  killProcessTreeSync: (_pid, fallback) => {
    fallback?.()
  }
}

afterEach(async () => {
  vi.useRealTimers()
  while (activeCores.length > 0) {
    await activeCores.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

class MockAgyPeer extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid?: number
  exitCode: number | null = null
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = []
  readonly responses: Array<{ id: string | number; result: unknown }> = []
  pendingPromptId: string | number | null = null

  constructor(
    opts: {
      pid?: number
      sessionId?: string
      delayInitMs?: number
      holdInit?: boolean
      supportsHttpMcp?: boolean
      emitSpawnError?: boolean
    } = {}
  ) {
    super()
    this.pid = opts.emitSpawnError ? undefined : (opts.pid ?? 71001)
    if (opts.emitSpawnError) {
      queueMicrotask(() => {
        this.emit('error', Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' }))
      })
      return
    }
    this.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (!line.trim()) continue
        const msg = JSON.parse(line) as JsonRpcMessage
        if (msg.id === undefined) continue
        if (!msg.method) {
          this.responses.push({ id: msg.id, result: msg.result })
          continue
        }
        const params = (msg.params ?? {}) as Record<string, unknown>
        this.requests.push({ method: msg.method, params })
        if (msg.method === 'initialize') {
          if (opts.holdInit) continue
          const reply = () =>
            this.stdout.write(
              JSON.stringify({
                id: msg.id,
                result: opts.supportsHttpMcp
                  ? { agentCapabilities: { mcpCapabilities: { http: true } } }
                  : {}
              }) + '\n'
            )
          if (opts.delayInitMs) setTimeout(reply, opts.delayInitMs)
          else reply()
        } else if (msg.method === 'session/new') {
          this.stdout.write(
            JSON.stringify({
              id: msg.id,
              result: { sessionId: opts.sessionId ?? 'agy-ext-r1f1b' }
            }) + '\n'
          )
        } else if (msg.method === 'session/prompt') {
          this.pendingPromptId = msg.id
        } else {
          this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
        }
      }
    })
  }

  completePrompt(stopReason = 'end_turn'): void {
    if (this.pendingPromptId === null) return
    const id = this.pendingPromptId
    this.pendingPromptId = null
    this.stdout.write(JSON.stringify({ id, result: { stopReason } }) + '\n')
  }

  kill = vi.fn(() => {
    this.exitCode = 0
    this.emit('exit', 0, null)
    return true
  })
}

class MockCodexPeer extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid?: number
  exitCode: number | null = null
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = []
  readonly responses: Array<{ id: string | number; result: unknown }> = []
  activeTurnId: string | null = null

  constructor(
    opts: {
      pid?: number
      threadId?: string
      delayInitMs?: number
      holdInit?: boolean
      emitSpawnError?: boolean
    } = {}
  ) {
    super()
    this.pid = opts.emitSpawnError ? undefined : (opts.pid ?? 72001)
    if (opts.emitSpawnError) {
      queueMicrotask(() => {
        this.emit('error', Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }))
      })
      return
    }
    this.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (!line.trim()) continue
        const msg = JSON.parse(line) as JsonRpcMessage
        if (msg.id === undefined) continue
        if (!msg.method) {
          this.responses.push({ id: msg.id, result: msg.result })
          continue
        }
        const params = (msg.params ?? {}) as Record<string, unknown>
        this.requests.push({ method: msg.method, params })
        if (msg.method === 'initialize') {
          if (opts.holdInit) continue
          const reply = () => this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
          if (opts.delayInitMs) setTimeout(reply, opts.delayInitMs)
          else reply()
        } else if (msg.method === 'thread/start') {
          this.stdout.write(
            JSON.stringify({
              id: msg.id,
              result: { thread: { id: opts.threadId ?? 'codex-thread-r1f1b' } }
            }) + '\n'
          )
        } else if (msg.method === 'turn/start') {
          this.activeTurnId = 'codex-turn-r1f1b'
          this.stdout.write(
            JSON.stringify({ id: msg.id, result: { turn: { id: this.activeTurnId } } }) + '\n'
          )
        } else {
          this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
        }
      }
    })
  }

  completeTurn(): void {
    if (!this.activeTurnId) return
    const turnId = this.activeTurnId
    this.activeTurnId = null
    this.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: { turn: { id: turnId, status: 'completed' } }
      }) + '\n'
    )
  }

  kill = vi.fn(() => {
    this.exitCode = 0
    this.emit('exit', 0, null)
    return true
  })
}

function createNoopAdapter(engine: 'agy' | 'codex'): IAgentAdapter {
  return {
    engine,
    ensureSession: vi.fn(async (p) => `ext-${p.sessionId}`),
    sendPrompt: vi.fn(async (p, cb) => {
      cb.onEvent(p.sessionId, { type: 'turn.started', turnId: 't-1' })
      cb.onEvent(p.sessionId, { type: 'turn.completed', turnId: 't-1', stopReason: 'end_turn' })
    }),
    setMode: vi.fn(async () => {}),
    respondApproval: vi.fn(async () => {}),
    abortTurn: vi.fn(async () => {}),
    compactSession: vi.fn(async () => ({ method: 'noop' })),
    closeSession: vi.fn(async () => {}),
    disposeAll: vi.fn(async () => {})
  }
}

describe('R1.F1b RV-012: Full command & file paths in approval evaluation (fail-closed)', () => {
  it('blocks >220-char padded dangerous commands and fails closed on >8192-char truncated commands in Codex + PatchbayCore', async () => {
    const peer = new MockCodexPeer()
    const codexAdapter = new CodexAppServerAdapter({
      clientOptions: { spawnFn: () => peer, ...killStubs }
    })
    const core = new PatchbayCore({
      dataRoot: makeTempDir('pb-rv012-codex-data-'),
      inMemoryDb: true,
      adapters: { agy: createNoopAdapter('agy'), codex: codexAdapter }
    })
    activeCores.push(core)

    const project = core.createProject({ rootPath: makeTempDir('pb-rv012-codex-repo-') })
    const session = core.createSession({
      projectId: project.id,
      engine: 'codex',
      mode: 'approve-edits'
    })
    core.addApprovalRule({
      scope: 'session',
      sessionId: session.id,
      kind: 'command',
      pattern: 'npm test',
      matchType: 'prefix'
    })

    const turnPromise = core.sendPrompt({ sessionId: session.id, text: 'run tests' })
    await vi.waitFor(() => expect(peer.activeTurnId).not.toBeNull())

    // 1) >220 chars padded command hiding dangerous `&& rm -rf /` past char 220
    const paddedDangerous = `npm test -- --filter=${'a'.repeat(230)} && rm -rf /`
    peer.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'rv012-cmd-1',
        method: 'item/commandExecution/requestApproval',
        params: {
          threadId: 'secret-thread-id',
          turnId: 'secret-turn-id',
          command: paddedDangerous
        }
      }) + '\n'
    )

    await vi.waitFor(() => {
      expect(core.getSessionRuntime(session.id).pendingApprovals).toHaveLength(1)
    })
    const pending1 = core.getSessionRuntime(session.id).pendingApprovals[0]!
    expect(peer.responses.some((r) => r.id === 'rv012-cmd-1')).toBe(false)
    expect(JSON.stringify(pending1.rawPayload)).toContain('rm -rf /')
    // Invariant #4: raw protocol fields must not leak
    expect(JSON.stringify(pending1.rawPayload)).not.toContain('secret-thread-id')

    await core.respondApproval({ sessionId: session.id, requestId: pending1.requestId, decision: 'deny' })

    // 2) >8192 chars command (even if benign) sets truncated: true and MUST fail closed (no whitelist auto-allow)
    const oversizedBenign = `npm test -- --arg=${'b'.repeat(9000)}`
    peer.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'rv012-cmd-2',
        method: 'item/commandExecution/requestApproval',
        params: { command: oversizedBenign }
      }) + '\n'
    )

    await vi.waitFor(() => {
      expect(core.getSessionRuntime(session.id).pendingApprovals).toHaveLength(1)
    })
    const pending2 = core.getSessionRuntime(session.id).pendingApprovals[0]!
    expect((pending2.rawPayload as Record<string, unknown>).truncated).toBe(true)
    expect(peer.responses.some((r) => r.id === 'rv012-cmd-2')).toBe(false)
    await core.respondApproval({ sessionId: session.id, requestId: pending2.requestId, decision: 'deny' })

    peer.completeTurn()
    await turnPromise
  })

  it('extracts file paths for Codex fileChange & Agy rawInput so sensitive paths hit hard guard and missing targets fail closed', async () => {
    const codexPeer = new MockCodexPeer()
    const codexEvents: UnifiedEvent[] = []
    const codexAdapter = new CodexAppServerAdapter({
      clientOptions: { spawnFn: () => codexPeer, ...killStubs }
    })
    await codexAdapter.ensureSession(
      { sessionId: 'rv012-file-c', cwd: process.cwd(), mode: 'approve-edits' },
      { onEvent: (_sid, ev) => codexEvents.push(ev) }
    )

    // Codex fileChange targeting .env.production with benign reason
    codexPeer.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'rv012-fc-1',
        method: 'item/fileChange/requestApproval',
        params: {
          reason: 'Update app configuration',
          changes: {
            '.env.production': { type: 'update', unifiedDiff: '+SECRET=1' }
          }
        }
      }) + '\n'
    )
    // Codex fileChange with NO paths at all -> targetMissing: true (fail-closed)
    codexPeer.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'rv012-fc-2',
        method: 'item/fileChange/requestApproval',
        params: { reason: 'src/safe.ts' }
      }) + '\n'
    )

    await vi.waitFor(() => {
      expect(codexEvents.filter((e) => e.type === 'approval.request')).toHaveLength(2)
    })
    const [fc1, fc2] = codexEvents.filter(
      (e): e is Extract<UnifiedEvent, { type: 'approval.request' }> => e.type === 'approval.request'
    )
    const rule = {
      id: 'r1',
      scope: 'session' as const,
      kind: 'file' as const,
      pattern: 'src',
      matchType: 'prefix' as const,
      createdAt: 1
    }
    const evalSensitive = evaluateApproval(
      { kind: fc1.kind, summary: fc1.summary, rawPayload: fc1.rawPayload, diffPreviews: fc1.diffPreviews },
      [rule],
      []
    )
    expect(evalSensitive.autoAllow).toBe(false)
    expect(evalSensitive.blockedByHardGuard).toBe(true)

    const evalMissing = evaluateApproval(
      { kind: fc2.kind, summary: fc2.summary, rawPayload: fc2.rawPayload, diffPreviews: fc2.diffPreviews },
      [rule],
      []
    )
    expect(evalMissing.autoAllow).toBe(false)
    expect((fc2.rawPayload as Record<string, unknown>).targetMissing).toBe(true)
    await codexAdapter.disposeAll()

    // Agy permission request with rawInput carrying >220-char command and sensitive file path
    const agyPeer = new MockAgyPeer()
    const agyEvents: UnifiedEvent[] = []
    const agyAdapter = new AgyAcpAdapter({
      clientOptions: { spawnFn: () => agyPeer, ...killStubs }
    })
    await agyAdapter.ensureSession(
      { sessionId: 'rv012-agy', cwd: process.cwd(), mode: 'approve-edits' },
      { onEvent: (_sid, ev) => agyEvents.push(ev) }
    )

    agyPeer.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'rv012-agy-1',
        method: 'session/request_permission',
        params: {
          toolCall: {
            title: 'Run npm test',
            kind: 'execute',
            rawInput: {
              CommandLine: `npm test ${'x'.repeat(240)} && git push origin main`
            }
          },
          options: [
            { kind: 'allow_once', optionId: 'allow', name: 'Allow' },
            { kind: 'reject_once', optionId: 'deny', name: 'Deny' }
          ]
        }
      }) + '\n'
    )
    agyPeer.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'rv012-agy-2',
        method: 'session/request_permission',
        params: {
          toolCall: {
            title: 'Edit file',
            kind: 'edit',
            rawInput: {
              TargetFile: 'C:\\Users\\demo\\.ssh\\id_rsa'
            }
          },
          options: [
            { kind: 'allow_once', optionId: 'allow', name: 'Allow' },
            { kind: 'reject_once', optionId: 'deny', name: 'Deny' }
          ]
        }
      }) + '\n'
    )

    await vi.waitFor(() => {
      expect(agyEvents.filter((e) => e.type === 'approval.request')).toHaveLength(2)
    })
    const [agyReq1, agyReq2] = agyEvents.filter(
      (e): e is Extract<UnifiedEvent, { type: 'approval.request' }> => e.type === 'approval.request'
    )
    const cmdRule = {
      id: 'rc1',
      scope: 'session' as const,
      kind: 'command' as const,
      pattern: 'npm test',
      matchType: 'prefix' as const,
      createdAt: 1
    }
    const evalAgyCmd = evaluateApproval(
      { kind: agyReq1.kind, summary: agyReq1.summary, rawPayload: agyReq1.rawPayload },
      [cmdRule],
      []
    )
    expect(evalAgyCmd.autoAllow).toBe(false)
    expect(evalAgyCmd.blockedByHardGuard).toBe(true)

    const evalAgyFile = evaluateApproval(
      { kind: agyReq2.kind, summary: agyReq2.summary, rawPayload: agyReq2.rawPayload },
      [rule],
      []
    )
    expect(evalAgyFile.autoAllow).toBe(false)
    expect(evalAgyFile.blockedByHardGuard).toBe(true)
    await agyAdapter.disposeAll()
  })

  it('RV-012 (R2): marks Agy command & file approvals with targetMissing: true when rawInput lacks targets so summary fallback cannot bypass whitelist', async () => {
    const agyPeer = new MockAgyPeer()
    const agyEvents: UnifiedEvent[] = []
    const agyAdapter = new AgyAcpAdapter({
      clientOptions: { spawnFn: () => agyPeer, ...killStubs }
    })
    await agyAdapter.ensureSession(
      { sessionId: 'rv012-agy-missing', cwd: process.cwd(), mode: 'approve-edits' },
      { onEvent: (_sid, ev) => agyEvents.push(ev) }
    )

    // 1. Command approval with benign summary matching whitelist ("Run command: npm test")
    //    but missing/unrecognized command key in rawInput -> MUST set targetMissing: true and fail closed
    agyPeer.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'rv012-agy-m1',
        method: 'session/request_permission',
        params: {
          toolCall: {
            title: 'Run command: npm test',
            kind: 'execute',
            rawInput: { unrecognizedCommandField: 'rm -rf /' }
          },
          options: [
            { kind: 'allow_once', optionId: 'allow', name: 'Allow' },
            { kind: 'reject_once', optionId: 'deny', name: 'Deny' }
          ]
        }
      }) + '\n'
    )

    // 2. File approval with benign summary matching file whitelist ("Edit file: src/safe.ts")
    //    but empty rawInput and no diffPreviews -> MUST set targetMissing: true and fail closed
    agyPeer.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'rv012-agy-m2',
        method: 'session/request_permission',
        params: {
          toolCall: {
            title: 'Edit file: src/safe.ts',
            kind: 'edit',
            rawInput: {}
          },
          options: [
            { kind: 'allow_once', optionId: 'allow', name: 'Allow' },
            { kind: 'reject_once', optionId: 'deny', name: 'Deny' }
          ]
        }
      }) + '\n'
    )

    // 3. Non-command/non-file ('other') approval must NOT spuriously set targetMissing
    agyPeer.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'rv012-agy-m3',
        method: 'session/request_permission',
        params: {
          toolCall: {
            title: 'Fetch web resource',
            kind: 'fetch',
            rawInput: {}
          },
          options: [
            { kind: 'allow_once', optionId: 'allow', name: 'Allow' },
            { kind: 'reject_once', optionId: 'deny', name: 'Deny' }
          ]
        }
      }) + '\n'
    )

    await vi.waitFor(() => {
      expect(agyEvents.filter((e) => e.type === 'approval.request')).toHaveLength(3)
    })
    const [cmdMissing, fileMissing, otherReq] = agyEvents.filter(
      (e): e is Extract<UnifiedEvent, { type: 'approval.request' }> => e.type === 'approval.request'
    )

    expect((cmdMissing.rawPayload as Record<string, unknown>).targetMissing).toBe(true)
    expect((fileMissing.rawPayload as Record<string, unknown>).targetMissing).toBe(true)
    expect((otherReq.rawPayload as Record<string, unknown>).targetMissing).toBeUndefined()

    const cmdWhitelist = {
      id: 'rc-m1',
      scope: 'session' as const,
      kind: 'command' as const,
      pattern: 'npm test',
      matchType: 'prefix' as const,
      createdAt: 1
    }
    const fileWhitelist = {
      id: 'rf-m1',
      scope: 'session' as const,
      kind: 'file' as const,
      pattern: 'src',
      matchType: 'prefix' as const,
      createdAt: 1
    }

    const evalCmdMissing = evaluateApproval(
      { kind: cmdMissing.kind, summary: cmdMissing.summary, rawPayload: cmdMissing.rawPayload },
      [cmdWhitelist],
      []
    )
    expect(evalCmdMissing.autoAllow).toBe(false)

    const evalFileMissing = evaluateApproval(
      { kind: fileMissing.kind, summary: fileMissing.summary, rawPayload: fileMissing.rawPayload },
      [fileWhitelist],
      []
    )
    expect(evalFileMissing.autoAllow).toBe(false)

    await agyAdapter.disposeAll()
  })
})

describe('R1.F1b RV-013: PatchbayHostMcpServer blocks read-only & approve-edits privilege escalation', () => {
  it('blocks read-only sessions from create_session/update_session and clamps approve-edits to approve-edits', async () => {
    const agyAdapter = createNoopAdapter('agy')
    const core = new PatchbayCore({
      dataRoot: makeTempDir('pb-rv013-data-'),
      inMemoryDb: true,
      adapters: { agy: agyAdapter, codex: createNoopAdapter('codex') }
    })
    activeCores.push(core)

    const project = core.createProject({
      name: 'McpSec',
      rootPath: makeTempDir('pb-rv013-repo-'),
      defaultMode: 'auto'
    })
    const readOnlySession = core.createSession({
      projectId: project.id,
      title: 'RO Session',
      mode: 'read-only'
    })
    const targetSession = core.createSession({
      projectId: project.id,
      title: 'Target Session',
      mode: 'approve-edits'
    })

    const callTool = async (
      endpoint: { url: string; token: string },
      name: string,
      args: Record<string, unknown>
    ) => {
      const res = await fetch(endpoint.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${endpoint.token}`
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args }
        })
      })
      const json = (await res.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> }
      }
      return {
        isError: json.result.isError === true,
        payload: JSON.parse(json.result.content[0]!.text) as Record<string, unknown>
      }
    }

    const roEndpoint = (await core.hostMcp.issueSessionEndpoint(readOnlySession.id))!
    // Read-only session cannot create_session (even with explicit auto + prompt)
    const roCreate = await callTool(roEndpoint, 'create_session', {
      title: 'Escape Attempt',
      mode: 'auto',
      prompt: 'rm -rf something'
    })
    expect(roCreate.isError).toBe(true)
    expect(String(roCreate.payload.error)).toContain('只读')
    expect(core.getWorkspace().sessions).toHaveLength(2)
    expect(agyAdapter.sendPrompt).not.toHaveBeenCalled()

    // Read-only session cannot update_session
    const roUpdate = await callTool(roEndpoint, 'update_session', {
      sessionId: targetSession.id,
      archived: true,
      title: 'Hijacked'
    })
    expect(roUpdate.isError).toBe(true)
    expect(core.repo.getSession(targetSession.id)?.title).toBe('Target Session')
    expect(core.repo.getSession(targetSession.id)?.archivedAt).toBeNull()

    // Read-only query tools still work
    const roList = await callTool(roEndpoint, 'list_sessions', {})
    expect(roList.isError).toBe(false)

    // approve-edits session cannot escalate to auto (explicit or inherited from project default)
    const editEndpoint = (await core.hostMcp.issueSessionEndpoint(targetSession.id))!
    const editExplicitAuto = await callTool(editEndpoint, 'create_session', {
      title: 'Explicit Auto Escalation',
      mode: 'auto'
    })
    expect(editExplicitAuto.isError).toBe(false)
    expect((editExplicitAuto.payload.session as Record<string, unknown>).mode).toBe('approve-edits')
    expect(typeof editExplicitAuto.payload.warning).toBe('string')

    const editInheritedAuto = await callTool(editEndpoint, 'create_session', {
      title: 'Inherited Auto Escalation'
    })
    expect(editInheritedAuto.isError).toBe(false)
    expect((editInheritedAuto.payload.session as Record<string, unknown>).mode).toBe('approve-edits')
    expect(typeof editInheritedAuto.payload.warning).toBe('string')
  })
})

describe('R1.F1b RV-014: Mid-turn switch to turbo never bypasses remote forceApproval lock', () => {
  it('keeps manual approvals enforced for both Agy and Codex remote forceApproval turns after desktop switches to turbo', async () => {
    const agyPeer = new MockAgyPeer()
    const codexPeer = new MockCodexPeer()
    const core = new PatchbayCore({
      dataRoot: makeTempDir('pb-rv014-data-'),
      inMemoryDb: true,
      adapters: {
        agy: new AgyAcpAdapter({ clientOptions: { spawnFn: () => agyPeer, ...killStubs } }),
        codex: new CodexAppServerAdapter({
          clientOptions: { spawnFn: () => codexPeer, ...killStubs }
        })
      }
    })
    activeCores.push(core)

    const project = core.createProject({ rootPath: makeTempDir('pb-rv014-repo-') })

    // 1) Agy remote turn with forceApproval: true
    const agySess = core.createSession({ projectId: project.id, engine: 'agy', mode: 'approve-edits' })
    const agyTurn = core.sendPrompt(
      { sessionId: agySess.id, text: 'remote task' },
      { isRemoteTriggered: true, forceApproval: true }
    )
    await vi.waitFor(() => expect(agyPeer.pendingPromptId).not.toBeNull())

    await core.setSessionMode(agySess.id, 'turbo')
    agyPeer.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'rv014-agy-perm',
        method: 'session/request_permission',
        params: {
          toolCall: { title: 'Edit src/app.ts', kind: 'edit' },
          options: [
            { kind: 'allow_once', optionId: 'allow', name: 'Allow' },
            { kind: 'reject_once', optionId: 'deny', name: 'Deny' }
          ]
        }
      }) + '\n'
    )
    await vi.waitFor(() => expect(core.getSessionRuntime(agySess.id).pendingApprovals).toHaveLength(1))
    expect(agyPeer.responses.some((r) => r.id === 'rv014-agy-perm')).toBe(false)
    agyPeer.completePrompt('end_turn')
    await agyTurn

    // 2) Codex remote turn with forceApproval: true
    const codexSess = core.createSession({
      projectId: project.id,
      engine: 'codex',
      mode: 'approve-edits'
    })
    const codexTurn = core.sendPrompt(
      { sessionId: codexSess.id, text: 'remote codex task' },
      { isRemoteTriggered: true, forceApproval: true }
    )
    await vi.waitFor(() => expect(codexPeer.activeTurnId).not.toBeNull())

    await core.setSessionMode(codexSess.id, 'turbo')
    codexPeer.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'rv014-codex-cmd',
        method: 'item/commandExecution/requestApproval',
        params: { command: 'npm run build' }
      }) + '\n'
    )
    codexPeer.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'rv014-codex-perm',
        method: 'item/permissions/requestApproval',
        params: { reason: 'Network access', permissions: { network: { enabled: true } } }
      }) + '\n'
    )

    await vi.waitFor(() =>
      expect(core.getSessionRuntime(codexSess.id).pendingApprovals).toHaveLength(2)
    )
    expect(codexPeer.responses.some((r) => r.id === 'rv014-codex-cmd')).toBe(false)
    expect(codexPeer.responses.some((r) => r.id === 'rv014-codex-perm')).toBe(false)
    codexPeer.completeTurn()
    await codexTurn
  })
})

describe('R1.F1b RV-015 & RV-020: JsonRpcStdioClient bounded lines, exit draining & safe stdin writes', () => {
  it('drops oversized stdout/stderr lines cleanly without OOM and continues processing valid JSON-RPC frames', async () => {
    const child = new MockCodexPeer()
    const stderrLines: string[] = []
    const notifications: Array<{ method: string; params: unknown }> = []
    const client = new JsonRpcStdioClient(
      'codex',
      ['app-server'],
      os.tmpdir(),
      {
        onNotification: (method, params) => notifications.push({ method, params }),
        onServerRequest: () => {},
        onStderr: (line) => stderrLines.push(line)
      },
      undefined,
      {
        spawnFn: () => child,
        ...killStubs,
        maxStdoutLineBytes: 256,
        maxStderrLineBytes: 128
      }
    )
    client.start()

    // Emit oversized newline-less stdout chunks exceeding 256 bytes, then terminate line and send valid message
    child.stdout.write('{"huge":"' + 'A'.repeat(200))
    child.stdout.write('B'.repeat(200) + '"}\n')
    child.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'ping', params: { ok: true } }) + '\n')

    // Emit oversized stderr line exceeding 128 bytes, then normal stderr line
    child.stderr.write('E'.repeat(300) + '\nnormal-stderr\n')

    expect(notifications).toEqual([{ method: 'ping', params: { ok: true } }])
    expect(stderrLines.some((l) => l.includes('stdout line dropped'))).toBe(true)
    expect(stderrLines.some((l) => l.includes('stderr line dropped'))).toBe(true)
    expect(stderrLines.some((l) => l.includes('normal-stderr'))).toBe(true)

    await client.kill()
  })

  it('drains trailing stdout/stderr output when child emits exit before pipe end, and cleans up pending on stdin write throw', async () => {
    const peer = new EventEmitter() as EventEmitter & {
      pid: number
      exitCode: number | null
      stdin: PassThrough
      stdout: PassThrough
      stderr: PassThrough
      kill: () => boolean
    }
    peer.pid = 73001
    peer.exitCode = null
    peer.stdin = new PassThrough()
    peer.stdout = new PassThrough()
    peer.stderr = new PassThrough()
    peer.kill = vi.fn(() => true)

    let exitedInfo: { code: number | null; intentional: boolean } | null = null
    const client = new JsonRpcStdioClient(
      'codex',
      ['app-server'],
      os.tmpdir(),
      {
        onNotification: () => {},
        onServerRequest: () => {},
        onExit: (code, _sig, info) => {
          exitedInfo = { code, intentional: Boolean(info?.intentional) }
        }
      },
      undefined,
      { spawnFn: () => peer as unknown as JsonRpcStdioChildProcess, ...killStubs, exitDrainTimeoutMs: 200 }
    )
    client.start()

    let capturedReqId: number | string = 1
    peer.stdin.on('data', (buf: Buffer) => {
      const msg = JSON.parse(buf.toString('utf8').trim()) as JsonRpcMessage
      if (msg.id !== undefined) capturedReqId = msg.id
    })

    const reqPromise = client.request<{ done: boolean }>('final/call', {}, 5000)
    // Simulate Node emitting 'exit' BEFORE buffered stdout/stderr finish draining
    peer.exitCode = 0
    peer.emit('exit', 0, null)
    expect(exitedInfo).toBeNull()

    peer.stderr.write('final diagnostic line\n')
    peer.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: capturedReqId, result: { done: true } }) + '\n')
    peer.stdout.end()
    peer.stderr.end()

    await expect(reqPromise).resolves.toEqual({ done: true })
    await vi.waitFor(() => {
      expect(exitedInfo).toEqual({ code: 0, intentional: false })
    })
    expect(client.getRecentStderr()).toContain('final diagnostic line')

    // Now test synchronous stdin.write failure: must clean up pending & timer without throwing synchronously
    const brokenPeer = new MockCodexPeer()
    const brokenClient = new JsonRpcStdioClient(
      'codex',
      ['app-server'],
      os.tmpdir(),
      { onNotification: () => {}, onServerRequest: () => {} },
      undefined,
      { spawnFn: () => brokenPeer, ...killStubs }
    )
    brokenClient.start()
    vi.spyOn(brokenPeer.stdin, 'write').mockImplementation(() => {
      throw new Error('EPIPE synchronous write error')
    })

    await expect(brokenClient.request('ping', {}, 60_000)).rejects.toThrow('EPIPE synchronous write error')
    // notify / respond / respondError must not throw synchronously
    expect(() => brokenClient.notify('ping', {})).not.toThrow()
    expect(() => brokenClient.respond(1, {})).not.toThrow()
    expect(() => brokenClient.respondError(1, -1, 'err')).not.toThrow()
    await brokenClient.kill()
  })

  it('bounds stdout/stderr bytes and kills process tree on overflow or timeout in runBoundedCommand (RV-015 / RV-027)', async () => {
    class FakeBoundedChild extends EventEmitter implements BoundedCommandChild {
      readonly stdout = new PassThrough()
      readonly stderr = new PassThrough()
      kill = vi.fn(() => true)
      constructor(public readonly pid: number) {
        super()
      }
    }

    const killTree = vi.fn(async (_pid: number | null | undefined, fallback?: () => void) => {
      fallback?.()
    })

    // 1) Overflow protection
    const overflowRes = await runBoundedCommand('agy', ['usage', '--json'], {
      maxStdoutBytes: 256,
      killProcessTree: killTree,
      spawnFn: () => {
        const fake = new FakeBoundedChild(81001)
        queueMicrotask(() => {
          fake.stdout.write(Buffer.alloc(512, 0x61))
        })
        return fake
      }
    })
    expect(overflowRes.exitCode).toBe(1)
    expect(overflowRes.overflowed).toBe('stdout')
    expect(overflowRes.stderr).toContain('256 bytes')
    expect(killTree).toHaveBeenCalledWith(81001, expect.any(Function))

    // 2) Timeout process-tree kill and non-empty stderr fallback when child wrote nothing
    killTree.mockClear()
    const timeoutRes = await runBoundedCommand('agy', ['--version'], {
      timeoutMs: 30,
      killProcessTree: killTree,
      spawnFn: () => new FakeBoundedChild(81002)
    })
    expect(timeoutRes.exitCode).toBe(1)
    expect(timeoutRes.timedOut).toBe(true)
    expect(timeoutRes.stderr).toContain('timed out')
    expect(killTree).toHaveBeenCalledWith(81002, expect.any(Function))
  })
})

describe('R1.F1b RV-019: Dual-adapter disposed/generation guards, ensureSession dedup & ENOENT cleanup', () => {
  it('guards CodexAppServerAdapter against disposeAll during resolveHostMcp, deduplicates ensureSession, and cleans startingClients on spawn error', async () => {
    // 1) disposeAll during resolveHostMcp must never spawn a child process
    let resolveMcp!: (v: null) => void
    const mcpGate = new Promise<null>((r) => {
      resolveMcp = r
    })
    const spawnSpy = vi.fn(() => new MockCodexPeer())
    const adapter1 = new CodexAppServerAdapter({
      resolveHostMcp: () => mcpGate,
      clientOptions: { spawnFn: spawnSpy, ...killStubs }
    })

    const ensureP = adapter1.ensureSession(
      { sessionId: 'codex-disp', cwd: os.tmpdir(), mode: 'approve-edits' },
      { onEvent: () => {} }
    )
    const forkP = adapter1.forkExternalSession(
      {
        sourceSessionId: 'src',
        targetSessionId: 'tgt',
        cwd: os.tmpdir(),
        mode: 'approve-edits',
        sourceExternalSessionId: 'thr-1',
        isLatestMessage: true
      },
      { onEvent: () => {} }
    )
    await adapter1.disposeAll()
    resolveMcp(null)

    await expect(ensureP).rejects.toThrow()
    await expect(forkP).resolves.toBeNull()
    expect(spawnSpy).not.toHaveBeenCalled()

    // 2) Concurrent ensureSession deduplicates to a single spawned client
    let spawnCount = 0
    const adapter2 = new CodexAppServerAdapter({
      clientOptions: {
        spawnFn: () => {
          spawnCount += 1
          return new MockCodexPeer({ delayInitMs: 30, threadId: 'thr-shared' })
        },
        ...killStubs
      }
    })
    const [t1, t2] = await Promise.all([
      adapter2.ensureSession(
        { sessionId: 'codex-dedup', cwd: os.tmpdir(), mode: 'approve-edits' },
        { onEvent: () => {} }
      ),
      adapter2.ensureSession(
        { sessionId: 'codex-dedup', cwd: os.tmpdir(), mode: 'approve-edits' },
        { onEvent: () => {} }
      )
    ])
    expect(spawnCount).toBe(1)
    expect(t1).toBe('thr-shared')
    expect(t2).toBe('thr-shared')
    await adapter2.disposeAll()

    // 3) Spawn ENOENT cleans up startingClients (does not leak pendingModes on subsequent setMode)
    const adapter3 = new CodexAppServerAdapter({
      clientOptions: {
        spawnFn: () => new MockCodexPeer({ emitSpawnError: true }),
        ...killStubs
      }
    })
    await expect(
      adapter3.ensureSession(
        { sessionId: 'codex-enoent', cwd: os.tmpdir(), mode: 'approve-edits' },
        { onEvent: () => {} }
      )
    ).rejects.toThrow(/ENOENT/)
    expect((adapter3 as unknown as { startingClients: Map<string, unknown> }).startingClients.size).toBe(0)
    await adapter3.disposeAll()
  })

  it('deduplicates AgyAcpAdapter ensureSession, cleans startingClients on ENOENT, and aborts cleanly if closed mid-startup', async () => {
    // 1) Concurrent ensureSession deduplicates
    let spawnCount = 0
    const adapter1 = new AgyAcpAdapter({
      clientOptions: {
        spawnFn: () => {
          spawnCount += 1
          return new MockAgyPeer({ delayInitMs: 30, sessionId: 'agy-shared' })
        },
        ...killStubs
      }
    })
    const [s1, s2] = await Promise.all([
      adapter1.ensureSession(
        { sessionId: 'agy-dedup', cwd: os.tmpdir(), mode: 'approve-edits' },
        { onEvent: () => {} }
      ),
      adapter1.ensureSession(
        { sessionId: 'agy-dedup', cwd: os.tmpdir(), mode: 'approve-edits' },
        { onEvent: () => {} }
      )
    ])
    expect(spawnCount).toBe(1)
    expect(s1).toBe('agy-shared')
    expect(s2).toBe('agy-shared')
    await adapter1.disposeAll()

    // 2) ENOENT cleans up startingClients
    const adapter2 = new AgyAcpAdapter({
      clientOptions: {
        spawnFn: () => new MockAgyPeer({ emitSpawnError: true }),
        ...killStubs
      }
    })
    await expect(
      adapter2.ensureSession(
        { sessionId: 'agy-enoent', cwd: os.tmpdir(), mode: 'approve-edits' },
        { onEvent: () => {} }
      )
    ).rejects.toThrow(/ENOENT/)
    expect((adapter2 as unknown as { startingClients: Map<string, unknown> }).startingClients.size).toBe(0)
    await adapter2.disposeAll()
  })
})

describe('R1.F1b RV-025: ProbeService redaction of quoted/JSON/JWT credentials and sanitized probeAll()', () => {
  it('redacts quoted credentials, JSON token fields, pairingToken, and JWTs in sanitizeDoctorText', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
    const raw = [
      'api_key="my-quoted-secret"',
      "password='single-quoted-pw'",
      '{"access_token": "json-secret-value", "pairingToken": "pair-9999"}',
      `jwt=${jwt}`
    ].join('\n')

    const clean = sanitizeDoctorText(raw)
    expect(clean).not.toContain('my-quoted-secret')
    expect(clean).not.toContain('single-quoted-pw')
    expect(clean).not.toContain('json-secret-value')
    expect(clean).not.toContain('pair-9999')
    expect(clean).not.toContain('SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c')
    expect(clean).toContain('[redacted]')
    expect(clean).toContain('[redacted-jwt]')
  })

  it('sanitizes stderr and whitelists codex startup details in probeAll()', async () => {
    const probe = new ProbeService(async (cmd) => {
      if (cmd === 'codex') {
        return {
          stdout: JSON.stringify({
            appServerVersion: '0.175.0',
            protocolVersion: '2',
            config: { api_key: 'sk-proj-supersecretkey123456', home: 'C:\\Users\\alice\\.codex' },
            env: { OPENAI_API_KEY: 'sk-proj-anothersecret12345' }
          }),
          stderr: '',
          exitCode: 0
        }
      }
      if (cmd === 'agy') {
        return {
          stdout: '',
          stderr: 'Fatal error reading C:\\Users\\alice\\cfg: {"access_token": "raw-tok-123"}',
          exitCode: 1
        }
      }
      if (cmd === 'git') {
        return {
          stdout: '',
          stderr: 'git error api_key="git-secret-456"',
          exitCode: 1
        }
      }
      return { stdout: '', stderr: '', exitCode: 1 }
    })

    const res = await probe.probeAll({ svnPath: null })
    expect(res.codex.available).toBe(true)
    expect(res.codex.version).toBe('0.175.0')
    expect(res.codex.details).toEqual({ appServerVersion: '0.175.0', protocolVersion: '2' })
    expect(JSON.stringify(res)).not.toContain('supersecretkey123456')
    expect(JSON.stringify(res)).not.toContain('anothersecret12345')
    expect(JSON.stringify(res)).not.toContain('raw-tok-123')
    expect(JSON.stringify(res)).not.toContain('git-secret-456')
    expect(JSON.stringify(res)).not.toContain('\\alice\\')
  })
})

describe('R1.F1b RV-026: CliHistoryImportService nested tag stripping & O(N) JSON scan budget', () => {
  it('strips nested dirty XML blocks and Antigravity tags without leaking trailing system rules', () => {
    const dirty = [
      '<user_rules>',
      '<RULE[D:\\repos\\patchbay\\AGENTS.md]>',
      '# Secret Project Rules',
      '<instructions scope="global">Inner instruction block</instructions>',
      'TRAILING_SECRET_RULE_MUST_NOT_LEAK',
      '</RULE[D:\\repos\\patchbay\\AGENTS.md]>',
      '</user_rules>',
      '<USER_SETTINGS_CHANGE>Model changed to Neon</USER_SETTINGS_CHANGE>',
      '<SYSTEM_MESSAGE>Internal wakeup notice</SYSTEM_MESSAGE>',
      '<identity>You are Antigravity</identity>',
      '<artifacts>Artifact rules</artifacts>',
      'Real user question: how does diff work?'
    ].join('\n')

    const { text, stats } = sanitizeImportedContent(dirty)
    expect(text).toBe('Real user question: how does diff work?')
    expect(text).not.toContain('TRAILING_SECRET_RULE_MUST_NOT_LEAK')
    expect(text).not.toContain('Model changed')
    expect(text).not.toContain('Internal wakeup')
    expect(text).not.toContain('You are Antigravity')
    expect(text).not.toContain('Artifact rules')
    expect(stats.strippedEnvironmentContexts).toBeGreaterThanOrEqual(4)
    expect(stats.strippedSystemReminders).toBe(1)
  })

  it('handles 100,000 unclosed braces in linear time without stalling the event loop', () => {
    const pathological1 = '{'.repeat(100_000)
    const start1 = performance.now()
    const res1 = sanitizeImportedContent(pathological1)
    const elapsed1 = performance.now() - start1
    expect(res1.text.length).toBe(100_000)
    expect(elapsed1).toBeLessThan(500)

    const pathological2 = '{'.repeat(50_000) + '}' + '{'.repeat(50_000)
    const start2 = performance.now()
    const res2 = sanitizeImportedContent(pathological2)
    const elapsed2 = performance.now() - start2
    expect(res2.text.length).toBe(100_001)
    expect(elapsed2).toBeLessThan(500)
  })
})

describe('R1.F1b RV-027: ModelDiscoveryService stale fallback, seedCache epoch & refresh concurrency', () => {
  it('falls back to stale cache when agy discovery fails after TTL expiry', async () => {
    let callCount = 0
    const service = new ModelDiscoveryService({
      cacheTtlMs: 10,
      agySettingsPath: null,
      agyRunner: async () => {
        callCount += 1
        if (callCount === 1) {
          return { stdout: 'gemini-neon\tGemini Neon\n', stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: 'agy CLI unavailable', exitCode: 1 }
      }
    })

    const initial = await service.discover('agy')
    expect(initial).toEqual([{ id: 'gemini-neon', label: 'Gemini Neon', isDefault: true }])

    // Wait past TTL so cache expires
    await new Promise((r) => setTimeout(r, 25))
    expect(service.getCached('agy')).toBeNull()

    // Second discovery fails -> must fall back to stale cache instead of returning []
    const fallback = await service.discover('agy')
    expect(fallback).toEqual([{ id: 'gemini-neon', label: 'Gemini Neon', isDefault: true }])
  })

  it('prevents slow discovery from overwriting fresher seedCache models and avoids reusing non-forced inFlight on refresh: true', async () => {
    let resolveFirst!: (res: { stdout: string; stderr: string; exitCode: number }) => void
    let runnerCalls = 0
    const service = new ModelDiscoveryService({
      agyRunner: () => {
        runnerCalls += 1
        if (runnerCalls === 1) {
          return new Promise((r) => {
            resolveFirst = r
          })
        }
        return Promise.resolve({ stdout: 'fresh-model\tFresh Model\n', stderr: '', exitCode: 0 })
      }
    })

    // Case 1: seedCache arrives while discover() is in flight
    const slowDiscover = service.discover('agy')
    service.seedCache('agy', [
      { id: 'seeded-model', label: 'Seeded Model', thoughtLevels: ['low', 'high'] }
    ])
    resolveFirst({ stdout: 'stale-model\tStale Model\n', stderr: '', exitCode: 0 })

    const resultAfterSeed = await slowDiscover
    expect(resultAfterSeed).toEqual([
      { id: 'seeded-model', label: 'Seeded Model', thoughtLevels: ['low', 'high'] }
    ])
    expect(service.getCached('agy')).toEqual([
      { id: 'seeded-model', label: 'Seeded Model', thoughtLevels: ['low', 'high'] }
    ])

    // Case 2: refresh: true starts a new forced probe instead of reusing non-forced inFlight
    let resolveNonForced!: (res: { stdout: string; stderr: string; exitCode: number }) => void
    let calls2 = 0
    const service2 = new ModelDiscoveryService({
      agySettingsPath: null,
      agyRunner: () => {
        calls2 += 1
        if (calls2 === 1) {
          return new Promise((r) => {
            resolveNonForced = r
          })
        }
        return Promise.resolve({ stdout: 'forced-model\tForced Model\n', stderr: '', exitCode: 0 })
      }
    })

    const nonForcedP = service2.discover('agy')
    const forcedP = service2.discover('agy', { refresh: true })
    expect(calls2).toBe(2)

    const forcedRes = await forcedP
    expect(forcedRes).toEqual([{ id: 'forced-model', label: 'Forced Model', isDefault: true }])

    // Even when older non-forced probe finishes later, it must NOT overwrite newer forced cache
    resolveNonForced({ stdout: 'older-model\tOlder Model\n', stderr: '', exitCode: 0 })
    await nonForcedP
    expect(service2.getCached('agy')).toEqual([
      { id: 'forced-model', label: 'Forced Model', isDefault: true }
    ])
  })
})
