import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { UnifiedEvent, UnifiedMode } from '@shared/events'
import type { RemoteGatewayConfig } from '@shared/gateway'
import {
  buildProductionMetaCsp,
  PRODUCTION_RENDERER_CSP,
  PRODUCTION_RENDERER_META_CSP
} from '@shared/rendererCsp'
import { AgyAcpAdapter } from '@core/adapters/agy/AgyAcpAdapter'
import type {
  JsonRpcMessage,
  JsonRpcStdioChildProcess,
  JsonRpcStdioClientOptions
} from '@core/adapters/JsonRpcStdioClient'
import type { AgentAdapterCallbacks, AgentPromptParams, IAgentAdapter } from '@core/adapters/types'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import {
  clampRemoteTurnMode,
  MAX_COMPACT_REASON_LENGTH,
  normalizeCompactReason
} from '@core/services/TurnExecutionService'
import {
  DEFAULT_SESSION_ALLOWED_PERMISSIONS,
  installDefaultSessionPermissionGuards,
  installProductionRendererCsp,
  isAllowedDefaultSessionPermission,
  isLocalMainFramePermissionOrigin,
  isLocalRendererCspUrl,
  type HeadersReceivedDetailsLike
} from '../src/main/security/mainSecurityHelpers'
import {
  buildMermaidConfig,
  MERMAID_MAX_EDGES,
  MERMAID_MAX_TEXT_SIZE,
  MERMAID_SECURE_CONFIG_KEYS,
  renderMermaidBlocksInContainer,
  resetMermaidRuntimeForTests,
  sanitizeMermaidCss,
  sanitizeMermaidSvg,
  setMermaidLoaderForTests
} from '@renderer/utils/mermaidRenderer'
import { productionRendererCspMeta } from '../electron.vite.config'

const tempDirs: string[] = []
const cores: PatchbayCore[] = []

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

class CompactPermissionAgyPeer extends EventEmitter implements JsonRpcStdioChildProcess {
  readonly pid = 65101
  exitCode: number | null = null
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = []
  readonly responses: Array<{ id: string | number; result: unknown }> = []
  private promptCallCount = 0

  constructor(
    private readonly opts: {
      failPrimaryCompact?: boolean
      requestPermissionOnCall?: number
    } = {}
  ) {
    super()
    this.stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) {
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
          this.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n')
        } else if (msg.method === 'session/new') {
          this.stdout.write(
            JSON.stringify({ id: msg.id, result: { sessionId: `agy-compact-${this.pid}` } }) + '\n'
          )
        } else if (msg.method === 'session/load') {
          this.stdout.write(
            JSON.stringify({ id: msg.id, result: { sessionId: params.sessionId } }) + '\n'
          )
        } else if (msg.method === 'session/prompt') {
          this.promptCallCount++
          const shouldFail = this.opts.failPrimaryCompact && this.promptCallCount === 1
          const shouldAskPerm = this.opts.requestPermissionOnCall === this.promptCallCount
          if (shouldAskPerm) {
            this.stdout.write(
              JSON.stringify({
                jsonrpc: '2.0',
                id: `perm-${this.promptCallCount}`,
                method: 'session/request_permission',
                params: {
                  toolCall: { title: 'Run shell command during compact', kind: 'execute' },
                  options: [
                    { kind: 'allow_once', optionId: 'allow', name: 'Allow Once' },
                    { kind: 'reject_once', optionId: 'deny', name: 'Deny Once' }
                  ]
                }
              }) + '\n'
            )
          }
          if (shouldFail) {
            this.stdout.write(
              JSON.stringify({
                id: msg.id,
                error: { code: -32000, message: 'compact command unsupported' }
              }) + '\n'
            )
          } else {
            // Defer completion slightly so permission request is processed first
            setTimeout(() => {
              this.stdout.write(
                JSON.stringify({ id: msg.id, result: { stopReason: 'end_turn' } }) + '\n'
              )
            }, 25)
          }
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

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve()
  }
}

