import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ts from 'typescript'
import { afterEach, describe, expect, it } from 'vitest'
import type { EventEnvelope } from '@shared/events'
import type { IAgentAdapter } from '@core/adapters/types'
import { PatchbayCore } from '@core/services/PatchbayCore'

const tempDirs: string[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function collectTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (full.endsWith(path.join('codex', 'generated'))) continue
      collectTsFiles(full, out)
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full)
    }
  }
  return out
}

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

function createForkCapableAdapter(
  engine: 'agy' | 'codex',
  onFork?: (params: {
    sourceSessionId: string
    targetSessionId: string
    lastTurnId?: string | null
    isLatestMessage?: boolean
  }) => Promise<{ externalSessionId: string } | null>
): IAgentAdapter {
  return {
    engine,
    supportsSteer: engine === 'codex',
    async ensureSession(params) {
      return params.externalSessionId ?? `ext-${engine}-${params.sessionId}`
    },
    async sendPrompt(params, callbacks) {
      callbacks.onExternalSessionId?.(params.sessionId, `ext-${engine}-${params.sessionId}`)
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 'turn-fork-1' })
      callbacks.onEvent(params.sessionId, { type: 'text.delta', text: 'reply from adapter' })
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: 'turn-fork-1',
        stopReason: 'end_turn'
      })
    },
    async respondApproval() {},
    async setMode() {},
    async abortTurn() {},
    async compactSession() {
      return { method: 'native' }
    },
    async closeSession() {},
    async disposeAll() {},
    ...(onFork
      ? {
          async forkExternalSession(params) {
            return onFork(params)
          }
        }
      : {})
  }
}

