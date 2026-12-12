import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DataBackupService } from '@core/backup/DataBackupService'
import { DEFAULT_TTL_POLICY, SettingsStore } from '@core/config/SettingsStore'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { FileTreeService } from '@core/files/FileTreeService'
import { ExternalIdeService } from '@core/ide/ExternalIdeService'
import { CliHistoryImportService } from '@core/import/CliHistoryImportService'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { SessionMessageStore } from '@core/services/SessionMessageStore'
import { TtlCleanupService } from '@core/ttl/TtlCleanupService'
import { mapWithConcurrency } from '@core/utils/asyncFs'
import {
  clearResolvedExecutableCache,
  resolveTrustedExecutableAsync
} from '@core/utils/resolveExecutable'
import { ensureWindowsToastIdentity } from '../src/main/lifecycle/WindowsAppIdentity'

const tempDirs: string[] = []
const dbsToClose: PatchbayDatabase[] = []
const coresToDispose: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (full.endsWith(path.join('codex', 'generated'))) continue
      collectSourceFiles(full, out)
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

afterEach(async () => {
  vi.restoreAllMocks()
  clearResolvedExecutableCache()
  while (coresToDispose.length > 0) {
    await coresToDispose.pop()!.dispose()
  }
  while (dbsToClose.length > 0) {
    dbsToClose.pop()!.close()
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('G5.1 Main-process hot-path async IO & execFileSync elimination guards', () => {
  it('eliminates all execFileSync across src/ and removes sync fs/zlib hot paths from target services', () => {
    const srcRoot = path.resolve(process.cwd(), 'src')
    const allSrcFiles = collectSourceFiles(srcRoot)

    const execFileSyncHits: string[] = []
    for (const filePath of allSrcFiles) {
      const content = fs.readFileSync(filePath, 'utf8')
      if (/\bexecFileSync\b/.test(content)) {
        execFileSyncHits.push(path.relative(process.cwd(), filePath))
      }
    }
    expect(execFileSyncHits).toEqual([])

    // Verify target hot-path services contain zero fs.*Sync or zlib.*Sync calls
    const fullAsyncServices = [
      'src/core/backup/DataBackupService.ts',
      'src/core/import/CliHistoryImportService.ts',
      'src/core/ttl/TtlCleanupService.ts'
    ]
    for (const rel of fullAsyncServices) {
      const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8')
      expect(content, `${rel} should not call fs.*Sync`).not.toMatch(/\bfs\.[A-Za-z]+Sync\b/)
      expect(content, `${rel} should not call zlib.*Sync`).not.toMatch(/\bzlib\.[A-Za-z]+Sync\b/)
    }

    // Verify FileTreeService and ExternalIdeService class bodies use only async FS while keeping exported sync path helpers intact
    for (const [rel, marker] of [
      ['src/core/files/FileTreeService.ts', 'export class FileTreeService'],
      ['src/core/ide/ExternalIdeService.ts', 'export class ExternalIdeService']
    ] as const) {
      const src = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8')
      const classStart = src.indexOf(marker)
      expect(classStart, `${rel} should define ${marker}`).toBeGreaterThan(-1)
      const classBody = src.slice(classStart)
      expect(classBody, `${rel} class body should not call fs.*Sync`).not.toMatch(
        /\bfs\.[A-Za-z]+Sync\b/
      )
    }

    // Verify zero electron imports across src/core
    const coreFiles = collectSourceFiles(path.join(srcRoot, 'core'))
    for (const filePath of coreFiles) {
      const content = fs.readFileSync(filePath, 'utf8')
      expect(content, `${filePath} must not import electron`).not.toMatch(
        /from\s+['"]electron['"]|require\(['"]electron['"]\)/
      )
    }
  })

  it('bounds async concurrency accurately in mapWithConcurrency while preserving input order', async () => {
    let active = 0
    let maxActive = 0
    const inputs = Array.from({ length: 24 }, (_, idx) => idx)

    const results = await mapWithConcurrency(inputs, 4, async (n) => {
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 4))
      active--
      return n * 2
    })

    expect(maxActive).toBeLessThanOrEqual(4)
    expect(maxActive).toBeGreaterThan(1)
    expect(results).toEqual(inputs.map((n) => n * 2))
  })

  it('performs async FileTreeService listing, BFS search with ignored dirs, and file reading cleanly', async () => {
    const projectRoot = makeTempDir('patchbay-g51-tree-proj-')
    const dataRoot = makeTempDir('patchbay-g51-tree-data-')
    const paths = createPatchbayPaths(dataRoot)

    fs.mkdirSync(path.join(projectRoot, 'src', 'nested', 'deep'), { recursive: true })
    fs.mkdirSync(path.join(projectRoot, 'node_modules', 'pkg'), { recursive: true })
    fs.writeFileSync(path.join(projectRoot, 'README.md'), '# Patchbay\nline 2\n', 'utf8')
    fs.writeFileSync(
      path.join(projectRoot, 'src', 'nested', 'deep', 'AsyncWorker.ts'),
      'export const ok = true\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(projectRoot, 'node_modules', 'pkg', 'AsyncWorker.ts'),
      'ignored\n',
      'utf8'
    )

    const svc = new FileTreeService(paths)
    const rootEntries = await svc.listDirectory(projectRoot)
    expect(rootEntries[0]?.isDirectory).toBe(true)
    expect(rootEntries.some((e) => e.name === 'README.md' && !e.isDirectory)).toBe(true)

    const matches = await svc.searchFiles(projectRoot, 'AsyncWorker', 10)
    expect(matches).toEqual([
      { relPath: 'src/nested/deep/AsyncWorker.ts', name: 'AsyncWorker.ts' }
    ])

    const content = await svc.readFile(projectRoot, 'src/nested/deep/AsyncWorker.ts')
    expect(content.content).toBe('export const ok = true\n')
    expect(content.isBinary).toBe(false)
  })

  it('runs DataBackupService async gzip/gunzip export, status, list, and restore round-trip', async () => {
    const dataRoot = makeTempDir('patchbay-g51-backup-')
    const projectDir = makeTempDir('patchbay-g51-backup-proj-')
    const paths = createPatchbayPaths(dataRoot)
    const database = new PatchbayDatabase(paths)
    dbsToClose.push(database)
    const repo = new PatchbayRepository(database.db)
    const settings = new SettingsStore(paths)
    settings.init()

    const proj = repo.createProject({ name: 'AsyncBackupRepo', rootPath: projectDir, vcsType: 'none' })
    repo.createSession({ projectId: proj.id, engine: 'codex', title: 'Async Snapshot Session' })

    let clock = 1_798_000_000_000
    const backup = new DataBackupService({
      paths,
      database,
      settings,
      appVersion: '0.1.0-g51',
      now: () => clock
    })

    const created = await backup.createBackupNow()
    expect(created.sizeBytes).toBeGreaterThan(0)
    expect(fs.existsSync(created.absPath)).toBe(true)

    const status = await backup.getStatus()
    expect(status.integrity.ok).toBe(true)
    expect(status.backupCount).toBe(1)
    expect(status.lastBackupFileName).toBe(created.fileName)

    const listed = await backup.listBackups()
    expect(listed.map((b) => b.fileName)).toEqual([created.fileName])

    // Mutate state and restore asynchronously from the created archive
    clock += 10_000
    repo.deleteProject(proj.id)
    expect(repo.listProjects()).toHaveLength(0)

    const restored = await backup.restoreFromArchive({ fileName: created.fileName })
    expect(restored.restored).toBe(true)
    expect(restored.hotReloaded).toBe(true)
    expect(repo.listProjects().map((p) => p.name)).toEqual(['AsyncBackupRepo'])
  })

  it('serializes concurrent TtlCleanupService runs, supports waitForIdle, and preserves pinned/usage_records', async () => {
    const dataRoot = makeTempDir('patchbay-g51-ttl-data-')
    const projDir = makeTempDir('patchbay-g51-ttl-proj-')
    const paths = createPatchbayPaths(dataRoot)
    const database = new PatchbayDatabase(paths)
    dbsToClose.push(database)
    const repo = new PatchbayRepository(database.db)
    const ttl = new TtlCleanupService(paths, repo)

    const proj = repo.createProject({ name: 'AsyncTtlProj', rootPath: projDir, vcsType: 'none' })
    const oldSession = repo.createSession({ projectId: proj.id, engine: 'agy', title: 'Old' })
    const pinnedSession = repo.createSession({ projectId: proj.id, engine: 'agy', title: 'Pinned' })

    const now = Date.now()
    const oldTs = now - 15 * 24 * 60 * 60 * 1000
    repo.updateSession(oldSession.id, { lastActiveAt: oldTs })
    repo.updateSession(pinnedSession.id, { pinned: true, lastActiveAt: oldTs })
    repo.insertUsageRecord({
      sessionId: oldSession.id,
      projectId: proj.id,
      engine: 'agy',
      model: 'gemini-4-neon',
      turnId: 'turn-g51-keep',
      inputTokens: 100,
      outputTokens: 50,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 150,
      contextUsed: 150,
      contextWindow: 100_000,
      durationMs: 100
    })

    paths.ensureSessionDirs(oldSession.id)
    paths.ensureSessionDirs(pinnedSession.id)
    const oldTmp = path.join(paths.sessionTmpDir(oldSession.id), 'stale.tmp')
    const pinnedTmp = path.join(paths.sessionTmpDir(pinnedSession.id), 'keep.tmp')
    fs.writeFileSync(oldTmp, 'old')
    fs.writeFileSync(pinnedTmp, 'keep')
    fs.utimesSync(oldTmp, new Date(oldTs), new Date(oldTs))
    fs.utimesSync(pinnedTmp, new Date(oldTs), new Date(oldTs))

    const statsBefore = await ttl.getCacheStats(DEFAULT_TTL_POLICY)
    expect(statsBefore.totalBytes).toBeGreaterThan(0)

    const [res1, res2] = await Promise.all([
      ttl.runCleanup(DEFAULT_TTL_POLICY, { now }),
      ttl.runCleanup(DEFAULT_TTL_POLICY, { now })
    ])
    await ttl.waitForIdle()

    expect(res1.removedFiles + res2.removedFiles).toBe(1)
    expect(fs.existsSync(oldTmp)).toBe(false)
    expect(fs.existsSync(pinnedTmp)).toBe(true)
    expect(repo.listUsageRecords(oldSession.id)).toHaveLength(1)
  })

  it('scans and imports CLI history asynchronously across concurrent files', async () => {
    const dataRoot = makeTempDir('patchbay-g51-import-data-')
    const projDir = makeTempDir('patchbay-g51-import-proj-')
    const scanDir = makeTempDir('patchbay-g51-import-scan-')
    const paths = createPatchbayPaths(dataRoot)
    const database = new PatchbayDatabase(paths)
    dbsToClose.push(database)
    const repo = new PatchbayRepository(database.db)
    const messageStore = new SessionMessageStore(paths)
    const proj = repo.createProject({ name: 'ImportProj', rootPath: projDir, vcsType: 'none' })

    for (let i = 1; i <= 5; i++) {
      fs.writeFileSync(
        path.join(scanDir, `chat-${i}.jsonl`),
        [
          JSON.stringify({ role: 'user', content: `问题 ${i}`, timestamp: 1_790_000_000_000 + i * 1000 }),
          JSON.stringify({ role: 'assistant', content: `回答 ${i}`, timestamp: 1_790_000_000_500 + i * 1000 })
        ].join('\n'),
        'utf8'
      )
    }

    const importer = new CliHistoryImportService(repo, messageStore, {
      defaultRoots: [{ path: scanDir, engineHint: 'codex' }]
    })
    const scanRes = await importer.scan()
    expect(scanRes.candidates).toHaveLength(5)

    const impRes = await importer.importSessions({
      items: scanRes.candidates.slice(0, 2).map((c) => ({
        sourcePath: c.sourcePath,
        projectId: proj.id
      }))
    })
    expect(impRes.importedCount).toBe(2)
    expect(impRes.errorCount).toBe(0)
  })

  it('deduplicates concurrent ExternalIdeService.listPresets probes and survives failing whereLookup', async () => {
    const whereLookup = vi.fn(async (cmd: string) => {
      await new Promise((resolve) => setTimeout(resolve, 15))
      if (cmd === 'code') throw new Error('ETIMEDOUT')
      return []
    })

    const service = new ExternalIdeService({} as unknown as SettingsStore, {
      platform: 'win32',
      env: {},
      existsSync: () => false,
      statSync: () => ({ isFile: () => false, isDirectory: () => false }),
      readdirSync: () => [],
      whereLookup
    })

    const [p1, p2] = await Promise.all([service.listPresets(), service.listPresets()])
    expect(p1).toHaveLength(5)
    expect(p2).toHaveLength(5)
    // Concurrent calls share the exact same single in-flight probe batch
    const callsAfterFirstPair = whereLookup.mock.calls.length
    expect(callsAfterFirstPair).toBeGreaterThan(0)
    await service.listPresets()
    expect(whereLookup.mock.calls.length).toBe(callsAfterFirstPair)
  })

  it('enforces timeout & AbortSignal cancellation in resolveTrustedExecutableAsync without poisoning missingCache', async () => {
    clearResolvedExecutableCache()

    // Pre-aborted signal rejects immediately with AbortError
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      resolveTrustedExecutableAsync('fake-g51-tool', { signal: preAborted.signal })
    ).rejects.toMatchObject({ name: 'AbortError' })

    if (process.platform === 'win32') {
      const binDir = makeTempDir('patchbay-g51-bin-')
      const fakeExe = path.join(binDir, 'fake-g51-tool.exe')
      fs.writeFileSync(fakeExe, '')

      // Simulated timeout rejects cleanly and must NOT poison missingCache
      await expect(
        resolveTrustedExecutableAsync('fake-g51-tool', {
          timeoutMs: 80,
          execWhere: async () => {
            const err = new Error('timed out') as Error & { killed?: boolean; code?: string }
            err.killed = true
            err.code = 'ETIMEDOUT'
            throw err
          }
        })
      ).rejects.toThrow(/超时/)

      // Subsequent lookup succeeds immediately once execWhere returns valid path
      const resolved = await resolveTrustedExecutableAsync('fake-g51-tool', {
        execWhere: async () => `${fakeExe}\r\n`
      })
      expect(resolved).toEqual({
        command: fakeExe,
        argsPrefix: [],
        resolvedPath: fakeExe
      })

      // In-flight AbortSignal cancellation during a slow probe
      clearResolvedExecutableCache()
      const controller = new AbortController()
      const pending = resolveTrustedExecutableAsync('fake-g51-tool', {
        signal: controller.signal,
        execWhere: (_cmd, { signal }) =>
          new Promise<string>((_resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => {
                const err = new Error('aborted')
                err.name = 'AbortError'
                reject(err)
              },
              { once: true }
            )
          })
      })
      controller.abort()
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    }
  })

  it('executes ensureWindowsToastIdentity asynchronously and tolerates reg.exe timeout/errors without blocking', async () => {
    const tmpDir = makeTempDir('patchbay-g51-toast-')
    const srcIcon = path.join(tmpDir, 'icon.png')
    const dstIcon = path.join(tmpDir, 'out', 'app-icon.png')
    fs.writeFileSync(srcIcon, Buffer.from([137, 80, 78, 71, 1, 2, 3]))

    const regCalls: string[][] = []
    const res = await ensureWindowsToastIdentity({
      platform: 'win32',
      sourceIconPath: srcIcon,
      targetIconPath: dstIcon,
      runReg: async (args) => {
        regCalls.push(args)
        await new Promise((resolve) => setTimeout(resolve, 5))
        if (args[0] === 'query') throw new Error('key not found')
        throw new Error('ETIMEDOUT')
      }
    })

    expect(res.iconPath).toBe(dstIcon)
    expect(res.registryUpdated).toBe(false)
    expect(regCalls.length).toBeGreaterThanOrEqual(2)
    expect(fs.existsSync(dstIcon)).toBe(true)
  })
})
