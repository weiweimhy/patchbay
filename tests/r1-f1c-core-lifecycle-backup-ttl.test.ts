import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import Database from 'better-sqlite3'
import WebSocket from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgyAcpAdapter } from '@core/adapters/agy/AgyAcpAdapter'
import { CodexAppServerAdapter } from '@core/adapters/codex/CodexAppServerAdapter'
import type {
  AgentAdapterCallbacks,
  AgentPromptParams,
  AgentStartSessionParams,
  IAgentAdapter
} from '@core/adapters/types'
import {
  BACKUP_ARCHIVE_EXTENSION,
  BACKUP_ARCHIVE_FORMAT_VERSION,
  canonicalJsonString,
  type PatchbayBackupArchivePayload
} from '@core/backup/DataBackupService'
import { PatchbayDatabase, PENDING_RESTORE_DB_FILENAME } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import type { TerminalManager } from '@core/terminal/TerminalManager'
import type { EngineId, EventEnvelope, UnifiedMode } from '@shared/events'
import { buildPinnedSkillBinding, PINNED_SKILL_READ_ONLY_GUARD } from '@shared/pinnedSkill'

const tempDirs: string[] = []
const activeCores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeArchivePayload(archivePath: string, payload: PatchbayBackupArchivePayload): void {
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'))
  fs.writeFileSync(archivePath, gz)
}

function makeCore(opts?: ConstructorParameters<typeof PatchbayCore>[0]): PatchbayCore {
  const core = new PatchbayCore({
    dataRoot: opts?.dataRoot ?? makeTempDir('patchbay-r1f1c-data-'),
    ...opts
  })
  activeCores.push(core)
  return core
}

