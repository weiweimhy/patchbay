import Database from 'better-sqlite3'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SettingsStore } from '@core/config/SettingsStore'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    fs.rmSync(d, { recursive: true, force: true })
  }
})

describe('P0.3 Storage, SQLite 7-Table Schema & Settings', () => {
  it('initializes settings.json with dual-threshold autoCompact defaults and persists updates', () => {
    const dataRoot = makeTempDir('patchbay-data-')
    const paths = createPatchbayPaths(dataRoot)
    const store = new SettingsStore(paths)

    const initial = store.init()
    expect(initial.autoCompact.enabled).toBe(true)
    expect(initial.autoCompact.maxTokens).toBe(512000)
    expect(initial.autoCompact.contextRatio).toBe(0.7)
    expect(fs.existsSync(paths.settingsPath)).toBe(true)

    const updated = store.update({
      svnPath: 'C:\\Tools\\svn.exe',
      autoCompact: { ...initial.autoCompact, maxTokens: 400000 }
    })
    expect(updated.svnPath).toBe('C:\\Tools\\svn.exe')
    expect(updated.autoCompact.maxTokens).toBe(400000)

    const reloaded = new SettingsStore(paths).get()
    expect(reloaded.svnPath).toBe('C:\\Tools\\svn.exe')
    expect(reloaded.autoCompact.maxTokens).toBe(400000)
  })

  it('creates all 7 tables, supports single-layer group ON DELETE SET NULL, and preserves usage_records permanently', () => {
    const dataRoot = makeTempDir('patchbay-db-')
    const userProjectDir = makeTempDir('patchbay-user-proj-')
    const paths = createPatchbayPaths(dataRoot)

    const db1 = new PatchbayDatabase(paths)
    const repo1 = new PatchbayRepository(db1.db)

    const pg = repo1.createProjectGroup({ name: '工作项目', color: '#22c55e' })
    const proj = repo1.createProject({
      name: '示例仓',
      rootPath: userProjectDir,
      vcsType: 'git',
      groupId: pg.id
    })
    const sg = repo1.createSessionGroup({ projectId: proj.id, name: '重构批次' })
    const sess = repo1.createSession({
      projectId: proj.id,
      groupId: sg.id,
      title: '测试会话',
      engine: 'agy',
      mode: 'read-only'
    })

    repo1.insertUsageRecord({
      sessionId: sess.id,
      projectId: proj.id,
      engine: 'agy',
      model: 'gemini-pro',
      turnId: 't1',
      inputTokens: 1000,
      outputTokens: 200,
      cachedReadTokens: 600,
      cachedWriteTokens: 0,
      reasoningTokens: 50,
      totalTokens: 1200,
      contextUsed: 1200,
      contextWindow: 1_000_000,
      durationMs: 420
    })

    // Deleting project group & session group must NOT delete projects or sessions (ON DELETE SET NULL)
    repo1.deleteProjectGroup(pg.id)
    repo1.deleteSessionGroup(sg.id)
    expect(repo1.getProject(proj.id)?.groupId).toBeNull()
    expect(repo1.getSession(sess.id)?.groupId).toBeNull()

    // Batch actions: add-tag, pin, archive
    repo1.batchSessions({ sessionIds: [sess.id], action: 'add-tag', tag: 'urgent' })
    repo1.batchSessions({ sessionIds: [sess.id], action: 'pin' })
    expect(repo1.getSession(sess.id)?.tags).toContain('urgent')
    expect(repo1.getSession(sess.id)?.pinned).toBe(true)

    const summary = repo1.getSessionUsageSummary(sess.id)
    expect(summary.totalTokens).toBe(1200)
    expect(summary.cacheHitRate).toBeCloseTo(0.6)

    // Delete session -> usage_records must remain permanently
    repo1.deleteSession(sess.id)
    expect(repo1.getSession(sess.id)).toBeNull()
    expect(repo1.listUsageRecords(sess.id)).toHaveLength(1)

    db1.close()

    // Reopen DB to verify persistence across restart
    const db2 = new PatchbayDatabase(paths)
    const repo2 = new PatchbayRepository(db2.db)
    expect(repo2.getProject(proj.id)?.name).toBe('示例仓')
    expect(repo2.listUsageRecords(sess.id)).toHaveLength(1)
    db2.close()

    // Invariant #1: ZERO files created inside user project directory
    expect(fs.readdirSync(userProjectDir)).toEqual([])
  })

  it('prepends newly created project groups, session groups, and sessions to the top', () => {
    const dataRoot = makeTempDir('patchbay-prepend-')
    const projDirA = makeTempDir('patchbay-proj-a-')
    const projDirB = makeTempDir('patchbay-proj-b-')
    const db = new PatchbayDatabase(createPatchbayPaths(dataRoot))
    const repo = new PatchbayRepository(db.db)

    try {
      // 1. Project groups prepend
      const pg1 = repo.createProjectGroup({ name: '组1' })
      const pg2 = repo.createProjectGroup({ name: '组2' })
      const pg3 = repo.createProjectGroup({ name: '组3' })
      expect(repo.listProjectGroups().map((g) => [g.id, g.sortOrder])).toEqual([
        [pg3.id, 0],
        [pg2.id, 1],
        [pg1.id, 2]
      ])

      // Reorder then create another project group -> still prepends to top
      repo.reorderProjectGroups([pg1.id, pg2.id, pg3.id])
      const pg4 = repo.createProjectGroup({ name: '组4' })
      expect(repo.listProjectGroups().map((g) => [g.id, g.sortOrder])).toEqual([
        [pg4.id, 0],
        [pg1.id, 1],
        [pg2.id, 2],
        [pg3.id, 3]
      ])

      const projA = repo.createProject({ name: '项目A', rootPath: projDirA, vcsType: 'git' })
      const projB = repo.createProject({ name: '项目B', rootPath: projDirB, vcsType: 'git' })

      // 2. Session groups prepend per project without affecting other projects
      const sgA1 = repo.createSessionGroup({ projectId: projA.id, name: 'A-组1' })
      const sgA2 = repo.createSessionGroup({ projectId: projA.id, name: 'A-组2' })
      const sgB1 = repo.createSessionGroup({ projectId: projB.id, name: 'B-组1' })
      const sgA3 = repo.createSessionGroup({ projectId: projA.id, name: 'A-组3' })

      expect(repo.listSessionGroups(projA.id).map((g) => [g.id, g.sortOrder])).toEqual([
        [sgA3.id, 0],
        [sgA2.id, 1],
        [sgA1.id, 2]
      ])
      expect(repo.listSessionGroups(projB.id).map((g) => [g.id, g.sortOrder])).toEqual([
        [sgB1.id, 0]
      ])

      // 3. Sessions prepend (both ungrouped and inside a session group), isolated by project
      const sA1 = repo.createSession({ projectId: projA.id, title: 'A-未分组1', engine: 'agy' })
      const sA2 = repo.createSession({ projectId: projA.id, title: 'A-未分组2', engine: 'agy' })
      const sAG1 = repo.createSession({
        projectId: projA.id,
        groupId: sgA1.id,
        title: 'A-组内1',
        engine: 'codex'
      })
      const sAG2 = repo.createSession({
        projectId: projA.id,
        groupId: sgA1.id,
        title: 'A-组内2',
        engine: 'codex'
      })
      const sB1 = repo.createSession({ projectId: projB.id, title: 'B-未分组1', engine: 'agy' })

      const listedA = repo.listSessions(projA.id)
      expect(listedA.filter((s) => s.groupId === null).map((s) => s.id)).toEqual([sA2.id, sA1.id])
      expect(listedA.filter((s) => s.groupId === sgA1.id).map((s) => s.id)).toEqual([
        sAG2.id,
        sAG1.id
      ])
      expect(listedA.map((s) => [s.id, s.sortOrder])).toEqual([
        [sAG2.id, 0],
        [sAG1.id, 1],
        [sA2.id, 2],
        [sA1.id, 3]
      ])
      expect(repo.listSessions(projB.id).map((s) => [s.id, s.sortOrder])).toEqual([[sB1.id, 0]])

      // Invalid cross-project groupId throws without shifting existing session sort_order
      expect(() =>
        repo.createSession({
          projectId: projA.id,
          groupId: sgB1.id,
          title: '非法跨项目',
          engine: 'agy'
        })
      ).toThrow(/does not belong/)
      expect(repo.listSessions(projA.id).map((s) => [s.id, s.sortOrder])).toEqual([
        [sAG2.id, 0],
        [sAG1.id, 1],
        [sA2.id, 2],
        [sA1.id, 3]
      ])

      // 4. Negative legacy sort_order is normalized cleanly so new items still stay at 0 (top)
      repo.updateSession(sA1.id, { sortOrder: -5 })
      const sA3 = repo.createSession({ projectId: projA.id, title: 'A-最新', engine: 'agy' })
      expect(repo.listSessions(projA.id)[0]).toMatchObject({ id: sA3.id, sortOrder: 0 })
      expect(repo.listSessions(projA.id).every((s) => s.sortOrder >= 0)).toBe(true)
    } finally {
      db.close()
    }
  })

  it('enforces session group archive invariants, auto-restores group on session restore, and migrates legacy DBs', () => {
    const dataRoot = makeTempDir('patchbay-sg-archive-')
    const projDir = makeTempDir('patchbay-sg-proj-')
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()

    // 1. Seed a legacy SQLite DB without session_groups.archived_at and verify migration adds it
    const legacyRaw = new Database(paths.dbPath)
    legacyRaw.exec(`
      CREATE TABLE project_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        color TEXT NOT NULL DEFAULT '#64748b',
        sort_order INTEGER NOT NULL DEFAULT 0,
        collapsed INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        group_id TEXT NULL,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL UNIQUE,
        vcs_type TEXT NOT NULL DEFAULT 'none',
        sort_order INTEGER NOT NULL DEFAULT 0,
        default_engine TEXT NOT NULL DEFAULT 'agy',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE session_groups (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        collapsed INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
    `)
    legacyRaw
      .prepare(
        `INSERT INTO projects (id, name, root_path, vcs_type, sort_order, default_engine, created_at)
         VALUES ('p-legacy', 'Legacy', ?, 'git', 0, 'agy', 100)`
      )
      .run(projDir)
    legacyRaw
      .prepare(
        `INSERT INTO session_groups (id, project_id, name, sort_order, collapsed, created_at)
         VALUES ('sg-legacy', 'p-legacy', 'OldGroup', 0, 0, 100)`
      )
      .run()
    legacyRaw.close()

    const db = new PatchbayDatabase(paths)
    const repo = new PatchbayRepository(db.db)

    try {
      const migratedGroup = repo.getSessionGroup('sg-legacy')
      expect(migratedGroup).toMatchObject({ id: 'sg-legacy', archivedAt: null })

      const s1 = repo.createSession({
        projectId: 'p-legacy',
        groupId: 'sg-legacy',
        title: 'S1',
        engine: 'agy'
      })
      const s2 = repo.createSession({
        projectId: 'p-legacy',
        groupId: 'sg-legacy',
        title: 'S2',
        engine: 'codex'
      })

      // 2. Cannot archive session group while any member session is still active
      expect(() => repo.updateSessionGroup('sg-legacy', { archivedAt: 1000 })).toThrow(
        /仍有 2 个未归档会话/
      )
      expect(repo.getSessionGroup('sg-legacy')?.archivedAt).toBeNull()

      // Archiving only one session is still not enough
      repo.updateSession(s1.id, { archivedAt: 1000 })
      expect(() => repo.updateSessionGroup('sg-legacy', { archivedAt: 2000 })).toThrow(
        /仍有 1 个未归档会话/
      )

      // 3. Once all member sessions are archived, archiving the group succeeds
      repo.updateSession(s2.id, { archivedAt: 1500 })
      const archivedGroup = repo.updateSessionGroup('sg-legacy', { archivedAt: 2000 })
      expect(archivedGroup.archivedAt).toBe(2000)

      // Empty group can also be archived directly
      const emptyGroup = repo.createSessionGroup({ projectId: 'p-legacy', name: 'Empty' })
      expect(repo.updateSessionGroup(emptyGroup.id, { archivedAt: 2500 }).archivedAt).toBe(2500)

      // Cannot create a new active session directly inside an archived group
      expect(() =>
        repo.createSession({
          projectId: 'p-legacy',
          groupId: 'sg-legacy',
          title: 'Blocked',
          engine: 'agy'
        })
      ).toThrow(/已归档分组不能直接新建会话/)

      // ReorderSessions ignores moving an active session into an archived group
      const activeUngrouped = repo.createSession({
        projectId: 'p-legacy',
        title: 'UngroupedActive',
        engine: 'agy'
      })
      repo.reorderSessions([{ id: activeUngrouped.id, groupId: 'sg-legacy', sortOrder: 0 }])
      expect(repo.getSession(activeUngrouped.id)?.groupId).toBeNull()
      expect(repo.getSessionGroup('sg-legacy')?.archivedAt).toBe(2000)

      // 4. Restoring a single session inside an archived group auto-restores the group
      repo.updateSession(s1.id, { archivedAt: null })
      expect(repo.getSession(s1.id)?.archivedAt).toBeNull()
      expect(repo.getSession(s2.id)?.archivedAt).toBe(1500)
      expect(repo.getSessionGroup('sg-legacy')?.archivedAt).toBeNull()

      // 5. Batch unarchive also auto-restores the parent archived group
      repo.updateSession(s1.id, { archivedAt: 3000 })
      repo.updateSessionGroup('sg-legacy', { archivedAt: 3500 })
      expect(repo.getSessionGroup('sg-legacy')?.archivedAt).toBe(3500)
      repo.batchSessions({ action: 'unarchive', sessionIds: [s2.id] })
      expect(repo.getSession(s2.id)?.archivedAt).toBeNull()
      expect(repo.getSession(s1.id)?.archivedAt).toBe(3000)
      expect(repo.getSessionGroup('sg-legacy')?.archivedAt).toBeNull()

      // 6. Moving an active session into an archived group via updateSession auto-restores the group
      repo.updateSession(activeUngrouped.id, { groupId: emptyGroup.id })
      expect(repo.getSession(activeUngrouped.id)?.groupId).toBe(emptyGroup.id)
      expect(repo.getSessionGroup(emptyGroup.id)?.archivedAt).toBeNull()

      // 7. RemotePolicyGuard validates updateSessionGroup archivedAt patches
      const guard = new RemotePolicyGuard(paths)
      const cfg = {
        enabled: true,
        host: '127.0.0.1' as const,
        port: 18443,
        publicBaseUrl: null,
        forceApprovalForRemote: true,
        allowRemoteDiscard: false,
        allowRemoteTerminal: false,
        allowRemoteExternalIde: false,
        maxActiveConnections: 4
      }
      expect(
        guard.evaluateRpc('updateSessionGroup', ['sg-legacy', { archivedAt: 4000 }], cfg, 'mobile-pwa')
          .allowed
      ).toBe(true)
      expect(
        guard.evaluateRpc('updateSessionGroup', ['sg-legacy', { archivedAt: null }], cfg, 'mobile-pwa')
          .allowed
      ).toBe(true)
      expect(
        guard.evaluateRpc('updateSessionGroup', ['sg-legacy', { archivedAt: -1 }], cfg, 'mobile-pwa')
          .allowed
      ).toBe(false)
      expect(
        guard.evaluateRpc('updateSessionGroup', ['sg-legacy', { unknownField: 1 }], cfg, 'mobile-pwa')
          .allowed
      ).toBe(false)
    } finally {
      db.close()
    }
  })

  it('retries transient Windows EPERM on settings.json rename, fails closed on persistent lock without copyFileSync, and keeps EXDEV fallback safe', () => {
    const dataRoot = makeTempDir('patchbay-settings-eperm-')
    const paths = createPatchbayPaths(dataRoot)
    const store = new SettingsStore(paths)
    store.init()

    const origRenameSync = fs.renameSync.bind(fs)
    let transientCalls = 0
    const retrySpy = vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
      if (String(dst) === paths.settingsPath) {
        transientCalls += 1
        if (process.platform === 'win32' && transientCalls <= 2) {
          throw Object.assign(new Error('EPERM: transient lock'), { code: 'EPERM' })
        }
      }
      return origRenameSync(src, dst)
    })
    try {
      store.replaceAll({ svnPath: 'C:\\Tools\\svn-retry.exe' })
      expect(new SettingsStore(paths).get().svnPath).toBe('C:\\Tools\\svn-retry.exe')
      if (process.platform === 'win32') {
        expect(transientCalls).toBe(3)
      }
    } finally {
      retrySpy.mockRestore()
    }

    // Persistent Windows lock (EPERM/EBUSY/EACCES) MUST fail closed: throw, do NOT call copyFileSync,
    // preserve prior settings on disk and in cache, and clean up tmp files.
    for (const lockCode of ['EPERM', 'EBUSY', 'EACCES'] as const) {
      let lockAttempts = 0
      const lockSpy = vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
        if (String(dst) === paths.settingsPath) {
          lockAttempts += 1
          throw Object.assign(new Error(`${lockCode}: persistent rename lock`), {
            code: lockCode
          })
        }
        return origRenameSync(src, dst)
      })
      const copySpy = vi.spyOn(fs, 'copyFileSync')
      try {
        expect(() => store.replaceAll({ svnPath: `C:\\Tools\\svn-${lockCode}.exe` })).toThrow(
          new RegExp(lockCode)
        )
        expect(copySpy).not.toHaveBeenCalled()
        if (process.platform === 'win32') {
          expect(lockAttempts).toBe(5)
        }
        // Prior valid settings remain completely intact on disk and in store cache
        expect(store.get().svnPath).toBe('C:\\Tools\\svn-retry.exe')
        expect(new SettingsStore(paths).get().svnPath).toBe('C:\\Tools\\svn-retry.exe')
        const leftoverTmps = fs.readdirSync(dataRoot).filter((name) => name.endsWith('.tmp'))
        expect(leftoverTmps).toEqual([])
      } finally {
        copySpy.mockRestore()
        lockSpy.mockRestore()
      }
    }

    // Genuine EXDEV (cross-device link) creates .bak and succeeds cleanly without leaving tmp files
    const exdevSpy = vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
      if (String(dst) === paths.settingsPath) {
        throw Object.assign(new Error('EXDEV: cross-device link not permitted'), {
          code: 'EXDEV'
        })
      }
      return origRenameSync(src, dst)
    })
    try {
      store.replaceAll({ svnPath: 'C:\\Tools\\svn-exdev.exe' })
      expect(new SettingsStore(paths).get().svnPath).toBe('C:\\Tools\\svn-exdev.exe')
      expect(fs.existsSync(`${paths.settingsPath}.bak`)).toBe(true)
      const leftoverTmps = fs.readdirSync(dataRoot).filter((name) => name.endsWith('.tmp'))
      expect(leftoverTmps).toEqual([])
    } finally {
      exdevSpy.mockRestore()
    }

    // If settings.json ever gets corrupted, get() recovers from .bak before falling back to defaults
    fs.writeFileSync(paths.settingsPath, '{corrupt-json', 'utf8')
    expect(new SettingsStore(paths).get().svnPath).toBe('C:\\Tools\\svn-retry.exe')
  })
})