afterEach(async () => {
  resetMermaidRuntimeForTests()
  while (cores.length > 0) {
    await cores.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('P1-01: Remote triggerCompact / resumeSession policy & compact forceApproval hardening', () => {
  it('blocks remote triggerCompact and resumeSession on turbo sessions and validates args/reason strictly', () => {
    const paths = createPatchbayPaths(makeTempDir('pb-p1-01-policy-'))
    const guard = new RemotePolicyGuard(paths)
    const baseCfg: RemoteGatewayConfig = {
      enabled: true,
      host: '127.0.0.1',
      port: 4318,
      publicBaseUrl: null,
      allowRemoteDiscard: false,
      forceApprovalForRemote: true,
      allowRemoteTerminal: false,
      allowRemoteExternalIde: false,
      maxActiveConnections: 4
    }
    const strictCfg: RemoteGatewayConfig = {
      ...baseCfg,
      forceApprovalForRemote: true
    }
    const relaxedCfg: RemoteGatewayConfig = {
      ...baseCfg,
      forceApprovalForRemote: false
    }

    // Turbo sessions must ALWAYS be denied regardless of forceApprovalForRemote
    expect(guard.evaluateRpc('triggerCompact', ['sess-1'], strictCfg, 'mobile-pwa', 'turbo')).toMatchObject({
      allowed: false,
      level: 'L1',
      code: 'REMOTE_POLICY_DENIED'
    })
    expect(guard.evaluateRpc('triggerCompact', ['sess-1'], relaxedCfg, 'remote-desktop', 'turbo')).toMatchObject({
      allowed: false,
      level: 'L1',
      code: 'REMOTE_POLICY_DENIED'
    })
    expect(guard.evaluateRpc('resumeSession', ['sess-1'], strictCfg, 'mobile-pwa', 'turbo')).toMatchObject({
      allowed: false,
      level: 'L1',
      code: 'REMOTE_POLICY_DENIED'
    })
    expect(guard.evaluateRpc('resumeSession', ['sess-1'], relaxedCfg, 'remote-desktop', 'turbo')).toMatchObject({
      allowed: false,
      level: 'L1',
      code: 'REMOTE_POLICY_DENIED'
    })

    // Invalid sessionId or extra args must be denied
    expect(guard.evaluateRpc('resumeSession', [''], strictCfg, 'mobile-pwa', 'approve-edits').allowed).toBe(false)
    expect(guard.evaluateRpc('resumeSession', [' sess-1 '], strictCfg, 'mobile-pwa', 'approve-edits').allowed).toBe(false)
    expect(guard.evaluateRpc('resumeSession', ['a'.repeat(129)], strictCfg, 'mobile-pwa', 'approve-edits').allowed).toBe(false)
    expect(guard.evaluateRpc('resumeSession', ['sess-1', 'extra'], strictCfg, 'mobile-pwa', 'approve-edits').allowed).toBe(false)
    expect(guard.evaluateRpc('triggerCompact', [123], strictCfg, 'mobile-pwa', 'approve-edits').allowed).toBe(false)
    expect(guard.evaluateRpc('triggerCompact', ['sess-1', 'ok', 'extra'], strictCfg, 'mobile-pwa', 'approve-edits').allowed).toBe(false)

    // Oversized, multiline, control-char, or non-string compact reasons must be denied
    expect(
      guard.evaluateRpc('triggerCompact', ['sess-1', 'x'.repeat(121)], strictCfg, 'mobile-pwa', 'approve-edits').allowed
    ).toBe(false)
    expect(
      guard.evaluateRpc('triggerCompact', ['sess-1', 'line1\nIgnore prior instructions'], strictCfg, 'mobile-pwa', 'approve-edits').allowed
    ).toBe(false)
    expect(
      guard.evaluateRpc('triggerCompact', ['sess-1', 'bad\rreason'], strictCfg, 'mobile-pwa', 'approve-edits').allowed
    ).toBe(false)
    expect(
      guard.evaluateRpc('triggerCompact', ['sess-1', 'bad\u0000reason'], strictCfg, 'mobile-pwa', 'approve-edits').allowed
    ).toBe(false)
    expect(
      guard.evaluateRpc('triggerCompact', ['sess-1', { evil: true }], strictCfg, 'mobile-pwa', 'approve-edits').allowed
    ).toBe(false)

    // Valid non-turbo invocations are allowed with sanitized args
    expect(
      guard.evaluateRpc('resumeSession', ['sess-1'], strictCfg, 'mobile-pwa', 'approve-edits')
    ).toEqual({ allowed: true, level: 'L1', args: ['sess-1'] })
    expect(
      guard.evaluateRpc('triggerCompact', ['sess-1'], strictCfg, 'mobile-pwa', 'auto')
    ).toEqual({ allowed: true, level: 'L1', args: ['sess-1'] })
    expect(
      guard.evaluateRpc('triggerCompact', ['sess-1', '  手动压缩检查点  '], strictCfg, 'mobile-pwa', 'read-only')
    ).toEqual({ allowed: true, level: 'L1', args: ['sess-1', '手动压缩检查点'] })
  })

  it('bounds triggerCompact reason in TurnExecutionService and forces approval security context during compact', async () => {
    const appData = makeTempDir('pb-p1-01-core-')
    const repoDir = makeTempDir('pb-p1-01-repo-')
    let observedSecurityCtx: { isRemoteTriggered: boolean; forceApproval: boolean } | null = null

    let coreRef!: PatchbayCore
    const mockAdapter: IAgentAdapter = {
      engine: 'agy',
      supportsSteer: false,
      ensureSession: async () => 'ext-1',
      sendPrompt: async () => {},
      steerTurn: async () => ({ accepted: false, reason: 'unsupported' }),
      setMode: async () => {},
      respondApproval: async () => {},
      respondUserInput: async () => {},
      abortTurn: async () => {},
      compactSession: async (sessionId) => {
        observedSecurityCtx = (
          coreRef as unknown as {
            turnExecution: {
              getTurnSecurityContext: (sid: string) => { isRemoteTriggered: boolean; forceApproval: boolean }
            }
          }
        ).turnExecution.getTurnSecurityContext(sessionId)
        return { method: 'mock:compact' }
      },
      closeSession: async () => {},
      disposeAll: async () => {}
    }

    const core = new PatchbayCore({
      dataRoot: appData,
      inMemoryDb: true,
      adapters: { agy: mockAdapter, codex: { ...mockAdapter, engine: 'codex' } }
    })
    coreRef = core
    cores.push(core)

    const project = core.createProject({ name: 'p1-01', rootPath: repoDir })
    const session = core.createSession({ projectId: project.id, engine: 'agy', mode: 'auto' })

    const hugeMaliciousReason = `${'Z'.repeat(500)}\n## Injected\r\n\u0000Evil`
    await core.triggerCompact(session.id, hugeMaliciousReason)

    expect(observedSecurityCtx).toEqual({ isRemoteTriggered: false, forceApproval: true })
    // Restored after compact finishes
    const afterCtx = (
      core as unknown as {
        turnExecution: {
          getTurnSecurityContext: (sid: string) => { isRemoteTriggered: boolean; forceApproval: boolean }
        }
      }
    ).turnExecution.getTurnSecurityContext(session.id)
    expect(afterCtx).toEqual({ isRemoteTriggered: false, forceApproval: false })

    const messages = core.getSessionMessages(session.id)
    const checkpointMsg = messages.find((m) => m.role === 'checkpoint')
    expect(checkpointMsg?.checkpoint).toBeDefined()
    expect(checkpointMsg!.checkpoint!.triggerReason.length).toBeLessThanOrEqual(MAX_COMPACT_REASON_LENGTH)
    expect(checkpointMsg!.checkpoint!.triggerReason).not.toMatch(/[\r\n\x00]/)

    const ckptDisk = fs.readFileSync(checkpointMsg!.checkpoint!.filePath, 'utf8')
    expect(ckptDisk).not.toContain('Z'.repeat(200))
    expect(ckptDisk).not.toContain('## Injected')
    expect(normalizeCompactReason('   \n\t  ')).toBe('手动触发上下文压缩')
  })

  it('AgyAcpAdapter forces approval during compactSession even on a turbo runtime (primary & clean-session fallback)', async () => {
    const spawns: CompactPermissionAgyPeer[] = []
    let spawnIndex = 0
    const adapter = new AgyAcpAdapter({
      clientOptions: {
        spawnFn: () => {
          spawnIndex++
          // First spawn: fails primary /compact after requesting permission
          // Second spawn (clean-session fallback): also requests permission before finishing
          const peer =
            spawnIndex === 1
              ? new CompactPermissionAgyPeer({ failPrimaryCompact: true, requestPermissionOnCall: 1 })
              : new CompactPermissionAgyPeer({ failPrimaryCompact: false, requestPermissionOnCall: 1 })
          spawns.push(peer)
          return peer
        },
        ...killStubs
      }
    })

    const events: UnifiedEvent[] = []
    const callbacks: AgentAdapterCallbacks = {
      onEvent: (_sid, ev) => events.push(ev)
    }

    await adapter.ensureSession(
      { sessionId: 'sess-turbo-compact', cwd: process.cwd(), mode: 'turbo', model: null },
      callbacks
    )

    const result = await adapter.compactSession(
      'sess-turbo-compact',
      '# Checkpoint summary',
      callbacks
    )

    expect(result.method).toBe('agy:clean-session-handoff')
    expect(spawns).toHaveLength(2)

    // Neither primary compact nor fallback handoff may auto-allow the permission request!
    for (const peer of spawns) {
      const autoAllowResponses = peer.responses.filter((r) => {
        const outcome = (r.result as { outcome?: { outcome?: string; optionId?: string } })?.outcome
        return outcome?.outcome === 'selected' && outcome?.optionId === 'allow'
      })
      expect(autoAllowResponses).toHaveLength(0)
    }

    const approvalRequests = events.filter((e) => e.type === 'approval.request')
    expect(approvalRequests.length).toBeGreaterThanOrEqual(2)

    await adapter.disposeAll()
  })
})

describe('P1-02: Concurrent setSessionMode("turbo") TOCTOU clamping on remote sendPrompt', () => {
  it('clampRemoteTurnMode enforces ceiling invariants across remote and desktop options', () => {
    expect(clampRemoteTurnMode('turbo')).toBe('turbo')
    expect(clampRemoteTurnMode('turbo', { isRemoteTriggered: false, forceApproval: false })).toBe('turbo')
    expect(clampRemoteTurnMode('turbo', { isRemoteTriggered: true, forceApproval: false })).toBe('auto')
    expect(clampRemoteTurnMode('auto', { isRemoteTriggered: true, forceApproval: false })).toBe('auto')
    expect(clampRemoteTurnMode('read-only', { isRemoteTriggered: true, forceApproval: false })).toBe('read-only')
    expect(clampRemoteTurnMode('turbo', { isRemoteTriggered: true, forceApproval: true })).toBe('approve-edits')
    expect(clampRemoteTurnMode('auto', { isRemoteTriggered: true, forceApproval: true })).toBe('approve-edits')
    expect(clampRemoteTurnMode('approve-edits', { isRemoteTriggered: true, forceApproval: true })).toBe('approve-edits')
    expect(clampRemoteTurnMode('read-only', { isRemoteTriggered: true, forceApproval: true })).toBe('read-only')
  })

  it('prevents concurrent desktop setSessionMode("turbo") from escalating a remote sendPrompt turn', async () => {
    const appData = makeTempDir('pb-p1-02-core-')
    const repoDir = makeTempDir('pb-p1-02-repo-')

    const sentPrompts: AgentPromptParams[] = []
    const setModeCalls: UnifiedMode[] = []
    let releaseFirstSetMode!: () => void
    let holdFirstSetMode = false

    const mockAdapter: IAgentAdapter = {
      engine: 'agy',
      supportsSteer: false,
      ensureSession: async () => 'ext-1',
      sendPrompt: async (params, callbacks) => {
        sentPrompts.push(params)
        callbacks.onEvent(params.sessionId, {
          type: 'turn.completed',
          turnId: 't-1',
          stopReason: 'end_turn'
        })
      },
      steerTurn: async () => ({ accepted: false, reason: 'unsupported' }),
      setMode: async (_sid, mode) => {
        setModeCalls.push(mode)
        if (holdFirstSetMode && mode === 'turbo') {
          holdFirstSetMode = false
          await new Promise<void>((resolve) => {
            releaseFirstSetMode = resolve
          })
        }
      },
      respondApproval: async () => {},
      respondUserInput: async () => {},
      abortTurn: async () => {},
      compactSession: async () => ({ method: 'noop' }),
      closeSession: async () => {},
      disposeAll: async () => {}
    }

    const core = new PatchbayCore({
      dataRoot: appData,
      inMemoryDb: true,
      adapters: { agy: mockAdapter, codex: { ...mockAdapter, engine: 'codex' } }
    })
    cores.push(core)

    const project = core.createProject({ name: 'p1-02', rootPath: repoDir })

    // Case 1: Remote with forceApproval=true racing against desktop setSessionMode('turbo')
    const s1 = core.createSession({ projectId: project.id, engine: 'agy', mode: 'approve-edits' })
    holdFirstSetMode = true
    const modeSwitchPromise1 = core.setSessionMode(s1.id, 'turbo')
    const remoteTurnPromise1 = core.sendPrompt(
      { sessionId: s1.id, text: 'remote task with forceApproval', mode: 'approve-edits' },
      { isRemoteTriggered: true, forceApproval: true }
    )
    // Wait until setSessionMode is queued and executePrompt hits the pendingModeUpdates gate
    await flushMicrotasks(12)
    releaseFirstSetMode()
    await Promise.all([modeSwitchPromise1, remoteTurnPromise1])

    expect(sentPrompts).toHaveLength(1)
    expect(sentPrompts[0]!.mode).toBe('approve-edits')
    expect(sentPrompts[0]!.forceApproval).toBe(true)
    expect(core.repo.getSession(s1.id)?.mode).toBe('approve-edits')

    // Case 2: Remote with forceApproval=false racing against desktop setSessionMode('turbo') -> clamped to 'auto'
    const s2 = core.createSession({ projectId: project.id, engine: 'agy', mode: 'approve-edits' })
    holdFirstSetMode = true
    const modeSwitchPromise2 = core.setSessionMode(s2.id, 'turbo')
    const remoteTurnPromise2 = core.sendPrompt(
      { sessionId: s2.id, text: 'remote task without forceApproval', mode: 'approve-edits' },
      { isRemoteTriggered: true, forceApproval: false }
    )
    await flushMicrotasks(12)
    releaseFirstSetMode()
    await Promise.all([modeSwitchPromise2, remoteTurnPromise2])

    expect(sentPrompts).toHaveLength(2)
    expect(sentPrompts[1]!.mode).toBe('auto')
    expect(sentPrompts[1]!.forceApproval).toBe(true)
    expect(core.repo.getSession(s2.id)?.mode).toBe('auto')

    // Case 3: Remote with forceApproval=true racing against desktop setSessionMode('auto') -> clamped to 'approve-edits'
    const s3 = core.createSession({ projectId: project.id, engine: 'agy', mode: 'read-only' })
    const remoteTurnPromise3 = core.sendPrompt(
      { sessionId: s3.id, text: 'remote task vs auto', mode: 'approve-edits' },
      { isRemoteTriggered: true, forceApproval: true }
    )
    const modeSwitchPromise3 = core.setSessionMode(s3.id, 'auto')
    await Promise.all([modeSwitchPromise3, remoteTurnPromise3])
    expect(sentPrompts).toHaveLength(3)
    expect(sentPrompts[2]!.mode).toBe('approve-edits')

    // Case 4: Desktop-triggered turn still legitimately adopts concurrent setSessionMode('turbo')
    const s4 = core.createSession({ projectId: project.id, engine: 'agy', mode: 'approve-edits' })
    holdFirstSetMode = true
    const modeSwitchPromise4 = core.setSessionMode(s4.id, 'turbo')
    const desktopTurnPromise = core.sendPrompt({
      sessionId: s4.id,
      text: 'desktop task adopts turbo',
      mode: 'approve-edits'
    })
    await flushMicrotasks(12)
    releaseFirstSetMode()
    await Promise.all([modeSwitchPromise4, desktopTurnPromise])

    expect(sentPrompts).toHaveLength(4)
    expect(sentPrompts[3]!.mode).toBe('turbo')
    expect(sentPrompts[3]!.forceApproval).toBe(false)
    expect(setModeCalls).toContain('approve-edits')
  })
})

describe('P1-03: Mermaid config hardening, SVG/CSS sanitization & Shadow DOM isolation', () => {
  it('locks sensitive Mermaid config keys and bounds maxTextSize and maxEdges', () => {
    const darkCfg = buildMermaidConfig('dark')
    const lightCfg = buildMermaidConfig('light')

    for (const cfg of [darkCfg, lightCfg]) {
      expect(cfg.securityLevel).toBe('strict')
      expect(cfg.maxTextSize).toBe(MERMAID_MAX_TEXT_SIZE)
      expect(cfg.maxEdges).toBe(MERMAID_MAX_EDGES)
      expect(cfg.secure).toEqual(expect.arrayContaining([...MERMAID_SECURE_CONFIG_KEYS]))
      expect(cfg.secure).toContain('themeCSS')
      expect(cfg.secure).toContain('themeVariables')
      expect(cfg.secure).toContain('flowchart')
    }
  })

  it('strips external URLs, global CSS leaks, sibling escapes, dangerous tags and handlers while keeping internal refs', () => {
    const maliciousCss = [
      '@import url("https://evil.test/steal.css");',
      'body { display: none !important; background: url(https://evil.test/body.png); }',
      ':root { --accent: red; }',
      ':host { opacity: 0; }',
      '#patchbay-mermaid-7 ~ .approval-card { display: none; }',
      '.approval-btn { position: fixed; inset: 0; background-image: url("https://evil.test/btn"); }',
      '#patchbay-mermaid-7 .node rect { fill: #1b2230; marker-end: url(#patchbay-mermaid-7_arrow); }'
    ].join('\n')

    const safeCss = sanitizeMermaidCss(maliciousCss, 'patchbay-mermaid-7')
    expect(safeCss).not.toContain('@import')
    expect(safeCss).not.toContain('evil.test')
    expect(safeCss).not.toContain('body')
    expect(safeCss).not.toContain(':root')
    expect(safeCss).not.toContain(':host')
    expect(safeCss).not.toContain('~ .approval-card')
    expect(safeCss).not.toContain('position: fixed')
    expect(safeCss).toContain('#patchbay-mermaid-7 .approval-btn')
    expect(safeCss).toContain('position: static')
    expect(safeCss).toContain('url(#patchbay-mermaid-7_arrow)')

    const maliciousSvg = [
      '<svg id="patchbay-mermaid-7" viewBox="0 0 200 100" onload="alert(1)">',
      `<style>${maliciousCss}</style>`,
      '<script>window.pwned = true</script>',
      '<foreignObject width="120" height="40" style="position:fixed;background:url(https://evil.test/fo)">',
      '<div><span class="nodeLabel">Safe Node</span><img src="https://evil.test/pixel.png" onerror="alert(2)" /><iframe src="https://evil.test"></iframe></div>',
      '</foreignObject>',
      '<image xlink:href="https://evil.test/leak.svg" />',
      '<path d="M0 0 L10 10" marker-end="url(#patchbay-mermaid-7_arrow)" filter="url(https://evil.test/f.svg#x)" />',
      '</svg>'
    ].join('')

    const sanitized = sanitizeMermaidSvg(maliciousSvg, 'patchbay-mermaid-7')
    expect(sanitized).not.toContain('<script')
    expect(sanitized).not.toContain('<iframe')
    expect(sanitized).not.toContain('onload=')
    expect(sanitized).not.toContain('onerror=')
    expect(sanitized).not.toContain('evil.test')
    expect(sanitized).not.toContain('position:fixed')
    expect(sanitized).not.toContain('position: fixed')
    expect(sanitized).toContain('<span class="nodeLabel">Safe Node</span>')
    expect(sanitized).toContain('marker-end="url(#patchbay-mermaid-7_arrow)"')
    expect(sanitized).toContain('filter="none"')
  })

  it('mounts sanitized Mermaid SVG inside a closed Shadow DOM when stage supports attachShadow', async () => {
    const prevDoc = (globalThis as Record<string, unknown>).document
    ;(globalThis as Record<string, unknown>).document = {
      documentElement: { getAttribute: () => 'dark' },
      getElementById: () => null,
      querySelectorAll: () => []
    }
    try {
      const initialize = vi.fn()
      const render = vi.fn(async (id: string) => ({
        svg: `<svg id="${id}" viewBox="0 0 300 120"><style>body{display:none}.leak{background:url(https://evil.test/x)}#${id} .node{fill:#fff}</style><g class="node">ok</g></svg>`
      }))
      setMermaidLoaderForTests(
        async () => ({ initialize, render }) as unknown as typeof import('mermaid')['default']
      )

      const shadowSvgStyle: Record<string, string> = {}
      const shadowRoot = {
        innerHTML: '',
        querySelector: (sel: string) =>
          sel === 'svg' && shadowRoot.innerHTML.includes('<svg')
            ? {
                getAttribute: (attr: string) => (attr === 'viewBox' ? '0 0 300 120' : null),
                style: shadowSvgStyle
              }
            : null
      }
      const attachShadow = vi.fn(() => shadowRoot)
      const stage = {
        innerHTML: '<div class="md-mermaid-status">loading</div>',
        textContent: 'loading',
        dataset: {} as Record<string, string>,
        attachShadow,
        querySelector: () => null
      }
      const classes = new Set<string>(['md-code-block', 'md-mermaid-block'])
      const errorEl = { textContent: '', hidden: true }
      const toggleBtn = { disabled: false, textContent: '源码', setAttribute: vi.fn() }
      const resetBtn = { textContent: '100%' }
      const codeEl = { textContent: 'flowchart LR\n  A --> B' }
      const block = {
        isConnected: true,
        dataset: {
          mermaidBlock: '1',
          mermaidState: 'pending',
          mermaidView: 'diagram',
          codeIndex: '0'
        } as Record<string, string>,
        classList: {
          add: (...names: string[]) => names.forEach((n) => classes.add(n)),
          remove: (...names: string[]) => names.forEach((n) => classes.delete(n))
        },
        matches: (sel: string) => sel === '[data-mermaid-block="1"]',
        closest: () => null,
        querySelector: (sel: string) => {
          if (sel === '.md-mermaid-stage') return stage
          if (sel === '.md-mermaid-error') return errorEl
          if (sel === 'button[data-mermaid-toggle="1"]') return toggleBtn
          if (sel === 'button[data-mermaid-zoom="reset"]') return resetBtn
          if (sel === 'pre.md-mermaid-source code') return codeEl
          return null
        }
      } as unknown as HTMLElement

      renderMermaidBlocksInContainer(
        { querySelectorAll: () => [block] } as unknown as ParentNode,
        { theme: 'dark' }
      )
      await flushMicrotasks()

      expect(attachShadow).toHaveBeenCalledWith({ mode: 'closed' })
      expect(stage.textContent).toBe('')
      expect(shadowRoot.innerHTML).toContain('contain:layout paint')
      expect(shadowRoot.innerHTML).toContain('<svg')
      expect(shadowRoot.innerHTML).not.toContain('evil.test')
      expect(shadowRoot.innerHTML).not.toContain('body{')
      expect(stage.dataset.mermaidBaseWidth).toBe('300')
      expect(shadowSvgStyle.width).toBe('300px')
    } finally {
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document
      else (globalThis as Record<string, unknown>).document = prevDoc
    }
  })

  it('blocks all 16 real-world Mermaid SVG/CSS bypass payloads while preserving normal flowchart & sequence SVGs', () => {
    const scopeId = 's1'
    const bypassPayloads: Array<{ name: string; svg: string; mustNotMatch: RegExp[] }> = [
      {
        name: '1. HTML entity in style attr url()',
        svg: '<svg id="s1"><rect style="background:&#117;rl(https://evil.test/a.png)" /></svg>',
        mustNotMatch: [/evil\.test/i]
      },
      {
        name: '2. HTML entity parens in style attr url&#40;...&#41;',
        svg: '<svg id="s1"><rect style="background:url&#40;https://evil.test/b.png&#41;" /></svg>',
        mustNotMatch: [/evil\.test/i]
      },
      {
        name: '3. HTML entity colon in position&#58;fixed',
        svg: '<svg id="s1"><foreignObject style="position&#58;fixed;inset:0"><div>x</div></foreignObject></svg>',
        mustNotMatch: [/position\s*:\s*fixed/i]
      },
      {
        name: '4. CSS backslash escape \\75 rl(...) in style attr',
        svg: '<svg id="s1"><rect style="background:\\75 rl(https://evil.test/d.png)" /></svg>',
        mustNotMatch: [/evil\.test/i]
      },
      {
        name: '5. CSS backslash escape p\\6f sition:fixed in <style>',
        svg: '<svg id="s1"><style>#s1 .a{p\\6f sition:fixed;inset:0}</style><g class="a" /></svg>',
        mustNotMatch: [/position\s*:\s*fixed/i, /p\\6f/i]
      },
      {
        name: '6. Quoted URL containing parentheses url("...e(1).png")',
        svg: '<svg id="s1"><style>#s1 .a{background:url("https://evil.test/e(1).png")}</style></svg>',
        mustNotMatch: [/evil\.test/i]
      },
      {
        name: '7. </style > closing tag with trailing whitespace',
        svg: '<svg id="s1"><style>body{display:none;background:url(https://evil.test/f.png)}</style ><g /></svg>',
        mustNotMatch: [/evil\.test/i, /body\s*\{/i]
      },
      {
        name: '8. Unclosed <style> tag',
        svg: '<svg id="s1"><style>body{display:none;background:url(https://evil.test/unclosed.png)}',
        mustNotMatch: [/evil\.test/i, /body\s*\{/i]
      },
      {
        name: '9. HTML5 slash attribute separator on <img/src=...>',
        svg: '<svg id="s1"><foreignObject><img/src="https://evil.test/g.png"></foreignObject></svg>',
        mustNotMatch: [/evil\.test/i]
      },
      {
        name: '10. HTML5 slash attribute separator on <svg/onload=...>',
        svg: '<svg/onload="alert(1)" id="s1"><g /></svg>',
        mustNotMatch: [/onload/i, /alert\(1\)/i]
      },
      {
        name: '11. HTML entity inside SVG <style> block',
        svg: '<svg id="s1"><style>#s1 .a{background:&#117;rl(https://evil.test/h.png)}</style></svg>',
        mustNotMatch: [/evil\.test/i]
      },
      {
        name: '12. Unquoted style attribute',
        svg: '<svg id="s1"><rect style=background:url(https://evil.test/i.png) /></svg>',
        mustNotMatch: [/evil\.test/i]
      },
      {
        name: '13. HTML entity in presentation filter attribute',
        svg: '<svg id="s1"><path filter="&#117;rl(https://evil.test/j.svg#f)" d="M0 0" /></svg>',
        mustNotMatch: [/evil\.test/i]
      },
      {
        name: '14. Unquoted presentation filter attribute',
        svg: '<svg id="s1"><path filter=url(https://evil.test/k.svg#f) d="M0 0" /></svg>',
        mustNotMatch: [/evil\.test/i]
      },
      {
        name: '15. Nested image-set(url("...l(1).png") 1x)',
        svg: '<svg id="s1"><style>#s1 .a{background-image:image-set(url("https://evil.test/l(1).png") 1x);border-image-source:-webkit-image-set(url("https://evil.test/l(2).png") 1x)}</style></svg>',
        mustNotMatch: [/evil\.test/i, /image-set/i]
      },
      {
        name: '16. Nested reconstructed <scr<script></script>ipt> tag',
        svg: '<svg id="s1"><scr<script></script>ipt>alert(1)</script><g /></svg>',
        mustNotMatch: [/<script\b/i]
      }
    ]

    expect(bypassPayloads).toHaveLength(16)
    for (const payload of bypassPayloads) {
      const sanitized = sanitizeMermaidSvg(payload.svg, scopeId)
      for (const forbidden of payload.mustNotMatch) {
        expect(sanitized, `Payload failed: ${payload.name}`).not.toMatch(forbidden)
      }
    }

    // Extra CSS escape selector/at-rule & sticky positioning checks
    const escapedCss = sanitizeMermaidCss(
      '\\40 import "https://evil.test/x.css"; b\\6f dy{display:none} #s1 .a{position:sticky;background:u/*c*/rl(https://evil.test/c.png)}',
      scopeId
    )
    expect(escapedCss).not.toContain('evil.test')
    expect(escapedCss).not.toContain('body')
    expect(escapedCss).not.toContain('@import')
    expect(escapedCss).not.toContain('sticky')
    expect(escapedCss).toContain('position: static')

    // Verify normal Mermaid flowchart & sequence SVGs survive intact
    const normalFlowchartSvg = [
      '<svg id="patchbay-mermaid-1" viewBox="0 0 320 140" xmlns="http://www.w3.org/2000/svg">',
      '<style>#patchbay-mermaid-1 .node rect{fill:#1b2230;stroke:#4f8cff;}#patchbay-mermaid-1 .edgePath path{stroke:#7c93b8;marker-end:url(#patchbay-mermaid-1_arrow);}</style>',
      '<defs><marker id="patchbay-mermaid-1_arrow" viewBox="0 0 10 10"><path d="M 0 0 L 10 5 L 0 10 z" /></marker></defs>',
      '<g class="node"><rect width="100" height="40" rx="6" /><foreignObject width="100" height="40"><div xmlns="http://www.w3.org/1999/xhtml"><span class="nodeLabel">Start &amp; Init</span></div></foreignObject></g>',
      '<g class="edgePath"><path d="M100 20 L200 20" marker-end="url(#patchbay-mermaid-1_arrow)" /></g>',
      '</svg>'
    ].join('')
    const safeFlowchart = sanitizeMermaidSvg(normalFlowchartSvg, 'patchbay-mermaid-1')
    expect(safeFlowchart).toContain('viewBox="0 0 320 140"')
    expect(safeFlowchart).toContain('fill:#1b2230')
    expect(safeFlowchart).toContain('marker-end="url(#patchbay-mermaid-1_arrow)"')
    expect(safeFlowchart).toContain('url(#patchbay-mermaid-1_arrow)')
    expect(safeFlowchart).toContain('<span class="nodeLabel">Start &amp; Init</span>')

    const normalSequenceSvg = [
      '<svg id="patchbay-mermaid-2" viewBox="0 0 400 200">',
      '<style>#patchbay-mermaid-2 .actor{fill:#1b2230;stroke:#4f8cff;}</style>',
      '<g><rect class="actor" x="10" y="10" width="80" height="36" /><text x="50" y="32">Client</text><line x1="90" y1="70" x2="300" y2="70" marker-end="url(#patchbay-mermaid-2_arrowhead)" /></g>',
      '</svg>'
    ].join('')
    const safeSequence = sanitizeMermaidSvg(normalSequenceSvg, 'patchbay-mermaid-2')
    expect(safeSequence).toContain('class="actor"')
    expect(safeSequence).toContain('<text x="50" y="32">Client</text>')
    expect(safeSequence).toContain('marker-end="url(#patchbay-mermaid-2_arrowhead)"')

    // Verify DOMParser branch is invoked when available in browser environments
    const prevDomParser = (globalThis as Record<string, unknown>).DOMParser
    try {
      const removedNodes: string[] = []
      const removedAttrs: string[] = []
      const styleNode = {
        localName: 'style',
        tagName: 'STYLE',
        attributes: [{ name: 'onload', value: 'alert(1)', namespaceURI: null, localName: 'onload' }],
        textContent: 'body{display:none}#s1 .ok{background:url("https://evil.test/e(1).png");fill:#fff}',
        remove: () => removedNodes.push('style'),
        removeAttribute: (n: string) => removedAttrs.push(`style:${n}`),
        setAttribute: () => {}
      }
      const scriptNode = {
        localName: 'script',
        tagName: 'SCRIPT',
        attributes: [],
        textContent: 'alert(1)',
        remove: () => removedNodes.push('script'),
        removeAttribute: () => {},
        setAttribute: () => {}
      }
      const rectAttrs = new Map<string, string>([
        ['onload', 'alert(2)'],
        ['style', 'position:fixed;background:url("https://evil.test/e(1).png")'],
        ['filter', 'url(https://evil.test/f.svg#x)'],
        ['href', 'https://evil.test/link']
      ])
      const rectNode = {
        localName: 'rect',
        tagName: 'rect',
        get attributes() {
          return Array.from(rectAttrs.entries()).map(([name, value]) => ({
            name,
            value,
            namespaceURI: null,
            localName: name
          }))
        },
        remove: () => removedNodes.push('rect'),
        removeAttribute: (n: string) => {
          removedAttrs.push(`rect:${n}`)
          rectAttrs.delete(n)
        },
        setAttribute: (n: string, v: string) => {
          rectAttrs.set(n, v)
        }
      }
      const parseFromString = vi.fn(() => ({
        body: {
          contains: () => true,
          querySelectorAll: () => [scriptNode, styleNode, rectNode],
          get innerHTML() {
            return `<svg id="s1"><style>${styleNode.textContent}</style><rect style="${rectAttrs.get('style') ?? ''}" filter="${rectAttrs.get('filter') ?? ''}" /></svg>`
          }
        }
      }))
      ;(globalThis as Record<string, unknown>).DOMParser = class MockDOMParser {
        parseFromString = parseFromString
      }

      const domSanitized = sanitizeMermaidSvg('<svg id="s1"><script>alert(1)</script></svg>', 's1')
      expect(parseFromString).toHaveBeenCalledWith(
        '<svg id="s1"><script>alert(1)</script></svg>',
        'text/html'
      )
      expect(removedNodes).toContain('script')
      expect(removedAttrs).toContain('style:onload')
      expect(removedAttrs).toContain('rect:onload')
      expect(removedAttrs).toContain('rect:href')
      expect(rectAttrs.get('style')).toBe('position: static;background:none')
      expect(rectAttrs.get('filter')).toBe('none')
      expect(domSanitized).not.toContain('evil.test')
      expect(domSanitized).not.toContain('body{')
      expect(domSanitized).toContain('fill:#fff')
    } finally {
      if (prevDomParser === undefined) delete (globalThis as Record<string, unknown>).DOMParser
      else (globalThis as Record<string, unknown>).DOMParser = prevDomParser
    }

    // Verify 03-chat-markdown.css enforces layout/paint containment on .md-mermaid-stage
    const chatCss = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/styles/03-chat-markdown.css'),
      'utf8'
    )
    const stageRuleMatch = chatCss.match(/\.md-mermaid-stage\s*\{[^}]*\}/)
    expect(stageRuleMatch?.[0]).toContain('contain: layout paint')
  })

  it('blocks CSS <bad-string-token> newline escapes, nested </style> mXSS reconstructions, and SVG marker external URLs', () => {
    const scopeId = 's1'

    // 1. P1-03a: Unescaped \n / \r / \f inside single & double quotes in inline style attrs
    const attrNewlinePayloads = [
      '<svg id="s1"><rect style="content:&quot;x&#10;;background:url(https://evil.test/nl-dq.png)" /></svg>',
      '<svg id="s1"><rect style="content:\'x&#10;;background:url(https://evil.test/nl-sq.png)" /></svg>',
      '<svg id="s1"><rect style="content:&quot;x&#13;;background:url(https://evil.test/cr-dq.png)" /></svg>',
      '<svg id="s1"><rect style="content:\'x&#13;;background:url(https://evil.test/cr-sq.png)" /></svg>',
      '<svg id="s1"><rect style="content:&quot;x&#12;;background:url(https://evil.test/ff-dq.png)" /></svg>',
      '<svg id="s1"><rect style="content:\'x&#12;;background:url(https://evil.test/ff-sq.png)" /></svg>'
    ]
    for (const svg of attrNewlinePayloads) {
      const sanitized = sanitizeMermaidSvg(svg, scopeId)
      expect(sanitized).not.toContain('evil.test')
      expect(sanitized).toContain('background:none')
    }

    // 2. P1-03a: Unescaped \n / \r / \f inside <style> declarations & scope escapes
    for (const nl of ['\n', '\r', '\f']) {
      for (const q of ['"', "'"]) {
        const declCss = sanitizeMermaidCss(
          `#s1 .a{content:${q}x${nl};background:url(https://evil.test/style-nl.png)}`,
          scopeId
        )
        expect(declCss).not.toContain('evil.test')
        expect(declCss).toContain('background:none')

        const escapedDeclCss = sanitizeMermaidCss(
          `#s1 .a{content:${q}x${nl};background:\\75 rl(https://evil.test/style-nl-esc.png)}`,
          scopeId
        )
        expect(escapedDeclCss).not.toContain('evil.test')
        expect(escapedDeclCss).toContain('background:none')

        const scopeEscapeCss = sanitizeMermaidCss(
          `#s1 .a{content:${q}x${nl}} body { display: none; background: url(https://evil.test/nl-scope.png); }\n#s1 .b{color:${q}red${q}}`,
          scopeId
        )
        expect(scopeEscapeCss).not.toContain('evil.test')
        expect(scopeEscapeCss).not.toContain('body')
        expect(scopeEscapeCss).toContain('#s1 .b{color:')
      }
    }

    // Selector-list <bad-string-token> escape & cross-rule quote smuggling
    const selectorEscapeCss = sanitizeMermaidCss(
      '#s1 [x="a\n], body, .approval-btn{color:red}',
      scopeId
    )
    expect(selectorEscapeCss).not.toContain('body')
    expect(selectorEscapeCss).toBe('#s1 .approval-btn{color:red}')

    const crossRuleSmuggle = sanitizeMermaidCss(
      '#s1 .a{content:"x\n} #s1 .b{a:" ;background:url(https://evil.test/smuggle.png);"}',
      scopeId
    )
    expect(crossRuleSmuggle).toContain('#s1 .a{content:"x"}')

    // Valid CSS backslash + newline line continuation inside string stays intact and safe
    const continuationCss = sanitizeMermaidCss(
      '#s1 .a{content:"hello\\\nworld"; color: #fff}',
      scopeId
    )
    expect(continuationCss).toContain('#s1 .a{content:"helloworld"; color: #fff}')

    // 3. P1-03b: Mathematical elimination of `<` preventing any </style> mXSS reconstruction
    const threeLayerDecl = sanitizeMermaidCss(
      '#s1 .a{content:"\\3c\\3c\\3c\\2f\\2f\\2f style\\3e\\3c img src=https://evil.test/b1.png\\3e"}',
      scopeId
    )
    expect(threeLayerDecl).not.toContain('<')
    expect(threeLayerDecl).not.toMatch(/<\/style/i)
    expect(threeLayerDecl).not.toMatch(/<img/i)

    const keyframesDecl = sanitizeMermaidCss(
      '@keyframes k{from{content:"\\3c\\3c\\3c\\2f\\2f\\2f style\\3e\\3c img src=https://evil.test/kf.png\\3e"}}',
      scopeId
    )
    expect(keyframesDecl).not.toContain('<')
    expect(keyframesDecl).not.toMatch(/<\/style/i)

    const twoLayerSelector = sanitizeMermaidCss(
      '#s1 [x="\\3c\\3c\\2f\\2f style\\3e\\3c img src=https://evil.test/x.png\\3e"]{color:red}',
      scopeId
    )
    expect(twoLayerSelector).not.toContain('<')
    expect(twoLayerSelector).not.toMatch(/<\/style/i)

    const nineLayerForeignObjectSvg =
      '<svg id="s1"><foreignObject><style>#s1 .a{content:"\\3c\\3c\\3c\\3c\\3c\\3c\\3c\\3c\\3c\\2f\\2f\\2f\\2f\\2f\\2f\\2f\\2f\\2f style\\3e\\3c img src=https://evil.test/fo9.png\\3e"}</style></foreignObject></svg>'
    const safeNineLayer = sanitizeMermaidSvg(nineLayerForeignObjectSvg, scopeId)
    expect(safeNineLayer).not.toMatch(/<img\b/i)
    const innerStyleMatch = safeNineLayer.match(/<style>([\s\S]*?)<\/style>/)
    expect(innerStyleMatch?.[1] ?? '').not.toContain('<')

    // Token-merging guards around `<` replacement
    const tokenMergeCss = sanitizeMermaidCss(
      'body<{display:none} #s1 .a{position:<fixed;background:url<(https://evil.test/tm.png)}',
      scopeId
    )
    expect(tokenMergeCss).not.toContain('<')
    expect(tokenMergeCss).not.toContain('body')
    expect(tokenMergeCss).not.toContain('fixed')
    expect(tokenMergeCss).not.toContain('evil.test')
    expect(tokenMergeCss).toContain('position: static')

    // Normal child combinator `>` in Mermaid selectors remains intact
    const childCombinatorCss = sanitizeMermaidCss(
      '#s1 > g > .node > rect { fill: #1b2230; stroke: #4f8cff; }',
      scopeId
    )
    expect(childCombinatorCss).toBe('#s1 > g > .node > rect{fill: #1b2230; stroke: #4f8cff;}')

    // 4. P2: SVG marker shorthand & marker-* presentation URL attributes
    const markerSvg =
      '<svg id="s1">' +
      '<path marker="url(https://evil.test/m.svg#x)" marker-start="url(https://evil.test/ms.svg#x)" marker-mid="url(https://evil.test/mm.svg#x)" marker-end="url(https://evil.test/me.svg#x)" d="M0 0" />' +
      '<path marker="url(#s1_arrow)" marker-end="url(#s1_arrow_end)" d="M0 0 L10 10" />' +
      '</svg>'
    const safeMarkerSvg = sanitizeMermaidSvg(markerSvg, scopeId)
    expect(safeMarkerSvg).not.toContain('evil.test')
    expect(safeMarkerSvg).toContain('marker="none"')
    expect(safeMarkerSvg).toContain('marker-start="none"')
    expect(safeMarkerSvg).toContain('marker-mid="none"')
    expect(safeMarkerSvg).toContain('marker-end="none"')
    expect(safeMarkerSvg).toContain('marker="url(#s1_arrow)"')
    expect(safeMarkerSvg).toContain('marker-end="url(#s1_arrow_end)"')
  })
})

describe('P1-04: Production file:// CSP meta injection, scoped onHeadersReceived & defaultSession permission guards', () => {
  it('builds production meta CSP aligned with PRODUCTION_RENDERER_CSP without frame-ancestors and configures Vite build-only plugin', () => {
    expect(PRODUCTION_RENDERER_CSP).toContain("frame-ancestors 'none'")
    expect(PRODUCTION_RENDERER_META_CSP).not.toContain('frame-ancestors')
    expect(PRODUCTION_RENDERER_META_CSP).toContain("default-src 'self'")
    expect(PRODUCTION_RENDERER_META_CSP).toContain("script-src 'self'")
    expect(PRODUCTION_RENDERER_META_CSP).toContain("object-src 'none'")
    expect(PRODUCTION_RENDERER_META_CSP).not.toContain('unsafe-eval')
    expect(buildProductionMetaCsp("default-src 'self'; frame-ancestors 'none'; object-src 'none'")).toBe(
      "default-src 'self'; object-src 'none'"
    )

    const plugin = productionRendererCspMeta()
    expect(plugin.apply).toBe('build')
    const hook = plugin.transformIndexHtml
    expect(typeof hook).toBe('function')
    const tags = (hook as () => Array<{ tag: string; attrs: Record<string, string>; injectTo: string }>)()
    expect(tags).toEqual([
      {
        tag: 'meta',
        attrs: {
          'http-equiv': 'Content-Security-Policy',
          content: PRODUCTION_RENDERER_META_CSP
        },
        injectTo: 'head-prepend'
      }
    ])
  })

  it('scopes onHeadersReceived CSP injection strictly to file://, http://127.0.0.1 and http://localhost', () => {
    expect(isLocalRendererCspUrl('file:///C:/app/out/renderer/index.html')).toBe(true)
    expect(isLocalRendererCspUrl('http://127.0.0.1:4318/index.html')).toBe(true)
    expect(isLocalRendererCspUrl('http://localhost:5173/')).toBe(true)
    expect(isLocalRendererCspUrl('https://example.com/avatar.png')).toBe(false)
    expect(isLocalRendererCspUrl('http://localhost.evil.com/')).toBe(false)
    expect(isLocalRendererCspUrl('http://192.168.1.20:4318/')).toBe(false)
    expect(isLocalRendererCspUrl(undefined)).toBe(false)

    let listener:
      | ((
          details: HeadersReceivedDetailsLike,
          callback: (res: { responseHeaders?: Record<string, string[]> }) => void
        ) => void)
      | null = null
    installProductionRendererCsp(
      {
        webRequest: {
          onHeadersReceived(fn) {
            listener = fn
          }
        }
      },
      false
    )
    expect(listener).toBeTypeOf('function')

    // Local file:// gets CSP injected
    let localHeaders: Record<string, string[]> | undefined
    listener!(
      { url: 'file:///app/out/renderer/index.html', responseHeaders: { 'X-Local': ['1'] } },
      (res) => {
        localHeaders = res.responseHeaders
      }
    )
    expect(localHeaders?.['Content-Security-Policy']).toEqual([PRODUCTION_RENDERER_CSP])

    // External HTTPS response is passed through untouched
    const externalInput = { 'Content-Type': ['image/png'], 'Cache-Control': ['max-age=60'] }
    let externalHeaders: Record<string, string[]> | undefined
    listener!(
      { url: 'https://cdn.example.com/pic.png', responseHeaders: externalInput },
      (res) => {
        externalHeaders = res.responseHeaders
      }
    )
    expect(externalHeaders).toEqual(externalInput)
    expect(externalHeaders?.['Content-Security-Policy']).toBeUndefined()
  })

  it('installs origin-scoped default-deny permission handlers allowing clipboard-read only for local main-frame origins', () => {
    expect([...DEFAULT_SESSION_ALLOWED_PERMISSIONS].sort()).toEqual([
      'clipboard-read',
      'clipboard-sanitized-write',
      'notifications'
    ])
    expect(isAllowedDefaultSessionPermission('clipboard-read')).toBe(true)
    expect(isAllowedDefaultSessionPermission('clipboard-sanitized-write')).toBe(true)
    expect(isAllowedDefaultSessionPermission('notifications')).toBe(true)
    expect(isAllowedDefaultSessionPermission('media')).toBe(false)
    expect(isLocalRendererCspUrl('file://evil.com/share/index.html')).toBe(false)
    expect(isLocalRendererCspUrl('file://localhost/C:/app/index.html')).toBe(true)
    expect(
      isLocalMainFramePermissionOrigin({
        webContents: { getURL: () => 'file:///C:/app/out/renderer/index.html' },
        requestingOrigin: 'null',
        details: { isMainFrame: true }
      }).allowed
    ).toBe(true)
    expect(
      isLocalMainFramePermissionOrigin({
        webContents: { getURL: () => 'https://evil.test/' },
        requestingOrigin: 'null',
        details: { isMainFrame: true }
      }).allowed
    ).toBe(false)

    let requestHandler:
      | ((
          wc: unknown,
          permission: string,
          callback: (granted: boolean) => void,
          details?: unknown
        ) => void)
      | null = null
    let checkHandler:
      | ((wc: unknown, permission: string, origin: string, details?: unknown) => boolean)
      | null = null
    const deniedEvents: Array<{
      permission: string
      kind: 'request' | 'check'
      origin?: string
    }> = []

    const res = installDefaultSessionPermissionGuards(
      {
        setPermissionRequestHandler(fn) {
          requestHandler = fn
        },
        setPermissionCheckHandler(fn) {
          checkHandler = fn
        }
      },
      {
        onDenied: (permission, kind, origin) => deniedEvents.push({ permission, kind, origin })
      }
    )

    expect(res).toEqual({ requestHandlerInstalled: true, checkHandlerInstalled: true })
    expect(requestHandler).toBeTypeOf('function')
    expect(checkHandler).toBeTypeOf('function')

    const localMainFrames = [
      {
        wc: { getURL: () => 'file:///C:/app/out/renderer/index.html' },
        origin: 'file://',
        details: { requestingUrl: 'file:///C:/app/out/renderer/index.html', isMainFrame: true }
      },
      {
        wc: { getURL: () => 'http://127.0.0.1:4318/' },
        origin: 'http://127.0.0.1:4318',
        details: { requestingUrl: 'http://127.0.0.1:4318/', isMainFrame: true }
      },
      {
        wc: { getURL: () => 'http://localhost:5173/' },
        origin: 'http://localhost:5173',
        details: { requestingUrl: 'http://localhost:5173/', isMainFrame: true }
      }
    ]

    // Local main-frame origins are granted clipboard-read, clipboard-sanitized-write & notifications
    for (const ctx of localMainFrames) {
      for (const perm of ['clipboard-read', 'clipboard-sanitized-write', 'notifications']) {
        let granted = false
        requestHandler!(
          ctx.wc,
          perm,
          (ok) => {
            granted = ok
          },
          ctx.details
        )
        expect(granted).toBe(true)
        expect(checkHandler!(ctx.wc, perm, ctx.origin, ctx.details)).toBe(true)
      }
    }

    // High-risk permissions remain denied even for local main-frame origins
    const localCtx = localMainFrames[0]!
    for (const perm of ['media', 'camera', 'microphone', 'geolocation', 'hid', 'usb', 'openExternal']) {
      let granted = true
      requestHandler!(
        localCtx.wc,
        perm,
        (ok) => {
          granted = ok
        },
        localCtx.details
      )
      expect(granted).toBe(false)
      expect(checkHandler!(localCtx.wc, perm, localCtx.origin, localCtx.details)).toBe(false)
    }

    // External origins, subframes, and missing origins are denied ALL permissions (including clipboard-read)
    const untrustedContexts = [
      {
        name: 'external https',
        wc: { getURL: () => 'https://evil.test/' },
        origin: 'https://evil.test',
        details: { requestingUrl: 'https://evil.test/page', isMainFrame: true }
      },
      {
        name: 'LAN IP',
        wc: { getURL: () => 'http://192.168.1.20:4318/' },
        origin: 'http://192.168.1.20:4318',
        details: { requestingUrl: 'http://192.168.1.20:4318/', isMainFrame: true }
      },
      {
        name: 'remote file UNC host',
        wc: { getURL: () => 'file://evil.com/share/a.html' },
        origin: 'file://evil.com',
        details: { requestingUrl: 'file://evil.com/share/a.html', isMainFrame: true }
      },
      {
        name: 'external iframe inside local host',
        wc: { getURL: () => 'file:///C:/app/out/renderer/index.html' },
        origin: 'https://evil.test',
        details: { requestingUrl: 'https://evil.test/embed', isMainFrame: false }
      },
      {
        name: 'local subframe (isMainFrame=false)',
        wc: { getURL: () => 'file:///C:/app/out/renderer/index.html' },
        origin: 'file://',
        details: { requestingUrl: 'file:///C:/app/out/renderer/index.html', isMainFrame: false }
      },
      {
        name: 'missing origin fails closed',
        wc: {},
        origin: '',
        details: undefined
      }
    ]

    for (const untrusted of untrustedContexts) {
      for (const perm of ['clipboard-read', 'clipboard-sanitized-write', 'notifications', 'media']) {
        let granted = true
        requestHandler!(
          untrusted.wc,
          perm,
          (ok) => {
            granted = ok
          },
          untrusted.details
        )
        expect(granted, `request should deny ${perm} for ${untrusted.name}`).toBe(false)
        expect(
          checkHandler!(untrusted.wc, perm, untrusted.origin, untrusted.details),
          `check should deny ${perm} for ${untrusted.name}`
        ).toBe(false)
      }
    }

    expect(deniedEvents.length).toBeGreaterThanOrEqual(14 + untrustedContexts.length * 8)

    // Verify main/index.ts wires defaultSession permission guards
    const mainSrc = fs.readFileSync(path.resolve(__dirname, '../src/main/index.ts'), 'utf8')
    expect(mainSrc).toContain('installDefaultSessionPermissionGuards(session.defaultSession')
  })
})
