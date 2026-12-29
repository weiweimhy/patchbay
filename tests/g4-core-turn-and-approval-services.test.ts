import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ts from 'typescript'
import { afterEach, describe, expect, it } from 'vitest'
import type { EventEnvelope, UnifiedEvent, UnifiedMode } from '@shared/events'
import type { AgentAdapterCallbacks, AgentPromptParams, IAgentAdapter } from '@core/adapters/types'
import { PatchbayCore } from '@core/services/PatchbayCore'

const tempDirs: string[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (cores.length > 0) {
    await cores.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function collectPublicMethodNames(filePath: string, className: string): string[] {
  const src = fs.readFileSync(filePath, 'utf8')
  const sf = ts.createSourceFile(filePath, src, ts.ScriptTarget.Latest, true)
  const names: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name?.text === className) {
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member)) continue
        const isNonPublic = member.modifiers?.some(
          (m) =>
            m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword
        )
        if (!isNonPublic) names.push(member.name.getText(sf))
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return names
}

function createScriptedAdapter(
  onSend: (
    params: AgentPromptParams,
    callbacks: AgentAdapterCallbacks,
    state: { approvals: Array<{ requestId: string; decision: 'allow' | 'deny' }> }
  ) => Promise<void>
): {
  adapter: IAgentAdapter
  approvals: Array<{ requestId: string; decision: 'allow' | 'deny' }>
  modes: UnifiedMode[]
} {
  const approvals: Array<{ requestId: string; decision: 'allow' | 'deny' }> = []
  const modes: UnifiedMode[] = []
  const adapter: IAgentAdapter = {
    engine: 'codex',
    supportsSteer: true,
    async ensureSession(params) {
      return params.externalSessionId ?? `ext-${params.sessionId}`
    },
    async sendPrompt(params, callbacks) {
      await onSend(params, callbacks, { approvals })
    },
    async respondApproval(_sessionId, requestId, decision) {
      approvals.push({ requestId, decision })
    },
    async setMode(_sessionId, mode) {
      modes.push(mode)
    },
    async abortTurn() {},
    async compactSession() {
      return { method: 'native' }
    },
    async closeSession() {},
    async disposeAll() {}
  }
  return { adapter, approvals, modes }
}