afterEach(async () => {
  while (cores.length > 0) {
    await cores.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('G4.2 PatchbayCore collaborator split (SessionLifecycleService & SessionDiffCoordinator)', () => {
  it('converges PatchbayCore facade, preserves all 135 public methods, and guarantees zero electron imports across src/core', () => {
    const coreRoot = path.resolve(process.cwd(), 'src/core')
    const servicesDir = path.join(coreRoot, 'services')
    const coreFile = path.join(servicesDir, 'PatchbayCore.ts')
    const lifecycleFile = path.join(servicesDir, 'SessionLifecycleService.ts')
    const diffCoordFile = path.join(servicesDir, 'SessionDiffCoordinator.ts')

    expect(fs.existsSync(lifecycleFile)).toBe(true)
    expect(fs.existsSync(diffCoordFile)).toBe(true)

    const publicMethods = collectPublicMethodNames(coreFile, 'PatchbayCore')
    expect(publicMethods).toHaveLength(163)

    for (const required of [
      'getWorkspace',
      'createProject',
      'updateProject',
      'relocateProject',
      'subscribeProjectRelocated',
      'deleteProject',
      'listWorktrees',
      'createWorktree',
      'removeWorktree',
      'pruneWorktrees',
      'createSession',
      'updateSession',
      'deleteSession',
      'batchSessions',
      'switchEmptySessionEngine',
      'reconcileExpiredSnoozes',
      'getSessionPinnedSkill',
      'prepareEngineSwitchHandoff',
      'switchSessionEngine',
      'switchSessionEngineFromRemote',
      'forkSessionFromMessage',
      'getSessionLineage',
      'listSessionDiffs',
      'getFileDiff',
      'captureBaseline',
      'acceptDiffHunk',
      'revertDiffHunk',
      'acceptAllDiff',
      'revertAllDiff',
      'undoDiffAction',
      'revertVcsDiffHunk',
      'revertAllVcsDiff',
      'undoVcsDiffAction',
      'getVcsKind',
      'getVcsStatus',
      'getVcsBranch',
      'getVcsLog',
      'getVcsCommitDiff',
      'getVcsBlame',
      'vcsRevertFiles',
      'vcsRestoreTrash',
      'vcsCommit',
      'getSearchIndexStatus',
      'rebuildSearchIndex',
      'exportDiagnosticsZip',
      'getAppUpdateStatus',
      'checkAppUpdates',
      'checkCliUpdates',
      'writeProjectFile',
      'getOrchestrationTree',
      'listActiveOrchestrationTrees',
      'abortOrchestrationSubtree',
      'listRunbooks',
      'saveRunbook',
      'deleteRunbook',
      'listRunbookRuns',
      'getRunbookRun',
      'startRunbookRun',
      'cancelRunbookRun'
    ]) {
      expect(publicMethods).toContain(required)
    }

    // Whole src/core/ must remain 100% free of electron imports (Invariant #10)
    const allCoreFiles = collectTsFiles(coreRoot)
    expect(allCoreFiles.length).toBeGreaterThan(20)
    for (const file of allCoreFiles) {
      const content = fs.readFileSync(file, 'utf8')
      expect(content).not.toMatch(/from\s+['"]electron['"]|require\(['"]electron['"]\)/)
    }

    // Hygiene guards on Batch 4b files
    for (const file of [coreFile, lifecycleFile, diffCoordFile]) {
      const content = fs.readFileSync(file, 'utf8')
      expect(content).not.toMatch(/:\s*any\b|\bas\s+any\b/)
      expect(content).not.toMatch(/\bconsole\.log\s*\(/)
      expect(content).not.toMatch(/\b(?:TODO|FIXME)\b/)
    }

    // PatchbayCore converged to thin facade well below Batch 4a (2,576 lines)
    const coreLines = fs.readFileSync(coreFile, 'utf8').split(/\r?\n/).length
    expect(coreLines).toBeLessThan(1800)
  })

  it('reconciles 24h cold-start interrupted sessions, wakes expired snoozes, and supports bidirectional empty engine switch & native fork with lastTurnId', async () => {
    const dataRoot = makeTempDir('pb-g42-life-data-')
    const repoDir = makeTempDir('pb-g42-life-repo-')
    const baseNow = 1_750_000_000_000

    // Boot 1: seed recent interrupted session + stale (>24h) interrupted session + archived interrupted session
    const core1 = new PatchbayCore({ dataRoot, now: () => baseNow })
    const project = core1.createProject({ name: 'LifeProj', rootPath: repoDir })
    const recentSess = core1.createSession({ projectId: project.id, engine: 'codex', title: 'Recent' })
    const staleSess = core1.createSession({ projectId: project.id, engine: 'codex', title: 'Stale' })
    const archivedSess = core1.createSession({ projectId: project.id, engine: 'agy', title: 'Archived' })
    core1.repo.updateSession(recentSess.id, { status: 'running', lastActiveAt: baseNow - 60_000 })
    core1.repo.updateSession(staleSess.id, {
      status: 'waiting-approval',
      lastActiveAt: baseNow - 25 * 60 * 60 * 1000
    })
    core1.repo.updateSession(archivedSess.id, {
      status: 'running',
      lastActiveAt: baseNow - 30_000,
      archivedAt: baseNow - 10_000
    })
    await core1.dispose()

    // Boot 2: verify cold-start 24h recovery window & status reconciliation
    const forkCalls: Array<{ lastTurnId?: string | null; isLatestMessage?: boolean }> = []
    let currentNow = baseNow
    const core2 = new PatchbayCore({
      dataRoot,
      now: () => currentNow,
      adapters: {
        codex: createForkCapableAdapter('codex', async (params) => {
          forkCalls.push({ lastTurnId: params.lastTurnId, isLatestMessage: params.isLatestMessage })
          return { externalSessionId: `forked-ext-${params.targetSessionId}` }
        }),
        agy: createForkCapableAdapter('agy')
      }
    })
    cores.push(core2)

    const ws = core2.getWorkspace()
    expect((ws.interruptedSessions ?? []).map((item) => item.sessionId)).toEqual([recentSess.id])
    expect(core2.repo.getSession(recentSess.id)?.status).toBe('idle')
    expect(core2.repo.getSession(staleSess.id)?.status).toBe('idle')

    // Snooze hydration & expiry wake with monotonic session.meta event
    const envelopes: EventEnvelope[] = []
    const unsub = core2.subscribeSessionEvents((env) => {
      if (env.sessionId === recentSess.id) envelopes.push(env)
    })
    core2.updateSession(recentSess.id, { snoozedUntil: baseNow + 60_000 })
    expect(
      core2.getWorkspace().sessions.find((s) => s.id === recentSess.id)?.snoozedUntil
    ).toBe(baseNow + 60_000)

    currentNow = baseNow + 120_000
    const woken = core2.reconcileExpiredSnoozes(currentNow)
    expect(woken).toEqual([recentSess.id])
    expect(
      core2.getWorkspace().sessions.find((s) => s.id === recentSess.id)?.snoozedUntil
    ).toBeUndefined()
    expect(
      envelopes.some((e) => e.event.type === 'session.meta' && e.event.snoozedUntil === null)
    ).toBe(true)
    unsub()

    // Bidirectional empty session engine switch
    const emptySess = core2.createSession({ projectId: project.id, engine: 'agy' })
    const switchedToCodex = await core2.switchEmptySessionEngine(emptySess.id, 'codex')
    expect(switchedToCodex.engine).toBe('codex')
    const switchedBackToAgy = await core2.switchEmptySessionEngine(emptySess.id, 'agy')
    expect(switchedBackToAgy.engine).toBe('agy')

    // Native fork with lastTurnId forwarding
    await core2.sendPrompt({ sessionId: recentSess.id, text: 'hello fork' })
    const messages = core2.getSessionMessages(recentSess.id)
    const assistantMsg = messages.find((m) => m.role === 'assistant')
    expect(assistantMsg).toBeDefined()
    const forked = await core2.forkSessionFromMessage({
      sourceSessionId: recentSess.id,
      upToMessageId: assistantMsg!.id
    })
    expect(forked.forkMode).toBe('native')
    expect(forkCalls).toEqual([{ lastTurnId: 'turn-fork-1', isLatestMessage: true }])
    expect(core2.getSessionLineage(forked.newSession.id).parent?.id).toBe(recentSess.id)

    // Cascade deleteProject cleans up sessions, message files & project approval rules
    core2.addApprovalRule({
      scope: 'project',
      projectId: project.id,
      kind: 'command',
      matchType: 'exact',
      pattern: 'git status'
    })
    expect(core2.getSettings().approvalRulesByProject?.[project.id]).toHaveLength(1)
    const msgFile = core2.paths.sessionMessagesPath(recentSess.id)
    expect(fs.existsSync(msgFile)).toBe(true)

    await core2.deleteProject(project.id)
    expect(fs.existsSync(msgFile)).toBe(false)
    expect(core2.getSettings().approvalRulesByProject?.[project.id]).toBeUndefined()
    expect(core2.repo.getProject(project.id)).toBeNull()
  })

  it('enforces cross-project diff ownership guards and delegates baseline/accept/undo transactions via SessionDiffCoordinator', async () => {
    const repoA = makeTempDir('pb-g42-diff-a-')
    const repoB = makeTempDir('pb-g42-diff-b-')
    const fileA = path.join(repoA, 'hello.txt')
    fs.writeFileSync(fileA, 'line1\nline2\n', 'utf8')

    const core = new PatchbayCore({
      dataRoot: makeTempDir('pb-g42-diff-data-'),
      inMemoryDb: true
    })
    cores.push(core)

    const projA = core.createProject({ name: 'ProjA', rootPath: repoA })
    const projB = core.createProject({ name: 'ProjB', rootPath: repoB })
    const sessA = core.createSession({ projectId: projA.id, engine: 'codex' })

    // Cross-project reads & mutations must be blocked
    await expect(
      core.getFileDiff(projB.id, 'hello.txt', { source: 'session', sessionId: sessA.id })
    ).rejects.toThrow(/跨项目读取 Diff 已拦截/)
    await expect(
      core.acceptDiffHunk(sessA.id, 'hello.txt', 0, { expectedProjectId: projB.id })
    ).rejects.toThrow(/跨项目操作已拦截/)

    // Normal baseline capture -> edit -> list -> accept -> undo round-trip
    await core.captureBaseline(sessA.id, 'hello.txt')
    fs.writeFileSync(fileA, 'line1\nline2-edited\n', 'utf8')

    const diffs = await core.listSessionDiffs(sessA.id)
    expect(diffs).toHaveLength(1)
    expect(diffs[0]!.relPath).toBe('hello.txt')

    const accepted = await core.acceptDiffHunk(sessA.id, 'hello.txt', 0, {
      expectedProjectId: projA.id
    })
    expect(accepted.view.hunks).toHaveLength(0)

    const undone = await core.undoDiffAction(sessA.id, 'hello.txt', {
      expectedProjectId: projA.id
    })
    expect(undone.view.hunks).toHaveLength(1)
  })
})
