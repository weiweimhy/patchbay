import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CodexAppServerAdapter,
  extractCodexGuardianAutoReview,
  extractCodexPatchPreviews,
  extractCodexStrictReviewNotice,
  normalizeCodexReasoningSummary,
  normalizeCodexServiceTier
} from '@core/adapters/codex/CodexAppServerAdapter'
import type { JsonRpcStdioChildProcess } from '@core/adapters/JsonRpcStdioClient'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'
import { parseCodexModelListResult } from '@core/services/ModelDiscoveryService'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { createChatStore } from '@renderer/utils/chatStoreFactory'
import {
  CODEX_REASONING_SUMMARY_OPTIONS,
  formatReasoningSummaryLabel,
  formatServiceTierLabel,
  isHighCostServiceTier,
  resolveModelServiceTiers
} from '@renderer/utils/composerPickerHelpers'
import type { EventEnvelope, ModelOption, UnifiedEvent } from '@shared/events'
import type { RemoteGatewayConfig } from '@shared/gateway'

class FakeCodexDeepServerChild extends EventEmitter implements JsonRpcStdioChildProcess {
  public readonly pid = 48400
  public exitCode: number | null = null
  public killed = false
  public readonly stdin = new PassThrough()
  public readonly stdout = new PassThrough()
  public readonly stderr = new PassThrough()
  public readonly requests: Array<{
    id?: string | number
    method: string
    params: Record<string, unknown>
  }> = []
  public readonly clientResponses: Array<{ id: string | number; result?: unknown; error?: unknown }> = []
  private buf = ''
  private turnSeq = 0

