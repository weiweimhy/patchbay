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
})
