import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SettingsStore } from '@core/config/SettingsStore'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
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
})
