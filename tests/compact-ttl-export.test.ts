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

  it('writes numbered checkpoints and enforces TTL exemptions while keeping usage_records intact', () => {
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

    const cleanupRes = ttl.runCleanup(DEFAULT_TTL_POLICY, { now })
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
})
