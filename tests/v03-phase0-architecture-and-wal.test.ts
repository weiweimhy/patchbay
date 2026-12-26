import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { createPatchbayPaths } from '@core/paths'
import { SessionFtsIndexService } from '@core/search/SessionFtsIndexService'
import { SessionMessageStore } from '@core/services/SessionMessageStore'
import { SessionSearchService } from '@core/services/SessionSearchService'

const REPO_ROOT = path.resolve(__dirname, '..')
const tempDirs: string[] = []
const cleanupFns: Array<() => void> = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (cleanupFns.length > 0) {
    try {
      cleanupFns.pop()!()
    } catch {
      // ignore teardown errors
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('v0.3.0 Phase 0: MCP handler modularization, PatchbayCore slimming & FTS5 WAL checkpointing', () => {
  it('modularizes PatchbayHostMcpServer into handlers/ and keeps PatchbayCore slim with zero hygiene violations', () => {
    const mcpServerPath = path.join(REPO_ROOT, 'src/core/mcp/PatchbayHostMcpServer.ts')
    const handlersDir = path.join(REPO_ROOT, 'src/core/mcp/handlers')
    const corePath = path.join(REPO_ROOT, 'src/core/services/PatchbayCore.ts')
    const coreHelpersPath = path.join(REPO_ROOT, 'src/core/services/patchbayCoreHelpers.ts')

    const expectedHandlers = [
      'mcpHandlerContext.ts',
      'sessionTools.ts',
      'workspaceGroupTools.ts',
      'reviewAndStatusTools.ts'
    ]
    for (const file of expectedHandlers) {
      expect(fs.existsSync(path.join(handlersDir, file)), `${file} must exist`).toBe(true)
    }
    expect(fs.existsSync(coreHelpersPath)).toBe(true)

    const mcpServerLines = fs.readFileSync(mcpServerPath, 'utf8').split(/\r?\n/).length
    expect(mcpServerLines).toBeLessThanOrEqual(650)

    const coreLines = fs.readFileSync(corePath, 'utf8').split(/\r?\n/).length
    expect(coreLines).toBeLessThan(1760)

    const filesToCheck = [
      mcpServerPath,
      coreHelpersPath,
      ...expectedHandlers.map((f) => path.join(handlersDir, f))
    ]
    for (const full of filesToCheck) {
      const content = fs.readFileSync(full, 'utf8')
      expect(content).not.toMatch(/from\s+['"]electron['"]|require\(['"]electron['"]\)/)
      expect(content).not.toMatch(/:\s*any\b|\bas\s+any\b/)
      expect(content).not.toMatch(/\bconsole\.log\s*\(/)
      expect(content).not.toMatch(/\b(?:TODO|FIXME)\b/)
    }
  })

  it('checkpoints FTS5 WAL passively after full reconcile and safely handles in-memory / disposed instances', async () => {
    const dataRoot = makeTempDir('pb-v03-fts-wal-')
    const repoDir = makeTempDir('pb-v03-fts-repo-')
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()

    const db = new PatchbayDatabase(paths, false)
    cleanupFns.push(() => db.close())
    const repo = new PatchbayRepository(db.db)
    const msgStore = new SessionMessageStore(paths)

    const proj = repo.createProject({ name: 'WalProj', rootPath: repoDir, vcsType: 'none' })
    const sess = repo.createSession({ projectId: proj.id, engine: 'codex', title: 'WAL Check' })
    msgStore.appendMessage(sess.id, {
      id: 'm1',
      sessionId: sess.id,
      role: 'user',
      content: 'Investigate SQLite WAL checkpoint hygiene for FTS5 search index.',
      createdAt: 1000
    })
    msgStore.appendMessage(sess.id, {
      id: 'm2',
      sessionId: sess.id,
      role: 'assistant',
      content: 'Running passive wal_checkpoint after reconcile keeps search-index.db-wal bounded.',
      createdAt: 2000
    })

    const fts = new SessionFtsIndexService(paths, repo, {
      reconcileInitialDelayMs: 60_000,
      dirtyDebounceMs: 60_000
    })
    const search = new SessionSearchService(paths, repo, { ftsIndex: fts })
    cleanupFns.push(() => search.dispose())

    expect(fts.getWalCheckpointCount()).toBe(0)
    const rebuild = await fts.rebuildIndexAsync()
    expect(rebuild.ok).toBe(true)
    expect(rebuild.indexedSessions).toBe(1)
    expect(fts.getWalCheckpointCount()).toBeGreaterThanOrEqual(1)

    const manual = fts.checkpointWal('TRUNCATE')
    expect(manual.ok).toBe(true)
    expect(manual.busy).toBe(0)

    const searchRes = await search.searchAsync({
      query: 'wal_checkpoint',
      limit: 10,
      includeArchived: true,
      includeSideChats: false
    })
    expect(searchRes.searchEngine).toBe('fts5')
    expect(searchRes.hits).toHaveLength(1)
    expect(searchRes.hits[0]!.sessionId).toBe(sess.id)

    fts.dispose()
    expect(fts.checkpointWal('PASSIVE')).toEqual({ ok: false, busy: 0, log: 0, checkpointed: 0 })

    // In-memory FTS5 skips file WAL checkpoint cleanly
    const memFts = new SessionFtsIndexService(paths, repo, { inMemory: true })
    cleanupFns.push(() => memFts.dispose())
    expect(memFts.checkpointWal('PASSIVE')).toEqual({ ok: false, busy: 0, log: 0, checkpointed: 0 })
  })
})