function createScriptedAdapter(
  engine: EngineId,
  overrides?: Partial<IAgentAdapter>
): {
  adapter: IAgentAdapter
  prompts: AgentPromptParams[]
  modes: Array<{ sessionId: string; mode: UnifiedMode }>
  aborted: string[]
  closed: string[]
} {
  const prompts: AgentPromptParams[] = []
  const modes: Array<{ sessionId: string; mode: UnifiedMode }> = []
  const aborted: string[] = []
  const closed: string[] = []
  const adapter: IAgentAdapter = {
    engine,
    async ensureSession(params: AgentStartSessionParams) {
      return params.externalSessionId ?? `ext-${engine}-${params.sessionId}`
    },
    async sendPrompt(params: AgentPromptParams, callbacks: AgentAdapterCallbacks) {
      prompts.push(params)
      callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: `t-${prompts.length}` })
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: `t-${prompts.length}`,
        stopReason: 'end_turn'
      })
    },
    async setMode(sessionId, mode) {
      modes.push({ sessionId, mode })
    },
    async respondApproval() {},
    async respondUserInput() {},
    async abortTurn(sessionId) {
      aborted.push(sessionId)
    },
    async compactSession() {
      return { method: 'mock' }
    },
    async closeSession(sessionId) {
      closed.push(sessionId)
    },
    async disposeAll() {},
    ...overrides
  }
  return { adapter, prompts, modes, aborted, closed }
}

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  while (activeCores.length > 0) {
    await activeCores.pop()!.dispose()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('R1.F1c Core lifecycle, watchdog, backup restore & pinnedSkill regressions', () => {
  it('RV-011: strips paired_devices/remote_devices from pending-restore.db, preserves live WAL on copy failure, and avoids staging on settings error', async () => {
    const dataRoot = makeTempDir('patchbay-rv011-data-')
    const repoDir = makeTempDir('patchbay-rv011-repo-')
    const core = makeCore({ dataRoot })
    const project = core.createProject({ name: 'LiveProj', rootPath: repoDir })
    core.createSession({ projectId: project.id, engine: 'agy', title: 'LiveSession' })

    // Build a crafted archive whose SQLite DB intentionally contains paired_devices & remote_devices rows
    const craftedDbPath = path.join(makeTempDir('patchbay-rv011-craft-'), 'crafted.db')
    await core.database.backupToFile(craftedDbPath)
    const craftedDb = new Database(craftedDbPath)
    try {
      craftedDb.pragma('journal_mode = DELETE')
      craftedDb.exec(`
        INSERT INTO paired_devices (id, name, device_kind, token_prefix, token_salt, token_hash, scopes_json, created_at)
        VALUES ('evil-dev', 'InjectedPhone', 'mobile-pwa', 'pb_evil', 'salt123', 'hash_secret_evil_999', '["read","chat","approve"]', 1000);
        CREATE TABLE IF NOT EXISTS remote_devices (id TEXT PRIMARY KEY, secret TEXT NOT NULL);
        INSERT INTO remote_devices (id, secret) VALUES ('rd-evil', 'remote_secret_injected_888');
      `)
    } finally {
      craftedDb.close()
    }
    const craftedBuf = fs.readFileSync(craftedDbPath)
    const sanitizedSettings = core.getSettings()
    const archivePath = path.join(makeTempDir('patchbay-rv011-arc-'), `crafted${BACKUP_ARCHIVE_EXTENSION}`)
    writeArchivePayload(archivePath, {
      formatVersion: BACKUP_ARCHIVE_FORMAT_VERSION,
      createdAt: Date.now(),
      appVersion: '0.1.0',
      dbSha256: crypto.createHash('sha256').update(craftedBuf).digest('hex'),
      settingsSha256: crypto.createHash('sha256').update(canonicalJsonString(sanitizedSettings)).digest('hex'),
      settings: sanitizedSettings,
      dbBase64: craftedBuf.toString('base64')
    })

    // 1. Force live restoreFromFile to throw -> enters staged pending-restore.db path
    const restoreSpy = vi
      .spyOn(core.database, 'restoreFromFile')
      .mockImplementationOnce(() => {
        throw new Error('simulated live lock')
      })
    const stagedRes = await core.restoreBackupArchive({ filePath: archivePath })
    restoreSpy.mockRestore()
    expect(stagedRes.requiresRestart).toBe(true)
    expect(stagedRes.hotReloaded).toBe(false)

    const stagedPath = path.join(core.paths.backupsDir, PENDING_RESTORE_DB_FILENAME)
    expect(fs.existsSync(stagedPath)).toBe(true)
    const stagedRaw = fs.readFileSync(stagedPath).toString('latin1')
    expect(stagedRaw).not.toContain('InjectedPhone')
    expect(stagedRaw).not.toContain('hash_secret_evil_999')
    expect(stagedRaw).not.toContain('remote_secret_injected_888')

    // 2. Also verify settings.replaceAll failure after live restore succeeds does NOT stage pending-restore.db
    fs.rmSync(stagedPath, { force: true })
    const replaceSpy = vi.spyOn(core.settings, 'replaceAll').mockImplementationOnce(() => {
      throw new Error('simulated settings write error')
    })
    await expect(core.restoreBackupArchive({ filePath: archivePath })).rejects.toThrow(
      'simulated settings write error'
    )
    replaceSpy.mockRestore()
    expect(fs.existsSync(stagedPath)).toBe(false)

    // 3. Defense-in-depth on startup: manually drop un-sanitized DB into pending-restore.db & simulate copy failure first
    const walSentinelName = 'UncheckpointedWalProject'
    core.createProject({ name: walSentinelName, rootPath: makeTempDir('patchbay-rv011-wal-repo-') })
    await core.dispose()
    activeCores.pop()

    const paths = createPatchbayPaths(dataRoot)
    fs.copyFileSync(craftedDbPath, stagedPath)

    // Simulate copyFileSync failure during applyStagedPendingRestore -> live DB & WAL must remain intact!
    const copySpy = vi.spyOn(fs, 'copyFileSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
    })
    const intactDb = new PatchbayDatabase(paths)
    copySpy.mockRestore()
    try {
      const names = (intactDb.db.prepare('SELECT name FROM projects').all() as Array<{ name: string }>).map(
        (r) => r.name
      )
      expect(names).toContain(walSentinelName)
      expect(fs.existsSync(stagedPath)).toBe(true)
    } finally {
      intactDb.close()
    }

    // Now allow startup staged restore to succeed -> paired_devices & remote_devices MUST be stripped
    const appliedDb = new PatchbayDatabase(paths)
    try {
      const pairedCount = (
        appliedDb.db.prepare('SELECT COUNT(*) AS c FROM paired_devices').get() as { c: number }
      ).c
      const remoteCount = (
        appliedDb.db.prepare('SELECT COUNT(*) AS c FROM remote_devices').get() as { c: number }
      ).c
      expect(pairedCount).toBe(0)
      expect(remoteCount).toBe(0)
      expect(fs.existsSync(stagedPath)).toBe(false)
    } finally {
      appliedDb.close()
    }
  })

  it('RV-011 (R2): rolls back staged restore and keeps pending-restore.db intact when old -wal cannot be relocated or cleared', async () => {
    const dataRoot = makeTempDir('patchbay-rv011-r2-data-')
    const paths = createPatchbayPaths(dataRoot)
    const stagedPath = path.join(paths.backupsDir, PENDING_RESTORE_DB_FILENAME)

    // Create a clean backup snapshot containing ONLY RestoredBackupProj
    const backupCore = makeCore()
    backupCore.createProject({
      name: 'RestoredBackupProj',
      rootPath: makeTempDir('patchbay-rv011-r2-backup-repo-')
    })
    const backupSnapshotPath = path.join(makeTempDir('patchbay-rv011-r2-snap-'), 'snap.db')
    await backupCore.database.backupToFile(backupSnapshotPath)
    await backupCore.dispose()
    activeCores.pop()

    // Create a live DB with an uncheckpointed WAL transaction containing WalOnlyProject
    const liveDb = new PatchbayDatabase(paths)
    const snapshotDir = makeTempDir('patchbay-rv011-r2-wal-snap-')
    const savedDb = path.join(snapshotDir, 'patchbay.db')
    const savedWal = path.join(snapshotDir, 'patchbay.db-wal')
    try {
      liveDb.db.pragma('wal_autocheckpoint = 0')
      liveDb.db
        .prepare(
          `INSERT INTO projects (id, name, root_path, vcs_type, created_at)
           VALUES ('p-wal-1', 'WalOnlyProject', ?, 'none', 1000)`
        )
        .run(makeTempDir('patchbay-rv011-r2-live-repo-'))
      expect(fs.existsSync(`${paths.dbPath}-wal`)).toBe(true)
      expect(fs.statSync(`${paths.dbPath}-wal`).size).toBeGreaterThan(0)
      // Capture uncheckpointed live DB + WAL before close() checkpoints it
      fs.copyFileSync(paths.dbPath, savedDb)
      fs.copyFileSync(`${paths.dbPath}-wal`, savedWal)
    } finally {
      liveDb.close()
    }

    // Restore the uncheckpointed DB + WAL to disk and stage pending-restore.db
    fs.copyFileSync(savedDb, paths.dbPath)
    fs.copyFileSync(savedWal, `${paths.dbPath}-wal`)
    fs.copyFileSync(backupSnapshotPath, stagedPath)

    // Case A: Simulate Windows AV/handle lock refusing renameSync on live -wal
    const origRenameSync = fs.renameSync.bind(fs)
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      if (String(oldPath) === `${paths.dbPath}-wal`) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
      }
      return origRenameSync(oldPath, newPath)
    })
    const rolledBackDb1 = new PatchbayDatabase(paths)
    renameSpy.mockRestore()
    try {
      expect(rolledBackDb1.runQuickIntegrityCheck().ok).toBe(true)
      const names = (
        rolledBackDb1.db.prepare('SELECT name FROM projects').all() as Array<{ name: string }>
      ).map((r) => r.name)
      expect(names).toContain('WalOnlyProject')
      expect(names).not.toContain('RestoredBackupProj')
      expect(fs.existsSync(stagedPath)).toBe(true)
    } finally {
      rolledBackDb1.close()
    }

    // Case B: Simulate stale -wal still present after relocation (e.g. copy/lock race) -> must roll back
    fs.copyFileSync(savedDb, paths.dbPath)
    fs.copyFileSync(savedWal, `${paths.dbPath}-wal`)
    const lingeringSpy = vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      if (String(oldPath) === `${paths.dbPath}-wal`) {
        // Leave original -wal behind instead of moving it
        fs.copyFileSync(oldPath, newPath)
        return
      }
      return origRenameSync(oldPath, newPath)
    })
    const rolledBackDb2 = new PatchbayDatabase(paths)
    lingeringSpy.mockRestore()
    try {
      expect(rolledBackDb2.runQuickIntegrityCheck().ok).toBe(true)
      const names = (
        rolledBackDb2.db.prepare('SELECT name FROM projects').all() as Array<{ name: string }>
      ).map((r) => r.name)
      expect(names).toContain('WalOnlyProject')
      expect(names).not.toContain('RestoredBackupProj')
      expect(fs.existsSync(stagedPath)).toBe(true)
    } finally {
      rolledBackDb2.close()
    }

    // Case C: Once -wal lock clears, next startup applies staged restore cleanly with zero WAL corruption
    fs.copyFileSync(savedDb, paths.dbPath)
    fs.copyFileSync(savedWal, `${paths.dbPath}-wal`)
    const restoredDb = new PatchbayDatabase(paths)
    try {
      expect(restoredDb.runQuickIntegrityCheck().ok).toBe(true)
      const names = (
        restoredDb.db.prepare('SELECT name FROM projects').all() as Array<{ name: string }>
      ).map((r) => r.name)
      expect(names).toContain('RestoredBackupProj')
      expect(names).not.toContain('WalOnlyProject')
      expect(fs.existsSync(stagedPath)).toBe(false)
    } finally {
      restoredDb.close()
    }

    // Case D: If removing stagedPath fails after Step 3 swap succeeds, stagedPath is quarantined so newer writes survive next launch
    const oldDbSnapshot = path.join(makeTempDir('patchbay-rv011-r2-old-'), 'old.db')
    await (async () => {
      const staleCore = makeCore()
      staleCore.createProject({
        name: 'StaleSnapshotProject',
        rootPath: makeTempDir('patchbay-rv011-r2-stale-repo-')
      })
      await staleCore.database.backupToFile(oldDbSnapshot)
      await staleCore.dispose()
      activeCores.pop()
    })()
    fs.copyFileSync(oldDbSnapshot, stagedPath)
    const origRmSync = fs.rmSync.bind(fs)
    const rmSpy = vi.spyOn(fs, 'rmSync').mockImplementation((targetPath, opts) => {
      if (String(targetPath) === stagedPath) {
        throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
      }
      return origRmSync(targetPath, opts)
    })
    const afterSwapDb = new PatchbayDatabase(paths)
    rmSpy.mockRestore()
    try {
      expect(fs.existsSync(stagedPath)).toBe(false)
      const repoAfter = new PatchbayRepository(afterSwapDb.db)
      for (const existingProj of repoAfter.listProjects()) {
        if (existingProj.name === 'StaleSnapshotProject') {
          repoAfter.deleteProject(existingProj.id)
        }
      }
      repoAfter.createProject({
        name: 'NewLiveProjectAfterRestore',
        rootPath: makeTempDir('patchbay-rv011-r2-new-repo-'),
        vcsType: 'none'
      })
    } finally {
      afterSwapDb.close()
    }

    const relaunchedDb = new PatchbayDatabase(paths)
    try {
      const names = (
        relaunchedDb.db.prepare('SELECT name FROM projects').all() as Array<{ name: string }>
      ).map((r) => r.name)
      expect(names).toContain('NewLiveProjectAfterRestore')
      expect(names).not.toContain('StaleSnapshotProject')
    } finally {
      relaunchedDb.close()
    }
  })

  it('RV-016: abortTurn clears pending approvals & adapter RPCs, unblocks backup/restore, and never double-emits turn.completed', async () => {
    let releasePrompt!: () => void
    let approvalEmitted!: () => void
    const approvalReady = new Promise<void>((resolve) => {
      approvalEmitted = resolve
    })
    let capturedCallbacks!: AgentAdapterCallbacks
    const agyMock = createScriptedAdapter('agy', {
      async sendPrompt(params, callbacks) {
        capturedCallbacks = callbacks
        callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 't-apr' })
        callbacks.onEvent(params.sessionId, {
          type: 'approval.request',
          requestId: 'req-ghost-1',
          kind: 'command',
          summary: 'npm run build',
          rawPayload: { command: 'npm run build' }
        })
        await new Promise<void>((resolve) => {
          releasePrompt = resolve
          approvalEmitted()
        })
      }
    })
    const core = makeCore({ adapters: { agy: agyMock.adapter } })
    const project = core.createProject({ name: 'AbortProj', rootPath: makeTempDir('patchbay-rv016-repo-') })
    const session = core.createSession({ projectId: project.id, engine: 'agy', title: 'Abort审批' })

    const events: EventEnvelope[] = []
    core.subscribeSessionEvents((env) => events.push(env))

    await core.startPromptAsync({ sessionId: session.id, text: '执行构建' })
    await approvalReady
    expect(core.getActiveTaskSummary().waitingApprovalCount).toBe(1)

    await core.abortTurn(session.id)
    releasePrompt()
    await new Promise((r) => setTimeout(r, 20))

    expect(core.getActiveTaskSummary()).toEqual({
      runningCount: 0,
      waitingApprovalCount: 0,
      totalActiveCount: 0
    })
    expect(core.getSessionRuntime(session.id).pendingApprovals).toHaveLength(0)
    expect(
      events.some(
        (e) =>
          e.event.type === 'approval.resolved' &&
          e.event.requestId === 'req-ghost-1' &&
          e.event.decision === 'deny' &&
          e.event.resolvedBy === 'server'
      )
    ).toBe(true)

    // Calling abortTurn again after turn already finalized must NOT emit a duplicate turn.completed
    const completedBefore = events.filter((e) => e.event.type === 'turn.completed').length
    expect(completedBefore).toBe(1)
    await core.abortTurn(session.id)
    expect(events.filter((e) => e.event.type === 'turn.completed').length).toBe(1)

    // Also test abortTurn right after a normal turn.completed already finalized the turn -> zero duplicate turn.completed
    let holdPostComplete!: () => void
    let markPostCompleteReached!: () => void
    const postCompleteReached = new Promise<void>((resolve) => {
      markPostCompleteReached = resolve
    })
    const agyRace = createScriptedAdapter('agy', {
      async sendPrompt(params, callbacks) {
        callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 't-race' })
        callbacks.onEvent(params.sessionId, { type: 'text.delta', text: 'done' })
        callbacks.onEvent(params.sessionId, {
          type: 'turn.completed',
          turnId: 't-race',
          stopReason: 'end_turn'
        })
        await new Promise<void>((resolve) => {
          holdPostComplete = resolve
          markPostCompleteReached()
        })
      }
    })
    const core2 = makeCore({ adapters: { agy: agyRace.adapter } })
    const p2 = core2.createProject({ name: 'RaceProj', rootPath: makeTempDir('patchbay-rv016-race-') })
    const s2 = core2.createSession({ projectId: p2.id, engine: 'agy', title: 'Race' })
    const events2: EventEnvelope[] = []
    core2.subscribeSessionEvents((env) => events2.push(env))

    const pSend = core2.sendPrompt({ sessionId: s2.id, text: 'hi' })
    await postCompleteReached
    await core2.abortTurn(s2.id)
    holdPostComplete()
    await pSend
    expect(events2.filter((e) => e.event.type === 'turn.completed')).toHaveLength(1)

    // Verify adapter-level pending RPC cancellation on abortTurn for both AgyAcpAdapter and CodexAppServerAdapter
    const agyAdapter = new AgyAcpAdapter()
    const agyResponded: Array<{ rpcId: string | number; result: unknown }> = []
    const agyNotified: string[] = []
    ;(agyAdapter as unknown as { sessions: Map<string, unknown> }).sessions.set('s-agy', {
      sessionId: 's-agy',
      externalSessionId: 'ext-agy',
      client: {
        isRunning: () => true,
        respond: (rpcId: string | number, result: unknown) => agyResponded.push({ rpcId, result }),
        notify: (method: string) => agyNotified.push(method)
      },
      approvals: new Map([['r1', { rpcId: 42, allowOptionId: 'a', denyOptionId: 'd' }]])
    })
    await agyAdapter.abortTurn('s-agy')
    expect(agyResponded).toEqual([{ rpcId: 42, result: { outcome: { outcome: 'cancelled' } } }])
    expect(agyNotified).toEqual(['session/cancel'])
    expect(
      (
        (agyAdapter as unknown as { sessions: Map<string, { approvals: Map<string, unknown> }> }).sessions.get(
          's-agy'
        )!.approvals.size
      )
    ).toBe(0)

    const codexAdapter = new CodexAppServerAdapter()
    const codexResponded: Array<{ rpcId: string | number; result: unknown }> = []
    ;(codexAdapter as unknown as { sessions: Map<string, unknown> }).sessions.set('s-codex', {
      sessionId: 's-codex',
      threadId: 'th-1',
      activeTurnId: 'turn-1',
      client: {
        isRunning: () => true,
        respond: (rpcId: string | number, result: unknown) => codexResponded.push({ rpcId, result }),
        request: async () => ({})
      },
      approvals: new Map([['a1', { rpcId: 7, method: 'item/commandExecution/requestApproval' }]]),
      pendingUserInputs: new Map([
        ['q1', { rpcId: 8, questionIds: ['qid-1'], optionLabelMap: new Map() }]
      ])
    })
    await codexAdapter.abortTurn('s-codex')
    expect(codexResponded).toContainEqual({ rpcId: 7, result: { decision: 'decline' } })
    expect(codexResponded).toContainEqual({ rpcId: 8, result: { answers: { 'qid-1': { answers: [] } } } })
    const codexRt = (
      codexAdapter as unknown as {
        sessions: Map<string, { approvals: Map<string, unknown>; pendingUserInputs: Map<string, unknown> }>
      }
    ).sessions.get('s-codex')!
    expect(codexRt.approvals.size).toBe(0)
    expect(codexRt.pendingUserInputs.size).toBe(0)
    expect(capturedCallbacks).toBeDefined()
  })

  it('RV-017: delayed executePrompt finally from a crashed Turn 1 never destroys Turn 2 TurnBaselineTracker', async () => {
    const repoDir = makeTempDir('patchbay-rv017-repo-')
    const filePath = path.join(repoDir, 'app.ts')
    fs.writeFileSync(filePath, 'export const v = 1\n', 'utf8')

    let releaseTurn1!: () => void
    let markTurn1Holding!: () => void
    const turn1Holding = new Promise<void>((resolve) => {
      markTurn1Holding = resolve
    })
    let releaseTurn2!: () => void
    let turn2Started!: () => void
    const turn2Ready = new Promise<void>((resolve) => {
      turn2Started = resolve
    })
    let callCount = 0

    const adapter = createScriptedAdapter('agy', {
      async sendPrompt(params, callbacks) {
        callCount++
        if (callCount === 1) {
          callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 't1' })
          // Emit recoverable process-exited error which retires Turn 1 from activeTurns while sendPrompt unwinds later
          callbacks.onEvent(params.sessionId, {
            type: 'error',
            code: 'process-exited',
            fatal: true,
            recoverable: true,
            message: 'CLI exited unexpectedly'
          })
          await new Promise<void>((resolve) => {
            releaseTurn1 = resolve
            markTurn1Holding()
          })
          return
        }
        callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 't2' })
        await new Promise<void>((resolve) => {
          releaseTurn2 = resolve
          turn2Started()
        })
        // Turn 2 modifies app.ts AFTER Turn 1's finally has already executed!
        fs.writeFileSync(filePath, 'export const v = 2\n', 'utf8')
        callbacks.onEvent(params.sessionId, {
          type: 'tool.call',
          callId: 'c-edit',
          name: 'edit_file',
          argsPreview: 'app.ts',
          status: 'done',
          mutation: { kind: 'paths', paths: ['app.ts'] }
        })
        callbacks.onEvent(params.sessionId, {
          type: 'turn.completed',
          turnId: 't2',
          stopReason: 'end_turn'
        })
      }
    })

    const core = makeCore({ adapters: { agy: adapter.adapter } })
    const project = core.createProject({ name: 'BaselineRaceProj', rootPath: repoDir })
    const session = core.createSession({ projectId: project.id, engine: 'agy', title: '跨回合基线' })

    const p1 = core.sendPrompt({ sessionId: session.id, text: 'turn 1' })
    await turn1Holding

    // Start Turn 2 immediately while Turn 1 sendPrompt is still pending unwind
    const p2 = core.sendPrompt({ sessionId: session.id, text: 'turn 2' })
    await turn2Ready

    // Now let Turn 1 unwind and execute its `finally` block while Turn 2 is active
    releaseTurn1()
    await p1
    await new Promise((r) => setTimeout(r, 20))

    // Now finish Turn 2 and verify Turn 2's baseline was preserved intact
    releaseTurn2()
    await p2

    const diffs = await core.listSessionDiffs(session.id)
    expect(diffs.map((d) => d.relPath)).toContain('app.ts')
  })

  it('RV-018: isolates throwing session listeners, resolves Codex turn/completed in finally, and catches auto-compact rejection', async () => {
    const receivedByHealthyListener: EventEnvelope[] = []
    const agyMock = createScriptedAdapter('agy', {
      async sendPrompt(params, callbacks) {
        callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 't-18' })
        callbacks.onEvent(params.sessionId, { type: 'text.delta', text: 'hello' })
        callbacks.onEvent(params.sessionId, {
          type: 'turn.completed',
          turnId: 't-18',
          stopReason: 'end_turn',
          usage: {
            engine: 'agy',
            inputTokens: 600_000,
            outputTokens: 1_000,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            reasoningTokens: 0,
            totalTokens: 601_000,
            contextUsed: 601_000,
            contextWindow: 1_000_000
          }
        })
      }
    })
    const core = makeCore({ adapters: { agy: agyMock.adapter } })
    const project = core.createProject({ name: 'EmitProj', rootPath: makeTempDir('patchbay-rv018-repo-') })
    const session = core.createSession({ projectId: project.id, engine: 'agy', title: '事件隔离' })

    // Force autoCompact writeCheckpoint to throw so turn.completed auto-compact triggers rejection path
    vi.spyOn(core.autoCompact, 'writeCheckpoint').mockImplementation(() => {
      throw new Error('disk full during checkpoint')
    })

    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      core.subscribeSessionEvents(() => {
        throw new Error('bad window subscriber')
      })
      core.subscribeSessionEvents((env) => {
        receivedByHealthyListener.push(env)
      })

      await core.sendPrompt({ sessionId: session.id, text: 'trigger events & compact' })
      await vi.waitFor(
        () =>
          expect(
            receivedByHealthyListener.some(
              (e) => e.event.type === 'warning' && e.event.message.includes('disk full during checkpoint')
            )
          ).toBe(true),
        { timeout: 5000 }
      )

      expect(receivedByHealthyListener.some((e) => e.event.type === 'text.delta')).toBe(true)
      expect(receivedByHealthyListener.some((e) => e.event.type === 'turn.completed')).toBe(true)
      expect(unhandled).toHaveLength(0)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }

    // Verify CodexAppServerAdapter turn/completed resolves pendingTurnResolve even if onEvent throws
    const codexAdapter = new CodexAppServerAdapter()
    let resolved = false
    const fakeRuntime = {
      sessionId: 's-codex-18',
      threadId: 'th-18',
      activeTurnId: 'turn-18',
      turnUsageByTurnId: new Map(),
      toolMutations: new Map(),
      toolAutoReviews: new Map(),
      toolSnapshots: new Map(),
      escalationReasonsByItemId: new Map(),
      pendingStrictReviewReason: null,
      fileChangePatchesByItemId: new Map(),
      approvals: new Map(),
      pendingUserInputs: new Map(),
      client: {
        isRunning: () => true,
        stopHeartbeat: () => {}
      },
      callbacks: {
        onEvent: () => {
          throw new Error('listener boom')
        }
      },
      pendingTurnResolve: () => {
        resolved = true
      },
      pendingTurnReject: () => {}
    }
    expect(() =>
      (
        codexAdapter as unknown as {
          handleNotification: (rt: unknown, method: string, params: unknown) => void
        }
      ).handleNotification(fakeRuntime, 'turn/completed', {
        turn: { id: 'turn-18', status: 'completed' }
      })
    ).toThrow('listener boom')
    expect(resolved).toBe(true)
  })

  it('RV-021: dispose() awaits in-flight closingBaselines before closing SQLite and blocks late baseline writes', async () => {
    const repoDir = makeTempDir('patchbay-rv021-repo-')
    const core = makeCore()
    const project = core.createProject({ name: 'DisposeProj', rootPath: repoDir })
    const session = core.createSession({ projectId: project.id, engine: 'agy', title: '退出基线' })

    let releaseBaseline!: () => void
    let baselineFinishedBeforeClose = false
    const inFlight = new Promise<void>((resolve) => {
      releaseBaseline = () => {
        // DB must still be open when the in-flight baseline completes
        expect(() => core.repo.listDiffBaselines(session.id)).not.toThrow()
        baselineFinishedBeforeClose = true
        resolve()
      }
    })
    ;(
      core as unknown as {
        closingBaselines: Map<string, { turnToken?: string; promise: Promise<void> }>
      }
    ).closingBaselines.set(session.id, { turnToken: 'tok-1', promise: inFlight })

    const disposeTask = core.dispose()
    await new Promise((r) => setTimeout(r, 30))
    releaseBaseline()
    await disposeTask
    activeCores.pop()

    expect(baselineFinishedBeforeClose).toBe(true)
    // Late finalizeTurnBaselines after dispose must no-op cleanly without throwing SqliteError
    await expect(
      (
        core as unknown as {
          finalizeTurnBaselines: (sid: string, opts?: { interrupted?: boolean }) => Promise<void>
        }
      ).finalizeTurnBaselines(session.id, { interrupted: true })
    ).resolves.toBeUndefined()
  })

  it('RV-022: restoreBackupArchive hot-restore closes idle adapter sessions, revokes host MCP tokens, closes stale terminals, and clears event/recovery caches', async () => {
    const closedTerminals: string[] = []
    const fakeTerminals = {
      listAll: () => [
        {
          terminalId: 'term-keep',
          projectId: projA.id,
          title: 'Keep',
          cwd: repoA,
          shell: 'pwsh',
          alive: true,
          createdAt: 1
        },
        {
          terminalId: 'term-stale',
          projectId: projB.id,
          title: 'Stale',
          cwd: repoB,
          shell: 'pwsh',
          alive: true,
          createdAt: 2
        }
      ],
      listByProject: () => [],
      close: (id: string) => closedTerminals.push(id),
      subscribe: () => () => {},
      disposeAllAsync: async () => {},
      disposeAllSync: () => {}
    } as unknown as TerminalManager

    const agyMock = createScriptedAdapter('agy')
    const codexMock = createScriptedAdapter('codex')
    const core = makeCore({
      adapters: { agy: agyMock.adapter, codex: codexMock.adapter },
      terminals: fakeTerminals
    })

    const repoA = makeTempDir('patchbay-rv022-repoA-')
    const repoB = makeTempDir('patchbay-rv022-repoB-')
    const projA = core.createProject({ name: 'ProjA', rootPath: repoA })
    const sessA = core.createSession({ projectId: projA.id, engine: 'agy', title: 'SessA' })

    const archiveA = path.join(makeTempDir('patchbay-rv022-arc-'), `a${BACKUP_ARCHIVE_EXTENSION}`)
    await core.exportBackupArchive(archiveA)

    // Mutate to State B: add project B + session B + issue host MCP token + push events + coldStartInterrupted entry
    const projB = core.createProject({ name: 'ProjB', rootPath: repoB })
    const sessB = core.createSession({ projectId: projB.id, engine: 'codex', title: 'SessB' })
    const mcpEndpoint = await core.hostMcp.issueSessionEndpoint(sessB.id)
    expect(mcpEndpoint).not.toBeNull()
    core.events.push(sessB.id, { type: 'warning', message: 'stale event' })
    expect(core.replaySessionEvents(sessB.id, 0)).toHaveLength(1)
    ;(
      core as unknown as { coldStartInterruptedSessions: Map<string, unknown> }
    ).coldStartInterruptedSessions.set(sessB.id, {
      sessionId: sessB.id,
      projectId: projB.id,
      projectName: 'ProjB',
      title: 'SessB',
      engine: 'codex',
      previousStatus: 'running',
      lastActiveAt: Date.now()
    })

    const res = await core.restoreBackupArchive({ filePath: archiveA })
    expect(res.hotReloaded).toBe(true)

    // Old & restored idle adapter sessions must be closed so old CLI contexts cannot cross-talk
    expect(agyMock.closed).toContain(sessA.id)
    expect(codexMock.closed).toContain(sessB.id)
    // Stale terminal from ProjB closed, ProjA terminal preserved
    expect(closedTerminals).toEqual(['term-stale'])
    // Event ring buffer and coldStartInterruptedSessions cleared
    expect(core.replaySessionEvents(sessB.id, 0)).toHaveLength(0)
    expect(core.getWorkspace().interruptedSessions).toHaveLength(0)
    // Previously issued host MCP token must be rejected with 401
    const resp = await fetch(mcpEndpoint!.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${mcpEndpoint!.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    })
    expect(resp.status).toBe(401)
  })

  it('RV-022 (R2): restoreBackupArchive hot-restore stops LocalGatewayServer, disconnects active remote WS devices, and invalidates pending pairing codes', async () => {
    const core = makeCore()
    const repoA = makeTempDir('patchbay-rv022-r2-repoA-')
    core.createProject({ name: 'GatewayStateA', rootPath: repoA })

    const archiveA = path.join(makeTempDir('patchbay-rv022-r2-arc-'), `a${BACKUP_ARCHIVE_EXTENSION}`)
    await core.exportBackupArchive(archiveA)

    // Start gateway, pair a live remote WS device, and also issue an unredeemed pairing ticket
    const gwStatus = await core.gateway.start({ port: 0 })
    const port = gwStatus.port!
    const ticket1 = core.createPairingCode()
    const pairResp = await fetch(`http://127.0.0.1:${port}/api/pair/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: ticket1.code, deviceName: 'LiveRemotePhone', deviceKind: 'mobile-pwa' })
    })
    expect(pairResp.status).toBe(200)
    const { token } = (await pairResp.json()) as { token: string }

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve())
      ws.once('error', reject)
    })
    const authOk = new Promise<void>((resolve, reject) => {
      ws.once('message', (raw) => {
        const msg = JSON.parse(String(raw)) as { type: string }
        if (msg.type === 'auth.ok') resolve()
        else reject(new Error(`Unexpected auth response: ${msg.type}`))
      })
    })
    ws.send(JSON.stringify({ type: 'auth.hello', clientKind: 'mobile-pwa', token }))
    await authOk

    // Issue a second pending pairing code that has NOT been redeemed yet
    const pendingTicket = core.createPairingCode()
    expect(core.getGatewayStatus().running).toBe(true)
    expect(core.getGatewayStatus().activeConnections).toBe(1)

    const wsClosed = new Promise<void>((resolve) => {
      ws.once('close', () => resolve())
    })

    // Perform hot restore -> MUST immediately stop gateway, kill active WS, and invalidate pending pairing code
    const restoreRes = await core.restoreBackupArchive({ filePath: archiveA })
    expect(restoreRes.hotReloaded).toBe(true)

    await wsClosed
    expect(core.getGatewayStatus().running).toBe(false)
    expect(core.getGatewayStatus().activeConnections).toBe(0)
    expect(core.listPairedDevices()).toHaveLength(0)

    // Pre-restore unused pairing code must no longer be exchangeable
    const staleExchange = core.pairing.exchangePairingCode({
      code: pendingTicket.code,
      deviceName: 'LateAttacker',
      deviceKind: 'mobile-pwa'
    })
    expect(staleExchange.ok).toBe(false)
  })

  it('RV-023: serializes setSessionMode with executePrompt and guards switchEmptySessionEngine across await', async () => {
    const repoDir = makeTempDir('patchbay-rv023-repo-')
    let releaseSetMode!: () => void
    let setModeEntered!: () => void
    const setModeStarted = new Promise<void>((resolve) => {
      setModeEntered = resolve
    })
    let releaseCloseEngine!: () => void
    let closeEngineEntered!: () => void
    const closeEngineStarted = new Promise<void>((resolve) => {
      closeEngineEntered = resolve
    })

    const agyMock = createScriptedAdapter('agy', {
      async setMode(sessionId, mode) {
        agyMock.modes.push({ sessionId, mode })
        if (mode === 'read-only') {
          setModeEntered()
          await new Promise<void>((resolve) => {
            releaseSetMode = resolve
          })
        }
      },
      async closeSession(sessionId) {
        agyMock.closed.push(sessionId)
        closeEngineEntered()
        await new Promise<void>((resolve) => {
          releaseCloseEngine = resolve
        })
      }
    })
    const codexMock = createScriptedAdapter('codex')
    const core = makeCore({ adapters: { agy: agyMock.adapter, codex: codexMock.adapter } })
    const project = core.createProject({ name: 'ModeRaceProj', rootPath: repoDir })
    const session = core.createSession({
      projectId: project.id,
      engine: 'agy',
      mode: 'auto',
      title: '模式竞态'
    })

    // 1. Trigger setSessionMode('read-only') during turnBaselines.begin; verify executePrompt waits & adopts 'read-only'
    const turnBaselines = (
      core as unknown as {
        turnBaselines: { begin: (...args: unknown[]) => Promise<void> }
      }
    ).turnBaselines
    const origBegin = turnBaselines.begin.bind(turnBaselines)
    let modeSwitchPromise!: Promise<unknown>
    vi.spyOn(turnBaselines, 'begin').mockImplementationOnce(async (...args: unknown[]) => {
      modeSwitchPromise = core.setSessionMode(session.id, 'read-only')
      await setModeStarted
      return origBegin(...args)
    })

    const sendTask = core.sendPrompt({ sessionId: session.id, text: 'hello' })
    await setModeStarted
    // Give executePrompt time to finish begin() and block on pendingModeUpdates
    await new Promise((r) => setTimeout(r, 30))
    expect(agyMock.prompts).toHaveLength(0)

    releaseSetMode()
    await Promise.all([modeSwitchPromise, sendTask])

    expect(agyMock.prompts).toHaveLength(1)
    expect(agyMock.prompts[0]!.mode).toBe('read-only')
    expect(core.repo.getSession(session.id)?.mode).toBe('read-only')

    // 2. Guard switchEmptySessionEngine across await against concurrent sendPrompt/deleteSession/triggerCompact/resumeSession
    const emptySession = core.createSession({
      projectId: project.id,
      engine: 'agy',
      title: '空会话切引擎'
    })
    const switchTask = core.switchEmptySessionEngine(emptySession.id, 'codex')
    await closeEngineStarted

    await expect(core.sendPrompt({ sessionId: emptySession.id, text: 'race' })).rejects.toThrow(
      /正在切换引擎/
    )
    await expect(core.deleteSession(emptySession.id)).rejects.toThrow(/正在切换引擎/)
    await expect(core.triggerCompact(emptySession.id)).rejects.toThrow(/正在切换引擎/)
    await expect(core.resumeSession(emptySession.id)).rejects.toThrow(/正在切换引擎/)
    await expect(core.switchEmptySessionEngine(emptySession.id, 'codex')).rejects.toThrow(
      /正在切换引擎/
    )

    releaseCloseEngine()
    const switched = await switchTask
    expect(switched.engine).toBe('codex')
  })

  it('RV-024: resolveApproval keeps TurnWatchdog paused while pendingUserInputsBySession is still unanswered', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(5_000_000)

    let releaseTurn!: () => void
    let turnStarted!: () => void
    const turnReady = new Promise<void>((resolve) => {
      turnStarted = resolve
    })
    let capturedCallbacks!: AgentAdapterCallbacks
    const codexMock = createScriptedAdapter('codex', {
      async sendPrompt(params, callbacks) {
        capturedCallbacks = callbacks
        callbacks.onEvent(params.sessionId, { type: 'turn.started', turnId: 't-24' })
        turnStarted()
        await new Promise<void>((resolve) => {
          releaseTurn = resolve
        })
      }
    })
    const core = makeCore({
      inMemoryDb: true,
      adapters: { codex: codexMock.adapter }
    })
    core.updateSettings({ watchdog: { enabled: true, stallThresholdSeconds: 30 } })
    const project = core.createProject({ name: 'WatchdogQProj', rootPath: makeTempDir('patchbay-rv024-') })
    const session = core.createSession({ projectId: project.id, engine: 'codex', title: '审批与问答并存' })

    const events: EventEnvelope[] = []
    core.subscribeSessionEvents((env) => events.push(env))

    await core.startPromptAsync({ sessionId: session.id, text: 'start' })
    await turnReady
    // Emit BOTH an approval request and a user-input question
    capturedCallbacks.onEvent(session.id, {
      type: 'approval.request',
      requestId: 'apr-24',
      kind: 'command',
      summary: 'npm test',
      rawPayload: {}
    })
    capturedCallbacks.onEvent(session.id, {
      type: 'questions.updated',
      requestId: 'q-24',
      questions: [{ id: 'q1', question: '选择方案？', options: ['A', 'B'] }]
    })

    // Resolve approval while question is STILL unanswered -> transitions to waiting-input
    await core.respondApproval({ sessionId: session.id, requestId: 'apr-24', decision: 'allow' })
    expect(core.getWorkspace().sessions.find((s) => s.id === session.id)?.status).toBe('waiting-input')

    // Even after 120s of waiting for the user to answer the question, watchdog must NOT fire turn.stalled
    vi.advanceTimersByTime(120_000)
    expect(events.filter((e) => e.event.type === 'turn.stalled')).toHaveLength(0)

    // Once user answers the question, status returns to running and watchdog resumes
    await core.respondUserInput({
      sessionId: session.id,
      requestId: 'q-24',
      answers: { q1: ['A'] }
    })
    expect(core.getWorkspace().sessions.find((s) => s.id === session.id)?.status).toBe('running')
    vi.advanceTimersByTime(30_000)
    expect(events.filter((e) => e.event.type === 'turn.stalled')).toHaveLength(1)

    releaseTurn()
  })

  it('marks session as waiting-input on turn.completed with pending ask_question and preserves status after markRead', async () => {
    const agyMock = createScriptedAdapter('agy')
    agyMock.adapter.sendPrompt = async (params, callbacks) => {
      callbacks.onEvent(params.sessionId, {
        type: 'questions.updated',
        questions: [{ id: 'q1', question: '显示范围是？', options: ['(Recommended) 全部', '仅本人'] }]
      })
      callbacks.onEvent(params.sessionId, {
        type: 'turn.completed',
        turnId: 'turn-ask-1',
        stopReason: 'end_turn'
      })
    }
    const core = makeCore({ adapters: { agy: agyMock.adapter } })
    const project = core.createProject({ name: 'AskProj', rootPath: makeTempDir('patchbay-ask-status-') })
    const session = core.createSession({ projectId: project.id, engine: 'agy', title: 'AGY 提问会话' })

    await core.sendPrompt({ sessionId: session.id, text: '帮我确认一下' })
    expect(core.getWorkspace().sessions.find((s) => s.id === session.id)?.status).toBe('waiting-input')

    // Marking read clears unread flag without downgrading waiting-input to idle
    core.updateSession(session.id, { unread: false })
    expect(core.getWorkspace().sessions.find((s) => s.id === session.id)?.status).toBe('waiting-input')
    expect(core.getWorkspace().sessions.find((s) => s.id === session.id)?.unread).toBe(false)
  })

  it('RV-028: PatchbayCore.executePrompt uniformly & idempotently injects pinnedSkill across remote, switch-engine, and desktop paths', async () => {
    const agyMock = createScriptedAdapter('agy')
    const codexMock = createScriptedAdapter('codex')
    const core = makeCore({ adapters: { agy: agyMock.adapter, codex: codexMock.adapter } })
    const project = core.createProject({ name: 'SkillProj', rootPath: makeTempDir('patchbay-rv028-') })
    const binding = buildPinnedSkillBinding({ name: 'code-review', description: '评审' })!

    const agySess = core.createSession({
      projectId: project.id,
      engine: 'agy',
      mode: 'read-only',
      title: 'Agy常驻'
    })
    core.updateSession(agySess.id, { pinnedSkill: binding })

    // 1. Remote send without pre-formatting -> Core injects /code-review + read-only guard
    await core.sendPrompt(
      { sessionId: agySess.id, text: '审查状态机' },
      { isRemoteTriggered: true, forceApproval: true }
    )
    expect(agyMock.prompts[0]!.text).toContain('/code-review')
    expect(agyMock.prompts[0]!.text).toContain(PINNED_SKILL_READ_ONLY_GUARD)
    expect(agyMock.prompts[0]!.text).toContain('审查状态机')

    // 2. Already formatted prompt (e.g., from desktop ChatPane) -> idempotent, zero duplicate token or guard
    const preformatted = `/code-review ${PINNED_SKILL_READ_ONLY_GUARD}\n再次审查`
    await core.sendPrompt({ sessionId: agySess.id, text: preformatted })
    expect(agyMock.prompts[1]!.text.match(/\/code-review/g)).toHaveLength(1)
    expect(agyMock.prompts[1]!.text.split(PINNED_SKILL_READ_ONLY_GUARD)).toHaveLength(2)

    // 3. Codex session -> Core injects $code-review
    const codexSess = core.createSession({
      projectId: project.id,
      engine: 'codex',
      mode: 'approve-edits',
      title: 'Codex常驻'
    })
    core.updateSession(codexSess.id, { pinnedSkill: binding })
    await core.startPromptAsync({ sessionId: codexSess.id, text: '检查测试' })
    await vi.waitFor(() => expect(codexMock.prompts.length).toBeGreaterThanOrEqual(1), {
      timeout: 5000
    })
    expect(codexMock.prompts[0]!.text).toBe('$code-review 检查测试')
  })
})