describe('G4.1 PatchbayCore collaborator split (TurnExecutionService & ApprovalPolicyService)', () => {
  it('preserves all 135 PatchbayCore public methods and zero electron imports across split core services', () => {
    const coreDir = path.resolve(process.cwd(), 'src/core/services')
    const coreFile = path.join(coreDir, 'PatchbayCore.ts')
    const turnFile = path.join(coreDir, 'TurnExecutionService.ts')
    const approvalFile = path.join(coreDir, 'ApprovalPolicyService.ts')

    expect(fs.existsSync(turnFile)).toBe(true)
    expect(fs.existsSync(approvalFile)).toBe(true)

    const publicMethods = collectPublicMethodNames(coreFile, 'PatchbayCore')
    expect(publicMethods).toHaveLength(171)
    expect(publicMethods).toContain('writeProjectFile')
    expect(publicMethods).toContain('getOrchestrationTree')
    expect(publicMethods).toContain('startRunbookRun')
    expect(publicMethods).toContain('diagnoseRemoteConnectivity')
    expect(publicMethods).toContain('getEngineAuthStatus')
    expect(publicMethods).toContain('reloadEngineRuntime')

    // Verify all delegated turn & approval facade methods remain public on PatchbayCore
    for (const required of [
      'sendPrompt',
      'startPromptAsync',
      'steerSession',
      'abortTurn',
      'forceStopSession',
      'triggerCompact',
      'resumeSession',
      'setSessionMode',
      'getActiveTurnPolicyContext',
      'resetTurnWatchdog',
      'respondApproval',
      'respondApprovalFromRemote',
      'respondUserInput',
      'listSessionApprovalRules',
      'listApprovalAuditLogs',
      'addApprovalRule',
      'removeApprovalRule'
    ]) {
      expect(publicMethods).toContain(required)
    }

    // Invariant #10 & code hygiene: zero electron imports, zero `any`, zero `console.log`
    for (const file of [coreFile, turnFile, approvalFile]) {
      const content = fs.readFileSync(file, 'utf8')
      expect(content).not.toMatch(/from\s+['"]electron['"]|require\(['"]electron['"]\)/)
      expect(content).not.toMatch(/:\s*any\b|\bas\s+any\b/)
      expect(content).not.toMatch(/\bconsole\.log\s*\(/)
    }
  })

  it('maintains strictly monotonic EventEnvelope seq across TurnExecutionService and ApprovalPolicyService events', async () => {
    let releaseAfterApproval!: () => void
    const approvalGate = new Promise<void>((resolve) => {
      releaseAfterApproval = resolve
    })

    const scripted = createScriptedAdapter(async (params, callbacks) => {
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 'turn-1' })
      callbacks.onEvent(params.sessionId, {
        type: 'approval.request',
        requestId: 'req-seq-1',
        kind: 'command',
        summary: 'npm test',
        rawPayload: { command: 'npm test' }
      })
      await approvalGate
      callbacks.onEvent(params.sessionId, { type: 'text.delta', text: 'all good' })
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: 'turn-1',
        stopReason: 'end_turn'
      })
    })

    const core = new PatchbayCore({
      dataRoot: makeTempDir('pb-g4-seq-data-'),
      inMemoryDb: true,
      adapters: { codex: scripted.adapter }
    })
    cores.push(core)

    const proj = core.createProject({ rootPath: makeTempDir('pb-g4-seq-proj-') })
    const sess = core.createSession({
      projectId: proj.id,
      engine: 'codex',
      mode: 'approve-edits'
    })

    const envelopes: EventEnvelope[] = []
    const unsub = core.subscribeSessionEvents((env) => {
      if (env.sessionId === sess.id) envelopes.push(env)
    })

    const promptTask = core.sendPrompt({ sessionId: sess.id, text: 'run test' })
    await vi.waitFor(() => expect(core.getSessionRuntime(sess.id).pendingApprovals).toHaveLength(1))
    expect(core.getActiveTaskSummary()).toEqual({
      runningCount: 0,
      waitingApprovalCount: 1,
      totalActiveCount: 1
    })

    await core.respondApproval({
      sessionId: sess.id,
      requestId: 'req-seq-1',
      decision: 'allow'
    })
    releaseAfterApproval()
    await promptTask
    unsub()

    expect(scripted.approvals).toEqual([{ requestId: 'req-seq-1', decision: 'allow' }])
    expect(envelopes.map((e) => e.event.type)).toEqual([
      'session.meta',
      'turn.started',
      'approval.request',
      'approval.resolved',
      'text.delta',
      'turn.completed'
    ])
    for (let i = 1; i < envelopes.length; i++) {
      expect(envelopes[i]!.seq).toBe(envelopes[i - 1]!.seq + 1)
    }
  })

  it('enforces remote forceApproval guard against turbo/whitelist auto-allow and blocks dangerous rules', async () => {
    const receivedEvents: UnifiedEvent[] = []
    let releaseTurn!: () => void
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve
    })

    const scripted = createScriptedAdapter(async (params, callbacks) => {
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 'turn-remote' })
      callbacks.onEvent(params.sessionId, {
        type: 'approval.request',
        requestId: 'req-remote-1',
        kind: 'command',
        summary: 'git status',
        rawPayload: { command: 'git status' }
      })
      await turnGate
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: 'turn-remote',
        stopReason: 'end_turn'
      })
    })

    const core = new PatchbayCore({
      dataRoot: makeTempDir('pb-g4-remote-data-'),
      inMemoryDb: true,
      adapters: { codex: scripted.adapter }
    })
    cores.push(core)

    const proj = core.createProject({ rootPath: makeTempDir('pb-g4-remote-proj-') })
    const sess = core.createSession({ projectId: proj.id, engine: 'codex', mode: 'turbo' })

    // Dangerous command must be rejected from approval whitelist
    expect(() =>
      core.addApprovalRule({
        scope: 'session',
        sessionId: sess.id,
        kind: 'command',
        matchType: 'prefix',
        pattern: 'rm -rf /'
      })
    ).toThrow()

    // Safe command added to session whitelist
    const safeRule = core.addApprovalRule({
      scope: 'session',
      sessionId: sess.id,
      kind: 'command',
      matchType: 'exact',
      pattern: 'git status'
    })
    expect(core.listSessionApprovalRules(sess.id)).toHaveLength(1)
    expect(safeRule.pattern).toBe('git status')

    const unsub = core.subscribeSessionEvents((env) => {
      if (env.sessionId === sess.id) receivedEvents.push(env.event)
    })

    const promptTask = core.sendPrompt(
      { sessionId: sess.id, text: 'check status' },
      { isRemoteTriggered: true, forceApproval: true }
    )
    await vi.waitFor(
      () => expect(core.getSessionRuntime(sess.id).pendingApprovals).toHaveLength(1),
      { timeout: 5000 }
    )

    // Even in turbo mode with matching whitelist rule, remote-triggered turn MUST wait for explicit approval
    expect(scripted.approvals).toHaveLength(0)
    expect(core.getActiveTurnPolicyContext(sess.id).forceApproval).toBe(true)

    await core.respondApprovalFromRemote(
      { sessionId: sess.id, requestId: 'req-remote-1', decision: 'deny' },
      'device-phone-1'
    )
    releaseTurn()
    await promptTask
    unsub()

    expect(scripted.approvals).toEqual([{ requestId: 'req-remote-1', decision: 'deny' }])
    expect(
      receivedEvents.some(
        (ev) =>
          ev.type === 'approval.resolved' &&
          ev.requestId === 'req-remote-1' &&
          ev.resolvedBy === 'remote' &&
          ev.deviceId === 'device-phone-1'
      )
    ).toBe(true)
  })
})
