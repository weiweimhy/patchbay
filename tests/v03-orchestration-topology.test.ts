import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import type { IAgentAdapter } from '@core/adapters/types'
import { DEFAULT_REMOTE_GATEWAY } from '@core/config/SettingsStore'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import type { HostMcpHandlerContext } from '@core/mcp/handlers/mcpHandlerContext'
import { handleGetSessionReview } from '@core/mcp/handlers/reviewAndStatusTools'
import { handleCreateSession, handleForkSession } from '@core/mcp/handlers/sessionTools'
import {
  ORCHESTRATION_MAX_DEPTH,
  ORCHESTRATION_MAX_NODES,
  OrchestrationTopologyService
} from '@core/orchestration/OrchestrationTopologyService'
import { PatchbayCore } from '@core/services/PatchbayCore'
import {
  buildOrderedTopologyRows,
  formatCompactTokens,
  formatContextPercent,
  formatDispatchKindLabel,
  formatOrchestrationStatusMeta,
  resolveInitialSelectedTreeRoot
} from '@renderer/utils/orchestrationViewHelpers'
import type { GatewayServerFrame, PairExchangeResponse } from '@shared/gateway'
import { SIDE_CHAT_INTERNAL_TAG } from '@shared/sessionTags'
import type { OrchestrationTreeSnapshot, OrchestrationTreeSummary } from '@shared/types'

const REPO_ROOT = path.resolve(__dirname, '..')
const tempDirs: string[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeHangingAdapter(
  engine: 'agy' | 'codex',
  onAbort?: (sessionId: string) => void
): {
  adapter: IAgentAdapter
  isRunningInAdapter: (sessionId: string) => boolean
  resolveTurn: (sessionId: string) => void
  emitApproval: (sessionId: string, requestId: string, summary: string) => void
} {
  const pendingResolvers = new Map<string, () => void>()
  const callbacksBySession = new Map<
    string,
    Parameters<IAgentAdapter['sendPrompt']>[1]
  >()
  const adapter: IAgentAdapter = {
    engine,
    supportsSteer: engine === 'codex',
    async ensureSession(params) {
      return params.externalSessionId ?? `ext-${engine}-${params.sessionId}`
    },
    async sendPrompt(params, callbacks) {
      callbacksBySession.set(params.sessionId, callbacks)
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: `turn-${params.sessionId}` })
      callbacks.onEvent(params.sessionId, {
        type: 'usage.updated',
        usage: {
          engine,
          inputTokens: 400,
          outputTokens: 100,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 500,
          contextUsed: 50_000,
          contextWindow: 200_000
        }
      })
      await new Promise<void>((resolve) => {
        pendingResolvers.set(params.sessionId, () => {
          callbacks.onEvent(params.sessionId, {
            type: 'turn.completed',
            turnId: `turn-${params.sessionId}`,
            stopReason: 'end_turn'
          })
          resolve()
        })
      })
    },
    async respondApproval() {},
    async setMode() {},
    async abortTurn(sessionId) {
      onAbort?.(sessionId)
      const done = pendingResolvers.get(sessionId)
      if (done) {
        pendingResolvers.delete(sessionId)
        done()
      }
    },
    async compactSession() {
      return { method: 'mock' }
    },
    async closeSession() {},
    async disposeAll() {
      for (const [, done] of pendingResolvers) done()
      pendingResolvers.clear()
    }
  }
  return {
    adapter,
    isRunningInAdapter: (sid) => pendingResolvers.has(sid),
    resolveTurn: (sid) => {
      const done = pendingResolvers.get(sid)
      if (done) {
        pendingResolvers.delete(sid)
        done()
      }
    },
    emitApproval: (sid, requestId, summary) => {
      callbacksBySession.get(sid)?.onEvent(sid, {
        type: 'approval.request',
        requestId,
        kind: 'command',
        summary,
        rawPayload: { command: summary }
      })
    }
  }
}

async function callHostMcpTool(
  url: string,
  token: string,
  name: string,
  args: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args }
    })
  })
  const json = (await res.json()) as {
    result?: { content?: Array<{ text?: string }>; isError?: boolean }
  }
  const text = json.result?.content?.[0]?.text ?? '{}'
  return JSON.parse(text) as Record<string, unknown>
}

function httpPostJson(
  port: number,
  urlPath: string,
  body: unknown
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body)
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(payload))
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
        )
      }
    )
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

function openWs(url: string): Promise<{
  ws: WebSocket
  roundTrip: (frame: unknown) => Promise<GatewayServerFrame>
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    ws.once('error', reject)
    ws.once('open', () => {
      ws.removeListener('error', reject)
      ws.on('error', () => {})
      resolve({
        ws,
        roundTrip: (frame) =>
          new Promise((done, fail) => {
            ws.once('message', (raw) => done(JSON.parse(raw.toString('utf8')) as GatewayServerFrame))
            ws.once('error', fail)
            ws.send(JSON.stringify(frame))
          })
      })
    })
  })
}