  constructor(
    private readonly opts: {
      failFork?: boolean
      forkedThreadId?: string
      autoCompleteTurn?: boolean
      modelListData?: unknown[]
    } = {}
  ) {
    super()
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

  public sendServerRequest(
    id: string | number,
    method: string,
    params: Record<string, unknown>
  ): void {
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
        this.sendJson({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-codex-main' } } })
        return
      }
      if (msg.method === 'thread/resume' && id !== undefined) {
        this.sendJson({
          jsonrpc: '2.0',
          id,
          result: { thread: { id: String(params.threadId ?? 'thr-codex-resumed') } }
        })
        return
      }
      if (msg.method === 'thread/fork' && id !== undefined) {
        if (this.opts.failFork) {
          this.sendJson({
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: 'Method not found: thread/fork' }
          })
          return
        }
        this.sendJson({
          jsonrpc: '2.0',
          id,
          result: {
            thread: { id: this.opts.forkedThreadId ?? 'thr-codex-forked-1' }
          }
        })
        return
      }
      if (msg.method === 'model/list' && id !== undefined) {
        this.sendJson({
          jsonrpc: '2.0',
          id,
          result: { data: this.opts.modelListData ?? [] }
        })
        return
      }
      if (msg.method === 'turn/start' && id !== undefined) {
        this.turnSeq += 1
        const turnId = `turn-codex-${this.turnSeq}`
        this.sendJson({ jsonrpc: '2.0', id, result: { turn: { id: turnId } } })
        this.sendNotification('turn/started', { turn: { id: turnId } })
        if (this.opts.autoCompleteTurn) {
          setImmediate(() => {
            this.sendNotification('item/agentMessage/delta', { delta: `Reply for ${turnId}` })
            this.sendNotification('turn/completed', {
              turn: { id: turnId, status: 'completed' }
            })
          })
        }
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

describe('P8.4 Guardian autoApprovalReview ([UNSTABLE] defensive parsing) & fileChange/patchUpdated previews', () => {
  it('defensively parses full, partial, and drifted Guardian payloads without throwing or leaking raw fields', () => {
    expect(extractCodexGuardianAutoReview(null)).toBeNull()
    expect(extractCodexGuardianAutoReview({})).toBeNull()
    expect(extractCodexGuardianAutoReview({ review: { status: 'inProgress' } })).toBeNull()

    const approved = extractCodexGuardianAutoReview({
      threadId: 'thr-1',
      turnId: 'turn-1',
      reviewId: 'rev-1',
      targetItemId: 'item-cmd-1',
      review: {
        status: 'approved',
        riskLevel: 'low',
        rationale: 'Read-only test command\u0007 inside workspace'
      },
      action: { type: 'command', command: 'npm test', secretToken: 'SHOULD_NOT_LEAK' }
    })
    expect(approved).toEqual({
      targetItemId: 'item-cmd-1',
      autoReview: {
        decision: 'auto-approved',
        reason: '[低风险] Read-only test command inside workspace'
      }
    })
    expect(JSON.stringify(approved)).not.toContain('SHOULD_NOT_LEAK')

    // Missing optional fields (rationale/riskLevel/action omitted)
    const timedOutMinimal = extractCodexGuardianAutoReview({
      targetItemId: 'item-patch-2',
      review: { status: 'timedOut' }
    })
    expect(timedOutMinimal?.targetItemId).toBe('item-patch-2')
    expect(timedOutMinimal?.autoReview.decision).toBe('escalated')
    expect(timedOutMinimal?.escalationReason).toContain('超时')

    // Overlong rationale strictly bounded <= 240 chars
    const deniedLong = extractCodexGuardianAutoReview({
      targetItemId: 'item-cmd-3',
      review: {
        status: 'denied',
        riskLevel: 'high',
        rationale: 'R'.repeat(600)
      }
    })
    expect(deniedLong?.autoReview.decision).toBe('denied')
    expect(deniedLong?.autoReview.reason?.length).toBeLessThanOrEqual(240)
    expect(deniedLong?.escalationReason?.length).toBeLessThanOrEqual(240)

    const strictNotice = extractCodexStrictReviewNotice({
      threadId: 'thr-1',
      turnId: 'turn-1',
      startedAtMs: Date.now()
    })
    expect(strictNotice.itemId).toBeNull()
    expect(strictNotice.reason).toContain('严格人工审阅')
  })

  it('strictly bounds and sanitizes fileChange/patchUpdated previews (max 8 hunks, <=1600 per hunk, <=6000 total)', () => {
    const changes = Array.from({ length: 12 }, (_, idx) => ({
      path: `src/file-${idx}.ts\u0000`,
      kind: { type: 'update' },
      diff: `@@ -1,2 +1,2 @@\n-old\n+${'X'.repeat(2400)}`
    }))
    const extracted = extractCodexPatchPreviews({
      threadId: 'thr-1',
      turnId: 'turn-1',
      itemId: 'item-fc-1',
      changes
    })
    expect(extracted.itemId).toBe('item-fc-1')
    expect(extracted.diffPreviews.length).toBeLessThanOrEqual(8)
    let total = 0
    for (const preview of extracted.diffPreviews) {
      expect(preview.path).not.toContain('\u0000')
      expect(preview.diff.length).toBeLessThanOrEqual(1600)
      total += preview.diff.length
    }
    expect(total).toBeLessThanOrEqual(6000)
  })

  it('maps Guardian autoReview to tool.call and attaches escalationReason + patchUpdated diffPreviews to approval.request', async () => {
    const peer = new FakeCodexDeepServerChild()
    const events: UnifiedEvent[] = []
    const adapter = new CodexAppServerAdapter({
      clientOptions: {
        spawnFn: () => peer,
        killProcessTree: async (_pid, fb) => { fb?.() },
        killProcessTreeSync: (_pid, fb) => { fb?.() }
      }
    })

    await adapter.ensureSession(
      { sessionId: 's-guardian', cwd: process.cwd(), mode: 'approve-edits' },
      { onEvent: (_sid, ev) => events.push(ev) }
    )

    const turnPromise = adapter.sendPrompt(
      { sessionId: 's-guardian', cwd: process.cwd(), text: 'Apply fix', mode: 'approve-edits' },
      { onEvent: (_sid, ev) => events.push(ev) }
    )

    // Wait for turn/start to land
    await new Promise((r) => setTimeout(r, 20))

    // 1. Item starts first, then Guardian completes as auto-approved
    peer.sendNotification('item/started', {
      item: { id: 'cmd-1', type: 'commandExecution', command: 'npm run typecheck' }
    })
    peer.sendNotification('item/autoApprovalReview/completed', {
      threadId: 'thr-codex-main',
      turnId: 'turn-codex-1',
      reviewId: 'rev-cmd-1',
      targetItemId: 'cmd-1',
      review: { status: 'approved', riskLevel: 'low', rationale: 'Safe verification command' },
      action: { type: 'command', command: 'npm run typecheck', rawSecret: 'TOP_SECRET_ACTION' }
    })

    // 2. File change patchUpdated + Guardian escalation before approval request
    peer.sendNotification('item/fileChange/patchUpdated', {
      threadId: 'thr-codex-main',
      turnId: 'turn-codex-1',
      itemId: 'fc-1',
      changes: [
        {
          path: 'src/app.ts',
          kind: { type: 'update' },
          diff: '@@ -1,1 +1,1 @@\n-const a = 1\n+const a = 2'
        }
      ]
    })
    peer.sendNotification('item/autoApprovalReview/completed', {
      threadId: 'thr-codex-main',
      turnId: 'turn-codex-1',
      reviewId: 'rev-fc-1',
      targetItemId: 'fc-1',
      review: { status: 'timedOut', riskLevel: 'medium', rationale: 'Modifies production entry' },
      action: { type: 'applyPatch', files: ['src/app.ts'] }
    })
    peer.sendServerRequest(701, 'item/fileChange/requestApproval', {
      threadId: 'thr-codex-main',
      turnId: 'turn-codex-1',
      itemId: 'fc-1',
      startedAtMs: Date.now(),
      reason: '写入核心入口文件'
    })

    // 3. strictReviewRequired without targetItemId attaches to next command approval
    peer.sendNotification('autoApprovalReview/strictReviewRequired', {
      threadId: 'thr-codex-main',
      turnId: 'turn-codex-1',
      startedAtMs: Date.now()
    })
    peer.sendServerRequest(702, 'item/commandExecution/requestApproval', {
      threadId: 'thr-codex-main',
      turnId: 'turn-codex-1',
      itemId: 'cmd-strict-2',
      kind: 'command',
      command: 'rm -rf dist'
    })

    await new Promise((r) => setTimeout(r, 30))

    // Verify tool.call autoReview update
    const cmdToolUpdates = events.filter(
      (e): e is Extract<UnifiedEvent, { type: 'tool.call' }> =>
        e.type === 'tool.call' && e.callId === 'cmd-1'
    )
    expect(cmdToolUpdates.some((e) => e.autoReview?.decision === 'auto-approved')).toBe(true)
    expect(cmdToolUpdates.some((e) => e.autoReview?.reason?.includes('Safe verification command'))).toBe(
      true
    )

    // Verify file approval carries both escalationReason and diffPreviews, and no raw leak
    const approvalReqs = events.filter(
      (e): e is Extract<UnifiedEvent, { type: 'approval.request' }> =>
        e.type === 'approval.request'
    )
    expect(approvalReqs).toHaveLength(2)
    const fileReq = approvalReqs[0]!
    expect(fileReq.kind).toBe('file')
    expect(fileReq.escalationReason).toContain('Modifies production entry')
    expect(fileReq.diffPreviews).toEqual([
      {
        path: 'src/app.ts',
        diff: '@@ -1,1 +1,1 @@\n-const a = 1\n+const a = 2'
      }
    ])
    expect(JSON.stringify(events)).not.toContain('TOP_SECRET_ACTION')

    // Verify strictReviewRequired attached to cmd-strict-2
    const cmdReq = approvalReqs[1]!
    expect(cmdReq.kind).toBe('command')
    expect(cmdReq.escalationReason).toContain('严格人工审阅')

    // Respond and finish turn cleanly
    await adapter.respondApproval('s-guardian', fileReq.requestId, 'allow')
    await adapter.respondApproval('s-guardian', cmdReq.requestId, 'deny')
    peer.sendNotification('turn/completed', { turn: { id: 'turn-codex-1', status: 'completed' } })
    await turnPromise
    await adapter.disposeAll()
  })
})

describe('P8.4 Codex native thread/fork (latest & mid-history lastTurnId) and handoff fallback', () => {
  it('supports native thread/fork for both latest turn and mid-history assistant turnId, and falls back safely', async () => {
    const dataRoot = makeTempDir('pb-p84-fork-data-')
    const repoDir = makeTempDir('pb-p84-fork-repo-')
    const peers: FakeCodexDeepServerChild[] = []
    let failForkNext = false
    let forkCounter = 0

    const codexAdapter = new CodexAppServerAdapter({
      clientOptions: {
        spawnFn: () => {
          forkCounter += 1
          const peer = new FakeCodexDeepServerChild({
            autoCompleteTurn: true,
            failFork: failForkNext,
            forkedThreadId: `thr-codex-forked-${forkCounter}`
          })
          peers.push(peer)
          return peer
        },
        killProcessTree: async (_pid, fb) => { fb?.() },
        killProcessTreeSync: (_pid, fb) => { fb?.() }
      }
    })

    const core = new PatchbayCore({
      dataRoot,
      adapters: { codex: codexAdapter }
    })
    coresToClose.push(core)

    const project = core.createProject({ rootPath: repoDir, defaultEngine: 'codex' })
    const session = core.createSession({ projectId: project.id, engine: 'codex', title: 'Main Codex' })
    core.updateSession(session.id, {
      model: 'gpt-6.2',
      serviceTier: 'ultrafast',
      reasoningSummary: 'concise'
    })

    // Run two turns so we have 4 persisted messages: [u1, a1(turn-codex-1), u2, a2(turn-codex-2)]
    await core.sendPrompt({ sessionId: session.id, text: 'Turn one prompt' })
    await core.sendPrompt({ sessionId: session.id, text: 'Turn two prompt' })

    const msgs = core.getSessionMessages(session.id)
    expect(msgs).toHaveLength(4)
    const assistantTurn1 = msgs[1]!
    const userTurn2 = msgs[2]!
    const assistantTurn2 = msgs[3]!
    expect(assistantTurn1.role).toBe('assistant')
    expect(assistantTurn1.turnId).toBe('turn-codex-1')
    expect(assistantTurn2.role).toBe('assistant')
    expect(assistantTurn2.turnId).toBe('turn-codex-2')

    // 1. Mid-history native fork at assistantTurn1 -> passes exact lastTurnId + excludeTurns: true
    const midFork = await core.forkSessionFromMessage({
      sourceSessionId: session.id,
      upToMessageId: assistantTurn1.id
    })
    expect(midFork.forkMode).toBe('native')
    expect(midFork.handoff).toBeNull()
    expect(midFork.newSession.externalSessionId).toBe('thr-codex-forked-1')
    expect(midFork.copiedMessageCount).toBe(2)

    const livePeer = peers[0]!
    const midForkReq = livePeer.requests.find((r) => r.method === 'thread/fork')
    expect(midForkReq).toBeDefined()
    expect(midForkReq?.params.threadId).toBe('thr-codex-main')
    expect(midForkReq?.params.excludeTurns).toBe(true)
    expect(midForkReq?.params.lastTurnId).toBe('turn-codex-1')
    expect(midForkReq?.params.serviceTier).toBe('ultrafast')

    // Inherited session preferences in private meta.json
    const midRuntime = core.getSessionRuntime(midFork.newSession.id)
    expect(midRuntime.serviceTier).toBe('ultrafast')
    expect(midRuntime.reasoningSummary).toBe('concise')

    // 2. Latest-message native fork at assistantTurn2
    const latestFork = await core.forkSessionFromMessage({
      sourceSessionId: session.id,
      upToMessageId: assistantTurn2.id
    })
    expect(latestFork.forkMode).toBe('native')
    expect(latestFork.handoff).toBeNull()
    expect(latestFork.copiedMessageCount).toBe(4)

    // 3. Mid-history user message (no turnId) -> falls back safely to HandoffPackService
    const userMidFork = await core.forkSessionFromMessage({
      sourceSessionId: session.id,
      upToMessageId: userTurn2.id
    })
    expect(userMidFork.forkMode).toBe('handoff')
    expect(userMidFork.handoff).not.toBeNull()

    // 4. Cross-engine fork -> falls back to HandoffPackService
    const crossFork = await core.forkSessionFromMessage({
      sourceSessionId: session.id,
      upToMessageId: assistantTurn2.id,
      targetEngine: 'agy'
    })
    expect(crossFork.forkMode).toBe('handoff')
    expect(crossFork.newSession.engine).toBe('agy')

    // 5. Close live session so fork spawns a temporary app-server, simulate thread/fork RPC error -> fallback
    await codexAdapter.closeSession(session.id)
    failForkNext = true
    const failedNativeFork = await core.forkSessionFromMessage({
      sourceSessionId: session.id,
      upToMessageId: assistantTurn1.id
    })
    expect(failedNativeFork.forkMode).toBe('handoff')
    expect(failedNativeFork.handoff).not.toBeNull()
    const tempPeer = peers[peers.length - 1]!
    const tempInit = tempPeer.requests.find((r) => r.method === 'initialize')
    expect((tempInit?.params.capabilities as Record<string, unknown>)?.experimentalApi).toBe(false)
    expect(tempPeer.killed).toBe(true)
  })
})

describe('P8.4 Codex model serviceTiers, reasoningSummary persistence, TurnStartParams & UI helpers', () => {
  it('parses Codex Model.serviceTiers, defaultServiceTier and legacy additionalSpeedTiers fallback', () => {
    const parsed = parseCodexModelListResult({
      data: [
        {
          id: 'gpt-6.2',
          model: 'gpt-6.2',
          displayName: 'GPT-6.2',
          description: 'Flagship Codex model',
          supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }],
          defaultReasoningEffort: 'medium',
          serviceTiers: [
            { id: 'standard', name: 'Standard', description: 'Balanced cost and speed' },
            { id: 'fast', name: 'Fast', description: 'Low latency tier' },
            { id: 'ultrafast', name: 'Ultrafast', description: 'Maximum throughput' },
            { id: 'fast', name: 'Duplicate Fast', description: 'Should deduplicate' }
          ],
          defaultServiceTier: 'standard'
        },
        {
          id: 'gpt-legacy',
          model: 'gpt-legacy',
          displayName: 'GPT Legacy',
          additionalSpeedTiers: ['fast', 'priority']
        }
      ]
    })

    expect(parsed).toHaveLength(2)
    expect(parsed[0]!.serviceTiers).toEqual([
      { id: 'standard', name: 'Standard', description: 'Balanced cost and speed' },
      { id: 'fast', name: 'Fast', description: 'Low latency tier' },
      { id: 'ultrafast', name: 'Ultrafast', description: 'Maximum throughput' }
    ])
    expect(parsed[0]!.defaultServiceTier).toBe('standard')
    expect(parsed[1]!.serviceTiers).toEqual([
      { id: 'fast', name: 'fast' },
      { id: 'priority', name: 'priority' }
    ])
  })

  it('persists serviceTier & reasoningSummary in private meta.json and passes them cleanly to TurnStartParams without overriding by default', async () => {
    const dataRoot = makeTempDir('pb-p84-prefs-data-')
    const repoDir = makeTempDir('pb-p84-prefs-repo-')
    const peer = new FakeCodexDeepServerChild({ autoCompleteTurn: true })

    const codexAdapter = new CodexAppServerAdapter({
      clientOptions: {
        spawnFn: () => peer,
        killProcessTree: async (_pid, fb) => { fb?.() },
        killProcessTreeSync: (_pid, fb) => { fb?.() }
      }
    })

    const core = new PatchbayCore({
      dataRoot,
      adapters: { codex: codexAdapter }
    })
    coresToClose.push(core)

    const project = core.createProject({ rootPath: repoDir, defaultEngine: 'codex' })
    const session = core.createSession({ projectId: project.id, engine: 'codex' })

    // Turn 1: defaults unset -> TurnStartParams must omit both `serviceTier` and `summary`
    await core.sendPrompt({ sessionId: session.id, text: 'Default turn' })
    const turn1Req = peer.requests.filter((r) => r.method === 'turn/start')[0]!
    expect('serviceTier' in turn1Req.params).toBe(false)
    expect('summary' in turn1Req.params).toBe(false)

    // Update session preferences -> persisted in sessions/<id>/meta.json (not user repo)
    core.updateSession(session.id, {
      serviceTier: 'ultrafast',
      reasoningSummary: 'none'
    })
    const runtime = core.getSessionRuntime(session.id)
    expect(runtime.serviceTier).toBe('ultrafast')
    expect(runtime.reasoningSummary).toBe('none')

    const metaPath = createPatchbayPaths(dataRoot).sessionMetaPath(session.id)
    const metaJson = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>
    expect(metaJson.serviceTier).toBe('ultrafast')
    expect(metaJson.reasoningSummary).toBe('none')
    expect(fs.readdirSync(repoDir)).toEqual([])

    // Turn 2: picks up persisted serviceTier + reasoningSummary='none'
    await core.sendPrompt({ sessionId: session.id, text: 'Ultrafast turn with summary disabled' })
    const turn2Req = peer.requests.filter((r) => r.method === 'turn/start')[1]!
    expect(turn2Req.params.serviceTier).toBe('ultrafast')
    expect(turn2Req.params.summary).toBe('none')

    // Turn 3: reset to null -> omits overrides again
    core.updateSession(session.id, { serviceTier: null, reasoningSummary: null })
    await core.sendPrompt({ sessionId: session.id, text: 'Back to default' })
    const turn3Req = peer.requests.filter((r) => r.method === 'turn/start')[2]!
    expect('serviceTier' in turn3Req.params).toBe(false)
    expect('summary' in turn3Req.params).toBe(false)

    // Normalizer sanity checks
    expect(normalizeCodexServiceTier('  fast ')).toBe('fast')
    expect(normalizeCodexServiceTier('   ')).toBeNull()
    expect(normalizeCodexReasoningSummary('detailed')).toBe('detailed')
    expect(normalizeCodexReasoningSummary('invalid-value')).toBeNull()
  })

  it('validates RemotePolicyGuard rules, composerPickerHelpers, and chatStoreFactory runtime sync', async () => {
    const dataRoot = makeTempDir('pb-p84-guard-')
    const guard = new RemotePolicyGuard(createPatchbayPaths(dataRoot))
    const cfg: RemoteGatewayConfig = {
      enabled: true,
      host: '127.0.0.1',
      port: 39393,
      publicBaseUrl: null,
      allowRemoteDiscard: false,
      forceApprovalForRemote: true,
      allowRemoteTerminal: false,
      allowRemoteExternalIde: false,
      maxActiveConnections: 4
    }

    expect(
      guard.evaluateRpc(
        'updateSession',
        ['s-1', { serviceTier: 'fast', reasoningSummary: 'none' }],
        cfg,
        'remote-desktop'
      ).allowed
    ).toBe(true)
    expect(
      guard.evaluateRpc(
        'updateSession',
        ['s-1', { reasoningSummary: 'bad-level' }],
        cfg,
        'remote-desktop'
      ).allowed
    ).toBe(false)
    expect(
      guard.evaluateRpc(
        'sendPrompt',
        [{ sessionId: 's-1', text: 'hi', serviceTier: 'ultrafast', reasoningSummary: 'detailed' }],
        cfg,
        'remote-desktop'
      ).allowed
    ).toBe(true)
    expect(
      guard.evaluateRpc(
        'sendPrompt',
        [{ sessionId: 's-1', text: 'hi', reasoningSummary: 'bogus' }],
        cfg,
        'remote-desktop'
      ).allowed
    ).toBe(false)

    // UI helpers
    const models: ModelOption[] = [
      {
        id: 'gpt-6.2',
        label: 'GPT-6.2',
        thoughtLevels: ['medium', 'high'],
        serviceTiers: [
          { id: 'standard', name: 'Standard', description: 'Default tier' },
          { id: 'ultrafast', name: 'Ultrafast', description: 'High throughput' }
        ],
        defaultServiceTier: 'standard'
      }
    ]
    const resolved = resolveModelServiceTiers('gpt-6.2::high', models)
    expect(resolved.tiers).toHaveLength(2)
    expect(resolved.defaultServiceTier).toBe('standard')
    expect(isHighCostServiceTier('ultrafast', 'Ultrafast')).toBe(true)
    expect(isHighCostServiceTier('standard', 'Standard')).toBe(false)
    expect(formatServiceTierLabel('ultrafast', resolved.tiers)).toBe('Ultrafast')
    expect(formatReasoningSummaryLabel('none')).toBe('关闭')
    expect(CODEX_REASONING_SUMMARY_OPTIONS.some((o) => o.value === 'none')).toBe(true)

    // chatStoreFactory runtime sync
    const store = createChatStore({
      transport: {
        getSessionMessages: async () => [],
        getSessionRuntime: async (sessionId) => ({
          sessionId,
          models,
          pendingApprovals: [],
          supportsSteer: true,
          serviceTier: 'ultrafast',
          reasoningSummary: 'concise'
        }),
        getSessionUsageSummary: async (sessionId) => ({
          sessionId,
          turnCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          latestContextUsed: null,
          latestContextWindow: null,
          cacheHitRate: 0
        }),
        sendPrompt: async () => {},
        setSessionMode: async () => {
          throw new Error('unused')
        },
        respondApproval: async () => {},
        abortTurn: async () => {},
        resumeSession: async () => {
          throw new Error('unused')
        },
        triggerCompact: async () => {}
      },
      refreshWorkspace: async () => {}
    })

    await store.getState().loadSession('sess-codex-1')
    expect(store.getState().serviceTierBySession['sess-codex-1']).toBe('ultrafast')
    expect(store.getState().reasoningSummaryBySession['sess-codex-1']).toBe('concise')

    store.getState().setSessionCodexPrefs('sess-codex-1', { serviceTier: null, reasoningSummary: 'none' })
    expect(store.getState().serviceTierBySession['sess-codex-1']).toBeNull()
    expect(store.getState().reasoningSummaryBySession['sess-codex-1']).toBe('none')

    // Ensure shared approval/tool autoReview events still merge cleanly in chatStore
    const env: EventEnvelope = {
      sessionId: 'sess-codex-1',
      seq: 1,
      timestamp: Date.now(),
      event: {
        type: 'approval.request',
        requestId: 'req-1',
        kind: 'file',
        summary: '更新 src/app.ts',
        rawPayload: { kind: 'file', summary: '更新 src/app.ts' },
        escalationReason: 'Guardian 要求人工确认',
        diffPreviews: [{ path: 'src/app.ts', diff: '+const x = 1' }]
      }
    }
    store.getState().handleEnvelope(env)
    const pending = store.getState().approvalsBySession['sess-codex-1'] ?? []
    expect(pending).toHaveLength(1)
    expect(pending[0]!.escalationReason).toBe('Guardian 要求人工确认')
    expect(pending[0]!.diffPreviews?.[0]?.path).toBe('src/app.ts')
  })
})
