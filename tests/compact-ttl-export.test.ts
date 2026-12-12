import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AutoCompactService, evaluateAutoCompact } from '@core/compact/AutoCompactService'
import { DEFAULT_AUTO_COMPACT, DEFAULT_TTL_POLICY } from '@core/config/SettingsStore'
import { PatchbayDatabase } from '@core/db/Database'
import { PatchbayRepository } from '@core/db/repositories'
import { formatSessionMarkdown } from '@core/export/MarkdownExportService'
import { createPatchbayPaths } from '@core/paths'
import { TtlCleanupService } from '@core/ttl/TtlCleanupService'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('P1.6 Dual-Threshold Auto-Compact, Tiered TTL & P1.2 GFM Export', () => {
  it('triggers auto-compact on either absolute token cap or context ratio and honors overrides', () => {
    const absHit = evaluateAutoCompact(
      DEFAULT_AUTO_COMPACT,
      { engine: 'agy', model: 'gemini-pro' },
      { contextUsed: 520_000, contextWindow: 1_048_576, totalTokens: 520_000 }
    )
    expect(absHit.shouldCompact).toBe(true)
    expect(absHit.reason).toContain('绝对上限')

    const ratioHit = evaluateAutoCompact(
      DEFAULT_AUTO_COMPACT,
      { engine: 'codex', model: 'gpt-6.2-astra' },
      { contextUsed: 190_000, contextWindow: 258_400, totalTokens: 190_000 }
    )
    expect(ratioHit.shouldCompact).toBe(true)
    expect(ratioHit.reason).toContain('窗口占比')

    const overridden = evaluateAutoCompact(
      {
        ...DEFAULT_AUTO_COMPACT,
        overrides: { 'codex:gpt-6.2-astra': { contextRatio: 0.9 } }
      },
      { engine: 'codex', model: 'gpt-6.2-astra' },
      { contextUsed: 190_000, contextWindow: 258_400, totalTokens: 190_000 }
    )
    expect(overridden.shouldCompact).toBe(false)
  })

  it('writes numbered checkpoints and enforces TTL exemptions while keeping usage_records intact', async () => {
    const dataRoot = makeTempDir('patchbay-ttl-data-')
    const projDir = makeTempDir('patchbay-ttl-proj-')
    const paths = createPatchbayPaths(dataRoot)
    const database = new PatchbayDatabase(paths)
    const repo = new PatchbayRepository(database.db)
    const compact = new AutoCompactService(paths)
    const ttl = new TtlCleanupService(paths, repo)

    const proj = repo.createProject({ name: 'TTL项目', rootPath: projDir, vcsType: 'none' })
    const oldSession = repo.createSession({ projectId: proj.id, engine: 'agy', title: '过期会话' })
    const pinnedSession = repo.createSession({ projectId: proj.id, engine: 'codex', title: 'Pinned会话' })

    const now = Date.now()
    const daysAgo = (d: number) => now - d * 24 * 60 * 60 * 1000

    repo.updateSession(oldSession.id, { lastActiveAt: daysAgo(15) })
    repo.updateSession(pinnedSession.id, { pinned: true, lastActiveAt: daysAgo(90) })

    // Insert permanent usage records
    repo.insertUsageRecord({
      sessionId: oldSession.id,
      projectId: proj.id,
      engine: 'agy',
      model: null,
      turnId: 't1',
      inputTokens: 500,
      outputTokens: 100,
      cachedReadTokens: 200,
      cachedWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 600,
      contextUsed: 600,
      contextWindow: 1_000_000,
      durationMs: 100
    })

    // Seed tmp/ and checkpoints/ in both sessions
    paths.ensureSessionDirs(oldSession.id)
    paths.ensureSessionDirs(pinnedSession.id)
    const oldTmp = path.join(paths.sessionTmpDir(oldSession.id), 'temp.png')
    const pinnedTmp = path.join(paths.sessionTmpDir(pinnedSession.id), 'keep.png')
    fs.writeFileSync(oldTmp, 'old-data')
    fs.writeFileSync(pinnedTmp, 'pinned-data')
    fs.utimesSync(oldTmp, new Date(daysAgo(10)), new Date(daysAgo(10)))
    fs.utimesSync(pinnedTmp, new Date(daysAgo(90)), new Date(daysAgo(90)))

    const ckpt = compact.writeCheckpoint({
      session: oldSession,
      messages: [
        {
          id: 'm1',
          sessionId: oldSession.id,
          role: 'user',
          content: '请帮我检查核心状态机',
          createdAt: now
        }
      ],
      triggerReason: '测试触发',
      changedFiles: ['src/index.ts']
    })
    expect(ckpt.checkpointId).toBe('ckpt-001')
    expect(fs.existsSync(ckpt.filePath)).toBe(true)

    const cleanupRes = await ttl.runCleanup(DEFAULT_TTL_POLICY, { now })
    expect(fs.existsSync(oldTmp)).toBe(false)
    expect(fs.existsSync(pinnedTmp)).toBe(true) // Pinned exempt!
    expect(fs.existsSync(ckpt.filePath)).toBe(true) // Checkpoints kept 60 days!
    expect(cleanupRes.skippedSessions).toBe(1)

    // Invariant #9: usage_records MUST NEVER be deleted by TTL cleanup
    expect(repo.listUsageRecords(oldSession.id)).toHaveLength(1)

    // Test clean GFM Markdown export
    const exported = formatSessionMarkdown({
      project: proj,
      session: oldSession,
      messages: [
        {
          id: 'm1',
          sessionId: oldSession.id,
          role: 'user',
          content: '你好，检查中文导出',
          createdAt: now
        },
        {
          id: 'm2',
          sessionId: oldSession.id,
          role: 'assistant',
          content: '已完成检查。',
          thinking: '先核对编码',
          toolCalls: [{ callId: 'c1', name: 'read_file', argsPreview: 'a.ts', status: 'done' }],
          createdAt: now
        }
      ],
      usageSummary: repo.getSessionUsageSummary(oldSession.id),
      options: { includeThinking: true, includeToolCalls: true, includeUsageHeader: true }
    })
    expect(exported.markdown).toContain('## Token 与上下文汇总')
    expect(exported.markdown).toContain('<summary>思考过程</summary>')
    expect(exported.markdown).toContain('<summary>工具调用 (1)</summary>')
    expect(exported.markdown).toContain('已完成检查。')

    database.close()
  })

  it('RV-043: 2GB LRU evicts _vcs_trash and orphan dirs before healthy DB sessions, protects active sessions & referenced tmp attachments, and prunes diff_baselines across drive-letter case', async () => {
    const dataRoot = makeTempDir('patchbay-ttl-rv043-data-')
    const projDir = makeTempDir('patchbay-ttl-rv043-proj-')
    const paths = createPatchbayPaths(dataRoot)
    const database = new PatchbayDatabase(paths)
    try {
      const repo = new PatchbayRepository(database.db)
      const ttl = new TtlCleanupService(paths, repo)

    const proj = repo.createProject({ name: 'RV043项目', rootPath: projDir, vcsType: 'none' })
    const healthy = repo.createSession({ projectId: proj.id, engine: 'agy', title: '健康会话' })
    const active = repo.createSession({ projectId: proj.id, engine: 'codex', title: '运行中会话' })
    const caseSession = repo.createSession({ projectId: proj.id, engine: 'agy', title: '大小写基线会话' })

    const now = Date.now()
    const daysAgo = (d: number) => now - d * 24 * 60 * 60 * 1000
    repo.updateSession(healthy.id, { lastActiveAt: now - 5_000 })
    repo.updateSession(active.id, { lastActiveAt: now - 60_000, status: 'idle' })
    repo.updateSession(caseSession.id, { lastActiveAt: daysAgo(15) })

    // 1. Seed _vcs_trash and an orphan session dir (not in SQLite) exceeding maxDiskBytes
    paths.ensureSessionDirs(healthy.id)
    paths.ensureSessionDirs(active.id)
    paths.ensureSessionDirs(caseSession.id)

    const vcsTrashDir = path.join(paths.sessionsDir, '_vcs_trash')
    fs.mkdirSync(vcsTrashDir, { recursive: true })
    const vcsTrashOld = path.join(vcsTrashDir, 'old-trash.bin')
    fs.writeFileSync(vcsTrashOld, Buffer.alloc(1024))
    fs.utimesSync(vcsTrashOld, new Date(daysAgo(3)), new Date(daysAgo(3)))

    const orphanDir = path.join(paths.sessionsDir, 'orphan-deleted-session', 'tmp')
    fs.mkdirSync(orphanDir, { recursive: true })
    const orphanBlob = path.join(orphanDir, 'orphan-big.bin')
    fs.writeFileSync(orphanBlob, Buffer.alloc(1024))
    fs.utimesSync(orphanBlob, new Date(daysAgo(2)), new Date(daysAgo(2)))

    const healthyCkpt = path.join(paths.sessionCheckpointsDir(healthy.id), 'ckpt-001.md')
    fs.writeFileSync(healthyCkpt, Buffer.alloc(256, 'a'))

    // 2. Seed active session tmp & baseline + healthy session message-referenced vs unreferenced tmp files
    const activeTmp = path.join(paths.sessionTmpDir(active.id), 'staged-upload.png')
    const activeBaseline = path.join(paths.sessionBaselinesDir(active.id), 'active.blob')
    fs.writeFileSync(activeTmp, Buffer.alloc(128, 'b'))
    fs.writeFileSync(activeBaseline, Buffer.alloc(128, 'c'))

    const referencedTmp = path.join(paths.sessionTmpDir(healthy.id), 'referenced.png')
    const unreferencedTmp = path.join(paths.sessionTmpDir(healthy.id), 'scratch.tmp')
    fs.writeFileSync(referencedTmp, Buffer.alloc(64, 'r'))
    fs.writeFileSync(unreferencedTmp, Buffer.alloc(64, 'u'))
    fs.writeFileSync(
      paths.sessionMessagesPath(healthy.id),
      JSON.stringify([
        {
          id: 'm-att-1',
          sessionId: healthy.id,
          role: 'user',
          content: '看图',
          attachments: [{ absPath: referencedTmp, fileName: 'referenced.png', mimeType: 'image/png', size: 64 }],
          createdAt: now
        }
      ]),
      'utf8'
    )

    // 3. Seed an expired baseline whose SQLite baseline_blob_path has opposite drive-letter case on Windows
    const caseBlob = path.join(paths.sessionBaselinesDir(caseSession.id), 'file.blob')
    fs.writeFileSync(caseBlob, Buffer.alloc(32, 'x'))
    fs.utimesSync(caseBlob, new Date(daysAgo(15)), new Date(daysAgo(15)))
    const flippedBlobPath =
      process.platform === 'win32' && /^[A-Za-z]:/.test(caseBlob)
        ? `${caseBlob[0] === caseBlob[0]!.toUpperCase() ? caseBlob[0]!.toLowerCase() : caseBlob[0]!.toUpperCase()}${caseBlob.slice(1)}`
        : caseBlob
    repo.upsertDiffBaseline({
      sessionId: caseSession.id,
      relPath: 'src/case.ts',
      baselineBlobPath: flippedBlobPath,
      status: 'accepted',
      updatedAt: daysAgo(15)
    })

    // First verify forceTmpAndTrash protects active session tmp/baselines & message-referenced tmp
    const forceRes = await ttl.runCleanup(DEFAULT_TTL_POLICY, {
      now,
      forceTmpAndTrash: true,
      activeSessionIds: new Set([active.id])
    })
    expect(forceRes.removedFiles).toBeGreaterThanOrEqual(2)
    expect(fs.existsSync(activeTmp)).toBe(true)
    expect(fs.existsSync(activeBaseline)).toBe(true)
    expect(fs.existsSync(referencedTmp)).toBe(true)
    expect(fs.existsSync(unreferencedTmp)).toBe(false)
    // Expired baseline file AND its SQLite row (despite opposite drive-letter case) must both be cleaned
    expect(fs.existsSync(caseBlob)).toBe(false)
    expect(repo.getDiffBaseline(caseSession.id, 'src/case.ts')).toBeNull()

    // Re-seed _vcs_trash + orphan dir for LRU priority test (without forceTmpAndTrash)
    fs.mkdirSync(vcsTrashDir, { recursive: true })
    fs.writeFileSync(vcsTrashOld, Buffer.alloc(1024))
    fs.utimesSync(vcsTrashOld, new Date(daysAgo(3)), new Date(daysAgo(3)))
    fs.mkdirSync(orphanDir, { recursive: true })
    fs.writeFileSync(orphanBlob, Buffer.alloc(1024))
    fs.utimesSync(orphanBlob, new Date(daysAgo(2)), new Date(daysAgo(2)))

    // Cap disk budget tightly so only the 2KB of orphan + _vcs_trash needs eviction while healthy + active remain untouched
    const healthyAndActiveBytes = (await ttl.getCacheStats(DEFAULT_TTL_POLICY)).totalBytes - 2048
    const lruRes = await ttl.runCleanup(
      { ...DEFAULT_TTL_POLICY, maxDiskBytes: healthyAndActiveBytes + 64 },
      { now, activeSessionIds: new Set([active.id]) }
    )
    expect(lruRes.lruEvictedBytes).toBeGreaterThanOrEqual(2048)
    expect(fs.existsSync(vcsTrashOld)).toBe(false)
    expect(fs.existsSync(orphanBlob)).toBe(false)
    expect(fs.existsSync(healthyCkpt)).toBe(true)
    expect(fs.existsSync(activeTmp)).toBe(true)
    expect(fs.existsSync(activeBaseline)).toBe(true)
    } finally {
      database.close()
    }
  })
})