afterEach(async () => {
  while (cores.length > 0) {
    await cores.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.3.0 Phase 1: Multi-Session Orchestration Topology, Aggregated Review & Subtree Stop', () => {
  it('records MCP create_session / fork_session lineage in meta.json, aggregates diffs/approvals/tokens, and enriches get_session_review', async () => {
    const dataRoot = makeTempDir('pb-v03-orch-data-')
    const repoDir = makeTempDir('pb-v03-orch-repo-')
    fs.writeFileSync(path.join(repoDir, 'a.ts'), 'export const a = 1\n', 'utf8')
    fs.writeFileSync(path.join(repoDir, 'b.ts'), 'export const b = 1\n', 'utf8')

    const agyMock = makeHangingAdapter('agy')
    const codexMock = makeHangingAdapter('codex')
    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { agy: agyMock.adapter, codex: codexMock.adapter }
    })
    cores.push(core)

    const proj = core.createProject({ name: 'OrchProj', rootPath: repoDir })
    const root = core.createSession({
      projectId: proj.id,
      engine: 'agy',
      mode: 'approve-edits',
      title: 'Coordinator Root'
    })
    core.messageStore.appendMessage(root.id, {
      id: 'root-msg-1',
      sessionId: root.id,
      role: 'user',
      content: 'Split work across two sub-sessions.',
      createdAt: 1000
    })

    // Seed settled usage on root
    core.repo.insertUsageRecord({
      sessionId: root.id,
      projectId: proj.id,
      engine: 'agy',
      model: 'gemini-2.5-pro',
      turnId: 't-root',
      inputTokens: 1000,
      outputTokens: 200,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 1200,
      contextUsed: 10_000,
      contextWindow: 100_000,
      durationMs: 1200
    })

    // Dispatch childA via MCP create_session and childB via MCP fork_session
    const endpoint = await core.hostMcp.issueSessionEndpoint(root.id)
    expect(endpoint).not.toBeNull()

    const createdRes = await callHostMcpTool(endpoint!.url, endpoint!.token, 'create_session', {
      title: 'Worker A',
      engine: 'codex',
      mode: 'approve-edits'
    })
    expect(createdRes.ok).toBe(true)
    const childAId = (createdRes.session as { id: string }).id

    const forkedRes = await callHostMcpTool(endpoint!.url, endpoint!.token, 'fork_session', {
      sourceSessionId: root.id,
      title: 'Worker B Fork'
    })
    expect(forkedRes.ok).toBe(true)
    const childBId = (forkedRes.session as { id: string }).id

    // Verify meta.json preserved orchestration metadata even after unrelated updateSession
    core.updateSession(childAId, { pinned: true, snoozedUntil: Date.now() + 60_000 })
    const childAMeta = core.messageStore.readMeta(childAId)
    expect(childAMeta?.dispatchedBySessionId).toBe(root.id)
    expect(childAMeta?.dispatchKind).toBe('mcp-create')
    expect(childAMeta?.orchestrationRootId).toBe(root.id)
    expect(childAMeta?.snoozedUntil).toBeGreaterThan(0)

    // Capture diffs in both child sessions
    await core.captureBaseline(childAId, 'a.ts')
    fs.writeFileSync(path.join(repoDir, 'a.ts'), 'export const a = 2\n', 'utf8')
    await core.captureBaseline(childBId, 'b.ts')
    fs.writeFileSync(path.join(repoDir, 'b.ts'), 'export const b = 2\n', 'utf8')

    // Start active turn on childA and trigger a pending approval
    const promptPromise = core.sendPrompt({ sessionId: childAId, text: 'Run check' })
    await vi.waitFor(() => expect(codexMock.isRunningInAdapter(childAId)).toBe(true))
    codexMock.emitApproval(childAId, 'apr-child-a', 'npm run test:run')
    await vi.waitFor(() =>
      expect(core.getSessionRuntime(childAId).pendingApprovals).toHaveLength(1)
    )

    // Side-chat session must be ignored
    const sideSess = core.repo.createSession({
      projectId: proj.id,
      engine: 'agy',
      title: 'Side chat',
      parentSessionId: root.id
    })
    core.repo.updateSession(sideSess.id, { tags: [SIDE_CHAT_INTERNAL_TAG] })

    // Query tree from childB (non-root) — should resolve full tree rooted at root
    const tree = await core.getOrchestrationTree(childBId)
    expect(tree).not.toBeNull()
    expect(tree!.summary.rootSessionId).toBe(root.id)
    expect(tree!.focusSessionId).toBe(childBId)
    expect(tree!.summary.totalNodes).toBe(3)
    expect(tree!.summary.waitingApprovalCount).toBe(1)
    expect(tree!.summary.totalPendingApprovals).toBe(1)
    expect(tree!.summary.totalChangedFiles).toBe(2)
    expect(tree!.summary.totalTokens).toBe(1700) // 1200 settled + 500 in-flight
    expect(tree!.summary.hasActiveWork).toBe(true)
    expect(tree!.aggregatedDiffs.map((d) => d.relPath).sort()).toEqual(['a.ts', 'b.ts'])
    expect(tree!.aggregatedApprovals).toHaveLength(1)
    expect(tree!.aggregatedApprovals[0]!.sessionId).toBe(childAId)

    const nodeA = tree!.nodes.find((n) => n.sessionId === childAId)!
    const nodeB = tree!.nodes.find((n) => n.sessionId === childBId)!
    expect(nodeA.dispatchKind).toBe('mcp-create')
    expect(nodeA.depth).toBe(1)
    expect(nodeA.contextRatio).toBeCloseTo(0.25, 3)
    expect(nodeB.dispatchKind).toBe('mcp-fork')

    // listActiveOrchestrationTrees finds this tree and ranks active approval trees first
    const listed = await core.listActiveOrchestrationTrees()
    expect(listed.some((t) => t.rootSessionId === root.id)).toBe(true)

    // MCP get_session_review includes compact orchestration rollup without breaking 15-tool contract
    const reviewRes = await callHostMcpTool(endpoint!.url, endpoint!.token, 'get_session_review', {
      sessionId: childAId
    })
    expect(reviewRes.ok).toBe(true)
    expect(reviewRes.orchestration).toMatchObject({
      rootSessionId: root.id,
      dispatchedBySessionId: root.id,
      dispatchKind: 'mcp-create',
      totalNodes: 3,
      waitingApprovalCount: 1,
      totalPendingApprovals: 1,
      totalChangedFiles: 2
    })

    // Resolve turn cleanly
    codexMock.resolveTurn(childAId)
    await promptPromise
  })

  it('aborts strictly the target subtree without touching ancestors or siblings, and guards against cycles/depth/node caps', async () => {
    const dataRoot = makeTempDir('pb-v03-orch-abort-data-')
    const repoDir = makeTempDir('pb-v03-orch-abort-repo-')
    const abortedIds: string[] = []
    const codexMock = makeHangingAdapter('codex', (sid) => abortedIds.push(sid))

    const core = new PatchbayCore({
      dataRoot,
      inMemoryDb: true,
      adapters: { codex: codexMock.adapter }
    })
    cores.push(core)

    const proj = core.createProject({ name: 'SubtreeProj', rootPath: repoDir })
    const root = core.createSession({ projectId: proj.id, engine: 'codex', title: 'Root' })
    const branchA = core.createSession({ projectId: proj.id, engine: 'codex', title: 'Branch A' })
    const leafA1 = core.createSession({ projectId: proj.id, engine: 'codex', title: 'Leaf A1' })
    const branchB = core.createSession({ projectId: proj.id, engine: 'codex', title: 'Branch B' })

    core.orchestration.recordDispatch(branchA.id, {
      dispatchedBySessionId: root.id,
      dispatchKind: 'mcp-create'
    })
    core.orchestration.recordDispatch(leafA1.id, {
      dispatchedBySessionId: branchA.id,
      dispatchKind: 'mcp-create'
    })
    core.orchestration.recordDispatch(branchB.id, {
      dispatchedBySessionId: root.id,
      dispatchKind: 'mcp-create'
    })

    // Start active turns on root, branchA, leafA1, branchB
    const pRoot = core.sendPrompt({ sessionId: root.id, text: 'work root' })
    const pA = core.sendPrompt({ sessionId: branchA.id, text: 'work A' })
    const pLeaf = core.sendPrompt({ sessionId: leafA1.id, text: 'work leaf' })
    const pB = core.sendPrompt({ sessionId: branchB.id, text: 'work B' })

    await vi.waitFor(() => {
      expect(codexMock.isRunningInAdapter(root.id)).toBe(true)
      expect(codexMock.isRunningInAdapter(branchA.id)).toBe(true)
      expect(codexMock.isRunningInAdapter(leafA1.id)).toBe(true)
      expect(codexMock.isRunningInAdapter(branchB.id)).toBe(true)
    })

    // Abort ONLY branchA subtree -> branchA + leafA1 aborted; root + branchB remain running!
    const res = await core.abortOrchestrationSubtree(branchA.id)
    expect(res.rootSessionId).toBe(branchA.id)
    expect(res.visitedSessionIds).toEqual([branchA.id, leafA1.id])
    expect(res.abortedSessionIds).toEqual([branchA.id, leafA1.id])
    expect(res.failed).toEqual([])

    await Promise.all([pA, pLeaf])
    expect(core.getSessionRuntime(root.id).hasActiveTurn).toBe(true)
    expect(core.getSessionRuntime(branchB.id).hasActiveTurn).toBe(true)

    // Clean up remaining turns
    codexMock.resolveTurn(root.id)
    codexMock.resolveTurn(branchB.id)
    await Promise.all([pRoot, pB])

    // Adversarial cycle test: manually create A <-> B cycle in meta.json
    const cycA = core.createSession({ projectId: proj.id, engine: 'codex', title: 'Cycle A' })
    const cycB = core.createSession({ projectId: proj.id, engine: 'codex', title: 'Cycle B' })
    core.messageStore.writeMeta(cycA, { dispatchedBySessionId: cycB.id, dispatchKind: 'mcp-create' })
    core.messageStore.writeMeta(cycB, { dispatchedBySessionId: cycA.id, dispatchKind: 'mcp-create' })

    const cycTree = await core.getOrchestrationTree(cycB.id)
    expect(cycTree).not.toBeNull()
    expect(cycTree!.summary.cycleDetected).toBe(true)
    expect(cycTree!.summary.totalNodes).toBe(2)

    // Adversarial depth & node-cap test
    let prevId = root.id
    for (let d = 1; d <= ORCHESTRATION_MAX_DEPTH + 2; d++) {
      const s = core.createSession({ projectId: proj.id, engine: 'codex', title: `Deep ${d}` })
      core.orchestration.recordDispatch(s.id, {
        dispatchedBySessionId: prevId,
        dispatchKind: 'mcp-create'
      })
      prevId = s.id
    }
    const deepTree = await core.getOrchestrationTree(root.id)
    expect(deepTree!.summary.truncated).toBe(true)
    expect(Math.max(...deepTree!.nodes.map((n) => n.depth))).toBeLessThanOrEqual(
      ORCHESTRATION_MAX_DEPTH
    )
    expect(deepTree!.nodes.length).toBeLessThanOrEqual(ORCHESTRATION_MAX_NODES)

    await expect(core.abortOrchestrationSubtree('nonexistent-id')).rejects.toThrow(/Session not found/)
  })

  it('enforces RemotePolicyGuard L0/L1 boundaries and redacts sensitive diff paths over remote WebSocket gateway', async () => {
    const dataRoot = makeTempDir('pb-v03-orch-gw-data-')
    const repoDir = makeTempDir('pb-v03-orch-gw-repo-')
    fs.writeFileSync(path.join(repoDir, '.env'), 'SECRET=1\n', 'utf8')
    fs.writeFileSync(path.join(repoDir, 'safe.ts'), 'export const ok = 1\n', 'utf8')

    const core = new PatchbayCore({ dataRoot, inMemoryDb: true })
    cores.push(core)

    // Policy unit assertions
    expect(
      core.remotePolicy.evaluateRpc('getOrchestrationTree', ['sess-1'], { ...DEFAULT_REMOTE_GATEWAY }, 'mobile-pwa')
    ).toMatchObject({ allowed: true, level: 'L0' })
    expect(
      core.remotePolicy.evaluateRpc('getOrchestrationTree', ['bad\nid'], { ...DEFAULT_REMOTE_GATEWAY }, 'mobile-pwa')
    ).toMatchObject({ allowed: false, level: 'L0' })
    expect(
      core.remotePolicy.evaluateRpc(
        'listActiveOrchestrationTrees',
        [{ limit: 999 }],
        { ...DEFAULT_REMOTE_GATEWAY },
        'mobile-pwa'
      )
    ).toMatchObject({ allowed: false, level: 'L0' })
    expect(
      core.remotePolicy.evaluateRpc(
        'abortOrchestrationSubtree',
        ['sess-1'],
        { ...DEFAULT_REMOTE_GATEWAY },
        'mobile-pwa'
      )
    ).toMatchObject({ allowed: true, level: 'L1' })

    // Gateway E2E redaction test
    const proj = core.createProject({ name: 'GwOrch', rootPath: repoDir })
    const root = core.createSession({ projectId: proj.id, engine: 'agy', title: 'Root' })
    const child = core.createSession({ projectId: proj.id, engine: 'agy', title: 'Child' })
    core.orchestration.recordDispatch(child.id, {
      dispatchedBySessionId: root.id,
      dispatchKind: 'mcp-create'
    })
    await core.captureBaseline(child.id, '.env')
    await core.captureBaseline(child.id, 'safe.ts')
    fs.writeFileSync(path.join(repoDir, '.env'), 'SECRET=2\n', 'utf8')
    fs.writeFileSync(path.join(repoDir, 'safe.ts'), 'export const ok = 2\n', 'utf8')

    const gwStatus = await core.gateway.start({ port: 0 })
    const ticket = core.createPairingCode()
    const pairRes = await httpPostJson(gwStatus.port!, '/api/pair/exchange', {
      code: ticket.code,
      deviceName: 'Mobile Check',
      deviceKind: 'mobile-pwa'
    })
    const paired = JSON.parse(pairRes.body) as PairExchangeResponse

    const client = await openWs(`ws://127.0.0.1:${gwStatus.port!}/ws`)
    try {
      const auth = await client.roundTrip({
        type: 'auth.hello',
        token: paired.token,
        clientKind: 'mobile-pwa'
      })
      expect(auth.type).toBe('auth.ok')

      const res = await client.roundTrip({
        type: 'rpc.req',
        id: 'orch-1',
        method: 'getOrchestrationTree',
        args: [root.id]
      })
      expect(res.type).toBe('rpc.res')
      if (res.type === 'rpc.res') {
        expect(res.ok).toBe(true)
        if (res.ok) {
          const snap = res.data as OrchestrationTreeSnapshot
          expect(snap.aggregatedDiffs.map((d) => d.relPath)).toEqual(['safe.ts'])
          // Per-node and tree-level diff counts must match redacted diffs (zero sensitive count leak)
          expect(snap.summary.totalChangedFiles).toBe(1)
          const childNode = snap.nodes.find((n) => n.sessionId === child.id)!
          expect(childNode.changedFilesCount).toBe(1)
        }
      }

      const listRes = await client.roundTrip({
        type: 'rpc.req',
        id: 'orch-2',
        method: 'listActiveOrchestrationTrees',
        args: []
      })
      expect(listRes.type).toBe('rpc.res')
      if (listRes.type === 'rpc.res' && listRes.ok) {
        const summaries = listRes.data as OrchestrationTreeSummary[]
        const matched = summaries.find((s) => s.rootSessionId === root.id)
        expect(matched?.totalChangedFiles).toBe(1)
      }
    } finally {
      client.ws.close()
    }
  })

  it('skips expensive diff/worktree I/O for stale or archived trees via in-memory pre-filtering', async () => {
    const dataRoot = makeTempDir('pb-v03-orch-prefilter-data-')
    const repoDir = makeTempDir('pb-v03-orch-prefilter-repo-')
    const now = 1_766_900_000_000
    const core = new PatchbayCore({ dataRoot, inMemoryDb: true, now: () => now })
    cores.push(core)

    const proj = core.createProject({ name: 'PreFilterProj', rootPath: repoDir })
    const oldRoot = core.createSession({ projectId: proj.id, engine: 'codex', title: 'Old Root' })
    const oldChild = core.createSession({ projectId: proj.id, engine: 'codex', title: 'Old Child' })
    core.orchestration.recordDispatch(oldChild.id, {
      dispatchedBySessionId: oldRoot.id,
      dispatchKind: 'mcp-create'
    })
    // Age old tree well beyond 24h cutoff
    const staleTs = now - 7 * 24 * 60 * 60 * 1000
    core.repo.updateSession(oldRoot.id, { lastActiveAt: staleTs })
    core.repo.updateSession(oldChild.id, { lastActiveAt: staleTs })

    const freshRoot = core.createSession({ projectId: proj.id, engine: 'agy', title: 'Fresh Root' })
    const freshChild = core.createSession({ projectId: proj.id, engine: 'agy', title: 'Fresh Child' })
    core.orchestration.recordDispatch(freshChild.id, {
      dispatchedBySessionId: freshRoot.id,
      dispatchKind: 'mcp-create'
    })

    const inspectedDiffSessions: string[] = []
    const topo = new OrchestrationTopologyService({
      repo: core.repo,
      messageStore: core.messageStore,
      getSessionRuntime: (sid) => core.getSessionRuntime(sid),
      listActiveTurnUsageSnapshots: () => [],
      listSessionDiffs: (sid) => {
        inspectedDiffSessions.push(sid)
        return []
      },
      listWorktrees: async () => [],
      hasActiveTurn: () => false,
      abortTurn: async () => {},
      now: () => now
    })

    const listed = await topo.listActiveOrchestrationTrees({ recentWindowMs: 24 * 60 * 60 * 1000 })
    expect(listed.map((t) => t.rootSessionId)).toEqual([freshRoot.id])
    expect(inspectedDiffSessions.sort()).toEqual([freshChild.id, freshRoot.id].sort())
    expect(inspectedDiffSessions).not.toContain(oldRoot.id)
    expect(inspectedDiffSessions).not.toContain(oldChild.id)
  })

  it('verifies renderer topology view helpers and lazy modal / zero-arg store guardrails', () => {
    expect(formatDispatchKindLabel('mcp-create')).toBe('MCP 派单')
    expect(formatDispatchKindLabel('mcp-fork')).toBe('MCP 分叉')
    expect(formatDispatchKindLabel('switch-engine')).toBe('切换引擎')
    expect(formatDispatchKindLabel('runbook')).toBe('Runbook')
    expect(formatDispatchKindLabel(null)).toBe('根节点')

    expect(formatCompactTokens(0)).toBe('0')
    expect(formatCompactTokens(850)).toBe('850')
    expect(formatCompactTokens(12_500)).toBe('12.5k')
    expect(formatCompactTokens(1_250_000)).toBe('1.25M')
    expect(formatContextPercent(null)).toBe('—')
    expect(formatContextPercent(0.684)).toBe('68%')

    expect(
      formatOrchestrationStatusMeta({
        status: 'running',
        hasActiveTurn: true,
        pendingApprovalsCount: 2,
        stalledSince: null
      })
    ).toEqual({ label: '待审批 (2)', tone: 'approval' })

    const mockSnap: OrchestrationTreeSnapshot = {
      focusSessionId: 'c1',
      summary: {
        rootSessionId: 'r1',
        rootTitle: 'Root',
        rootProjectId: 'p1',
        rootProjectName: 'Proj',
        rootEngine: 'agy',
        runbookRunId: null,
        totalNodes: 3,
        runningCount: 1,
        waitingApprovalCount: 0,
        errorCount: 0,
        idleCount: 2,
        totalChangedFiles: 0,
        totalConflictFiles: 0,
        totalPendingApprovals: 0,
        totalTokens: 100,
        hasActiveWork: true,
        updatedAt: 1000,
        truncated: false,
        cycleDetected: false
      },
      nodes: [
        {
          sessionId: 'r1',
          parentSessionId: null,
          dispatchKind: null,
          depth: 0,
          childSessionIds: ['c1', 'c2'],
          projectId: 'p1',
          projectName: 'Proj',
          title: 'Root',
          engine: 'agy',
          model: null,
          mode: 'approve-edits',
          status: 'idle',
          archived: false,
          pinned: false,
          createdAt: 1,
          lastActiveAt: 10,
          dispatchedAt: null,
          runbookRunId: null,
          runbookStepId: null,
          worktreePath: null,
          worktreeBranch: null,
          worktreeMergeStatus: null,
          hasActiveTurn: false,
          stalledSince: null,
          lastActivityLabel: null,
          activeToolCount: 0,
          pendingApprovalsCount: 0,
          changedFilesCount: 0,
          conflictFilesCount: 0,
          addedLineCount: 0,
          removedLineCount: 0,
          settledTokens: 50,
          inFlightTokens: 0,
          totalTokens: 50,
          contextUsed: null,
          contextWindow: null,
          contextRatio: null
        },
        {
          sessionId: 'c1',
          parentSessionId: 'r1',
          dispatchKind: 'mcp-create',
          depth: 1,
          childSessionIds: [],
          projectId: 'p1',
          projectName: 'Proj',
          title: 'Child 1',
          engine: 'codex',
          model: null,
          mode: 'approve-edits',
          status: 'running',
          archived: false,
          pinned: false,
          createdAt: 2,
          lastActiveAt: 20,
          dispatchedAt: 2,
          runbookRunId: null,
          runbookStepId: null,
          worktreePath: null,
          worktreeBranch: null,
          worktreeMergeStatus: null,
          hasActiveTurn: true,
          stalledSince: null,
          lastActivityLabel: null,
          activeToolCount: 1,
          pendingApprovalsCount: 0,
          changedFilesCount: 0,
          conflictFilesCount: 0,
          addedLineCount: 0,
          removedLineCount: 0,
          settledTokens: 0,
          inFlightTokens: 50,
          totalTokens: 50,
          contextUsed: null,
          contextWindow: null,
          contextRatio: null
        },
        {
          sessionId: 'c2',
          parentSessionId: 'r1',
          dispatchKind: 'mcp-fork',
          depth: 1,
          childSessionIds: [],
          projectId: 'p1',
          projectName: 'Proj',
          title: 'Child 2',
          engine: 'agy',
          model: null,
          mode: 'read-only',
          status: 'idle',
          archived: false,
          pinned: false,
          createdAt: 3,
          lastActiveAt: 30,
          dispatchedAt: 3,
          runbookRunId: null,
          runbookStepId: null,
          worktreePath: null,
          worktreeBranch: null,
          worktreeMergeStatus: null,
          hasActiveTurn: false,
          stalledSince: null,
          lastActivityLabel: null,
          activeToolCount: 0,
          pendingApprovalsCount: 0,
          changedFilesCount: 0,
          conflictFilesCount: 0,
          addedLineCount: 0,
          removedLineCount: 0,
          settledTokens: 0,
          inFlightTokens: 0,
          totalTokens: 0,
          contextUsed: null,
          contextWindow: null,
          contextRatio: null
        }
      ],
      aggregatedDiffs: [],
      aggregatedApprovals: []
    }

    const rows = buildOrderedTopologyRows(mockSnap)
    expect(rows.map((r) => `${r.node.sessionId}:${r.indentDepth}:${r.hasActiveSubtree}`)).toEqual([
      'r1:0:true',
      'c1:1:true',
      'c2:1:false'
    ])
    expect(resolveInitialSelectedTreeRoot([mockSnap.summary], 'c1', mockSnap)).toBe('r1')

    const modalSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/renderer/components/orchestration/OrchestrationTopologyModal.tsx'),
      'utf8'
    )
    expect(modalSrc).not.toMatch(/:\s*any\b|\bas\s+any\b/)
    expect(modalSrc).not.toContain('dangerouslySetInnerHTML')
    expect(modalSrc).not.toMatch(/\buse[A-Z][A-Za-z0-9]*Store\(\s*\)/)
    // Regression checks: Worktree-scoped inline diff jump, no selectedRootId refreshAll loop,
    // and child-node subtree abort confirmation includes a matching 取消 button
    expect(modalSrc).toContain('setSelectedWorktree(item.projectId, item.worktreePath ?? null)')
    expect(modalSrc).toContain('worktreePath: item.worktreePath ?? null')
    expect(modalSrc).toContain('selectedRootIdRef')
    expect(modalSrc).toMatch(/确认中止子树[\s\S]{0,400}onClick=\{\(\) => setConfirmAbortId\(null\)\}[\s\S]{0,80}取消/)
    // P2-2: foregroundSeqRef & silentInFlightRef prevent silent polling from locking loading=true
    expect(modalSrc).toContain('foregroundSeqRef')
    expect(modalSrc).toContain('silentInFlightRef')
  })

  it('covers Codex review P1-1, P1-11, P2-1, P2-3, P2-5 (deep 15-node abort, WS zero-arg list, atomic tokens, pre-limit/no-diff MCP, resilient MCP dispatch)', async () => {
    const dataRoot = makeTempDir('pb-v03-codex-topo-data-')
    const repoDir = makeTempDir('pb-v03-codex-topo-repo-')
    const core = new PatchbayCore({ dataRoot, inMemoryDb: true })
    cores.push(core)

    const proj = core.createProject({ name: 'DeepTopoProj', rootPath: repoDir })

    // P1-1: Build a 15-step serial chain (depth 0..14) where depth 14 is running.
    // A 10-step Runbook (depth 0..9) fits without truncation (ORCHESTRATION_MAX_DEPTH === 12),
    // AND even at depth 14 (>12) summary.hasActiveWork stays true, focusSessionId stays visible,
    // and abortOrchestrationSubtree aborts depth 14!
    expect(ORCHESTRATION_MAX_DEPTH).toBe(12)
    const chainIds: string[] = []
    for (let i = 0; i < 15; i++) {
      const s = core.createSession({ projectId: proj.id, title: `Step ${i + 1}`, engine: 'codex' })
      chainIds.push(s.id)
      if (i > 0) {
        core.orchestration.recordDispatch(s.id, {
          dispatchedBySessionId: chainIds[i - 1]!,
          dispatchKind: 'runbook',
          orchestrationRootId: chainIds[0]!,
          runbookRunId: 'rbrun-deep',
          runbookStepId: `step-${i + 1}`,
          dispatchedAt: 1000 + i
        })
      }
    }
    const deepLeafId = chainIds[14]!
    core.repo.updateSession(deepLeafId, { status: 'running' })

    const rootTree = await core.getOrchestrationTree(chainIds[0]!)
    expect(rootTree).not.toBeNull()
    expect(rootTree!.summary.truncated).toBe(true)
    expect(rootTree!.summary.totalNodes).toBe(15)
    expect(rootTree!.summary.runningCount).toBe(1)
    expect(rootTree!.summary.hasActiveWork).toBe(true)
    const focusLeafTree = await core.getOrchestrationTree(deepLeafId)
    expect(focusLeafTree!.nodes.some((n) => n.sessionId === deepLeafId)).toBe(true)

    const abortedIds: string[] = []
    const deepSvc = new OrchestrationTopologyService({
      repo: core.repo,
      messageStore: core.messageStore,
      getSessionRuntime: (sid) => core.getSessionRuntime(sid),
      listActiveTurnUsageSnapshots: () => [],
      listSessionDiffs: async () => [],
      listWorktrees: async () => [],
      hasActiveTurn: (sid) => sid === deepLeafId,
      abortTurn: async (sid) => {
        abortedIds.push(sid)
      }
    })
    const abortRes = await deepSvc.abortOrchestrationSubtree(chainIds[0]!)
    expect(abortRes.visitedSessionIds).toHaveLength(15)
    expect(abortRes.abortedSessionIds).toEqual([deepLeafId])
    expect(abortedIds).toEqual([deepLeafId])

    // P2-1: Atomic in-flight + settled token snapshot prevents double-counting when a turn
    // settles between listActiveTurnUsageSnapshots() and async listSessionDiffs()
    let settledTokensForLeaf = 0
    let inFlightTokensForLeaf = 100
    const atomicSvc = new OrchestrationTopologyService({
      repo: {
        listProjects: () => core.repo.listProjects(),
        listSessions: () => core.repo.listSessions(),
        getSession: (id) => core.repo.getSession(id),
        getProject: (id) => core.repo.getProject(id),
        getSessionUsageSummary: (sid) => ({
          sessionId: sid,
          turnCount: sid === deepLeafId && settledTokensForLeaf > 0 ? 1 : 0,
          inputTokens: sid === deepLeafId ? settledTokensForLeaf : 0,
          outputTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: sid === deepLeafId ? settledTokensForLeaf : 0,
          cacheHitRate: 0,
          latestContextUsed: null,
          latestContextWindow: null
        })
      },
      messageStore: core.messageStore,
      getSessionRuntime: (sid) => core.getSessionRuntime(sid),
      listActiveTurnUsageSnapshots: () => [
        {
          operationId: 'op-atomic-1',
          sessionId: deepLeafId,
          sessionTitle: 'Step 15',
          projectId: proj.id,
          projectName: proj.name,
          engine: 'codex',
          model: 'gpt-5',
          startedAt: 1,
          usage: {
            engine: 'codex',
            inputTokens: inFlightTokensForLeaf,
            outputTokens: 0,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: inFlightTokensForLeaf
          },
          contextUsed: null,
          contextWindow: null
        }
      ],
      listSessionDiffs: async () => {
        // Simulate turn settling into SQLite right during async diff fetch
        settledTokensForLeaf = 100
        inFlightTokensForLeaf = 0
        return []
      },
      listWorktrees: async () => [],
      hasActiveTurn: () => false,
      abortTurn: async () => {}
    })
    const atomicTree = await atomicSvc.getOrchestrationTree(deepLeafId)
    expect(atomicTree!.summary.totalTokens).toBe(100)

    // P2-3: listActiveOrchestrationTrees({ limit: 1 }) slices BEFORE async listSessionDiffs,
    // AND getOrchestrationTree(..., { includeDiffs: false }) skips listSessionDiffs completely
    const t2Root = core.createSession({ projectId: proj.id, title: 'Tree2 Root', engine: 'agy' })
    const t2Child = core.createSession({ projectId: proj.id, title: 'Tree2 Child', engine: 'agy' })
    core.orchestration.recordDispatch(t2Child.id, {
      dispatchedBySessionId: t2Root.id,
      dispatchKind: 'mcp-create',
      dispatchedAt: 500
    })
    const diffFetchSessions: string[] = []
    const costSvc = new OrchestrationTopologyService({
      repo: core.repo,
      messageStore: core.messageStore,
      getSessionRuntime: (sid) => core.getSessionRuntime(sid),
      listActiveTurnUsageSnapshots: () => [],
      listSessionDiffs: async (sid) => {
        diffFetchSessions.push(sid)
        return []
      },
      listWorktrees: async () => [],
      hasActiveTurn: () => false,
      abortTurn: async () => {}
    })
    const top1 = await costSvc.listActiveOrchestrationTrees({ limit: 1 })
    expect(top1).toHaveLength(1)
    expect(top1[0]!.rootSessionId).toBe(chainIds[0])
    expect(diffFetchSessions.includes(t2Root.id)).toBe(false)
    expect(diffFetchSessions.includes(t2Child.id)).toBe(false)

    diffFetchSessions.length = 0
    await costSvc.getOrchestrationTree(t2Root.id, { includeDiffs: false })
    expect(diffFetchSessions).toEqual([])

    const mcpDiffCalls: Array<boolean | undefined> = []
    const mockCtx: HostMcpHandlerContext = {
      core: {
        getWorkspace: () => core.getWorkspace(),
        getSession: (id) => core.repo.getSession(id),
        getProject: (id) => core.repo.getProject(id),
        getSessionRuntime: (id) => ({
          sessionId: id,
          models: [],
          pendingApprovals: [],
          latestSeq: 0,
          hasActiveTurn: false
        }),
        hasActiveTurn: () => false,
        readSessionMessages: (id) => core.getSessionMessages(id),
        getSessionMessageStats: () => ({ messageCount: 0, lastRole: null, lastPreview: null }),
        getCachedEngineModels: () => [],
        getTurnSecurityContext: () => ({ isRemoteTriggered: false, forceApproval: false }),
        createSession: (inp) => core.createSession(inp),
        updateSession: (id, patch) => core.updateSession(id, patch),
        startPromptAsync: async () => {},
        forkSessionFromMessage: (inp) => core.forkSessionFromMessage(inp),
        getSessionLineage: (id) => core.getSessionLineage(id),
        getOrchestrationTree: async (sid, opts) => {
          mcpDiffCalls.push(opts?.includeDiffs)
          return costSvc.getOrchestrationTree(sid, opts)
        },
        recordOrchestrationDispatch: () => {
          throw new Error('disk full')
        },
        notifySessionWorkspaceMeta: () => {}
      },
      now: () => 1_766_800_000_000,
      requireCallingSession: (sid) => core.repo.getSession(sid)!,
      requireMutableCaller: (sid) => core.repo.getSession(sid)!,
      assertDispatchRateLimit: () => ({ now: 1_766_800_000_000, recentSession: [], recentHost: [] }),
      enforceDispatchRateLimit: () => {},
      enforceProjectCreateRateLimit: () => {},
      buildPromptSecurityOpts: () => undefined
    }
    await handleGetSessionReview(mockCtx, t2Root.id, { includeDiffs: false })
    expect(mcpDiffCalls).toEqual([false])

    // P2-5: MCP create_session & fork_session survive recordOrchestrationDispatch I/O failure
    let workspaceNotified = 0
    let promptDispatched = 0
    mockCtx.core.notifySessionWorkspaceMeta = () => {
      workspaceNotified += 1
    }
    mockCtx.core.startPromptAsync = async () => {
      promptDispatched += 1
    }
    const createdRes = (await handleCreateSession(mockCtx, t2Root.id, {
      title: 'Resilient Child',
      prompt: 'Hello'
    })) as { ok: boolean; promptSubmitted: boolean; warning?: string }
    expect(createdRes.ok).toBe(true)
    expect(createdRes.promptSubmitted).toBe(true)
    expect(createdRes.warning).toContain('disk full')
    expect(workspaceNotified).toBe(1)
    expect(promptDispatched).toBe(1)

    core.messageStore.appendMessage(t2Root.id, {
      id: 'm-resilient-1',
      sessionId: t2Root.id,
      role: 'user',
      content: 'seed',
      createdAt: 100
    })
    const forkedRes = (await handleForkSession(mockCtx, t2Root.id, {
      sourceSessionId: t2Root.id,
      title: 'Resilient Fork',
      prompt: 'Continue'
    })) as { ok: boolean; promptSubmitted: boolean; warning?: string }
    expect(forkedRes.ok).toBe(true)
    expect(forkedRes.promptSubmitted).toBe(true)
    expect(forkedRes.warning).toContain('disk full')
    expect(workspaceNotified).toBe(2)
    expect(promptDispatched).toBe(2)

    // P1-11: RemotePolicyGuard accepts both [] and JSON-serialized [null], AND WebSocketTransport
    // omits undefined optional args for listActiveOrchestrationTrees() & listRunbookRuns()
    const guard = new RemotePolicyGuard(core.paths)
    expect(
      guard.evaluateRpc('listActiveOrchestrationTrees', [], { ...DEFAULT_REMOTE_GATEWAY }, 'remote-desktop')
        .allowed
    ).toBe(true)
    expect(
      guard.evaluateRpc('listActiveOrchestrationTrees', [null], { ...DEFAULT_REMOTE_GATEWAY }, 'remote-desktop')
        .allowed
    ).toBe(true)

    const wsSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/renderer/transport/WebSocketTransport.ts'),
      'utf8'
    )
    expect(wsSrc).toContain('...(options !== undefined ? [options] : [])')
    expect(wsSrc).toContain('...(projectId !== undefined ? [projectId] : [])')
  })
})
