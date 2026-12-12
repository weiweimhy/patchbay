import fs from 'node:fs'
import path from 'node:path'
import type {
  CacheCategoryUsage,
  CacheStats,
  TtlCleanupResult,
  TtlPolicyConfig
} from '@shared/types'
import type { PatchbayRepository } from '../db/repositories'
import type { PatchbayPaths } from '../paths'
import { mapWithConcurrency, pathExists, runWithConcurrency, safeStat } from '../utils/asyncFs'

const MS_PER_DAY = 24 * 60 * 60 * 1000
const TTL_STAT_CONCURRENCY = 32
const TTL_SESSION_CONCURRENCY = 8
const TTL_DELETE_CONCURRENCY = 16

interface DirFileEntry {
  absPath: string
  size: number
  mtimeMs: number
}

function normalizeComparablePath(filePath: string): string {
  const resolved = path.resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

async function collectReferencedAttachmentPaths(messagesPath: string): Promise<Set<string>> {
  const referenced = new Set<string>()
  try {
    const raw = await fs.promises.readFile(messagesPath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return referenced
    for (const msg of parsed) {
      if (!msg || typeof msg !== 'object') continue
      const attachments = (msg as { attachments?: unknown }).attachments
      if (!Array.isArray(attachments)) continue
      for (const att of attachments) {
        if (!att || typeof att !== 'object') continue
        const absPath = (att as { absPath?: unknown }).absPath
        if (typeof absPath === 'string' && absPath.trim()) {
          referenced.add(normalizeComparablePath(absPath))
        }
      }
    }
  } catch {
    // Ignore missing, unreadable, or corrupt messages.json
  }
  return referenced
}

async function pruneEmptyDirsBottomUp(rootDir: string, removeRootIfEmpty: boolean): Promise<void> {
  if (!(await pathExists(rootDir))) return
  try {
    const entries = await fs.promises.readdir(rootDir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isDirectory()) {
        await pruneEmptyDirsBottomUp(path.join(rootDir, entry.name), true)
      }
    }
    if (removeRootIfEmpty) {
      const remaining = await fs.promises.readdir(rootDir)
      if (remaining.length === 0) {
        await fs.promises.rmdir(rootDir)
      }
    }
  } catch {
    // ignore cleanup failures
  }
}

async function walkFiles(dirPath: string): Promise<DirFileEntry[]> {
  if (!(await pathExists(dirPath))) return []
  const result: DirFileEntry[] = []
  const stack = [dirPath]
  while (stack.length > 0) {
    const cur = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(cur, { withFileTypes: true })
    } catch {
      continue
    }
    const filePaths: string[] = []
    for (const d of entries) {
      const full = path.join(cur, d.name)
      if (d.isDirectory()) {
        stack.push(full)
      } else if (d.isFile()) {
        filePaths.push(full)
      }
    }
    if (filePaths.length > 0) {
      const statted = await mapWithConcurrency(
        filePaths,
        TTL_STAT_CONCURRENCY,
        async (full): Promise<DirFileEntry | null> => {
          const st = await safeStat(full)
          return st ? { absPath: full, size: st.size, mtimeMs: st.mtimeMs } : null
        }
      )
      for (const entry of statted) {
        if (entry) result.push(entry)
      }
    }
  }
  return result
}

export class TtlCleanupService {
  private opChain: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly paths: PatchbayPaths,
    private readonly repo: PatchbayRepository
  ) {}

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.opChain.then(task, task)
    this.opChain = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  async waitForIdle(): Promise<void> {
    await this.opChain
  }

  async getCacheStats(policy: TtlPolicyConfig): Promise<CacheStats> {
    await Promise.all([
      fs.promises.mkdir(this.paths.dataRoot, { recursive: true }),
      fs.promises.mkdir(this.paths.logsDir, { recursive: true }),
      fs.promises.mkdir(this.paths.backupsDir, { recursive: true }),
      fs.promises.mkdir(this.paths.sessionsDir, { recursive: true })
    ])
    const sessions = this.repo.listSessions()
    const pinnedOrExemptCount = sessions.filter((s) => s.pinned || s.neverExpire).length

    const buckets: Record<CacheCategoryUsage['category'], { bytes: number; fileCount: number }> = {
      tmp: { bytes: 0, fileCount: 0 },
      trash: { bytes: 0, fileCount: 0 },
      baselines: { bytes: 0, fileCount: 0 },
      checkpoints: { bytes: 0, fileCount: 0 },
      handoff: { bytes: 0, fileCount: 0 },
      other: { bytes: 0, fileCount: 0 }
    }

    let sessionDirs: fs.Dirent[] = []
    try {
      const entries = await fs.promises.readdir(this.paths.sessionsDir, { withFileTypes: true })
      sessionDirs = entries.filter((d) => d.isDirectory())
    } catch {
      sessionDirs = []
    }

    const perSessionFiles = await mapWithConcurrency(
      sessionDirs,
      TTL_SESSION_CONCURRENCY,
      async (dir) => {
        const sRoot = path.join(this.paths.sessionsDir, dir.name)
        const files = await walkFiles(sRoot)
        return { sRoot, files }
      }
    )

    for (const { sRoot, files } of perSessionFiles) {
      for (const file of files) {
        const rel = path.relative(sRoot, file.absPath).replace(/\\/g, '/')
        const top = rel.split('/')[0]
        const key: CacheCategoryUsage['category'] =
          top === 'tmp' ||
          top === 'trash' ||
          top === 'baselines' ||
          top === 'checkpoints' ||
          top === 'handoff'
            ? top
            : 'other'
        buckets[key].bytes += file.size
        buckets[key].fileCount += 1
      }
    }

    const categories: CacheCategoryUsage[] = (
      Object.keys(buckets) as Array<CacheCategoryUsage['category']>
    ).map((category) => ({
      category,
      bytes: buckets[category].bytes,
      fileCount: buckets[category].fileCount
    }))

    const totalBytes = categories.reduce((sum, c) => sum + c.bytes, 0)
    return {
      dataRoot: this.paths.dataRoot,
      totalBytes,
      maxDiskBytes: policy.maxDiskBytes,
      sessionCount: sessions.length,
      pinnedOrExemptCount,
      categories
    }
  }

  /**
   * Tiered TTL cleanup (7/14/60 days + 2GB LRU fallback).
   * Invariant #9:
   * - Pinned / neverExpire sessions are NEVER cleaned automatically.
   * - SQLite usage_records is PERMANENT and NEVER modified by TTL cleanup.
   */
  runCleanup(
    policy: TtlPolicyConfig,
    options?: {
      now?: number
      forceTmpAndTrash?: boolean
      activeSessionIds?: ReadonlySet<string>
    }
  ): Promise<TtlCleanupResult> {
    return this.enqueue(() => this.runCleanupInternal(policy, options))
  }

  private async runCleanupInternal(
    policy: TtlPolicyConfig,
    options?: {
      now?: number
      forceTmpAndTrash?: boolean
      activeSessionIds?: ReadonlySet<string>
    }
  ): Promise<TtlCleanupResult> {
    const now = options?.now ?? Date.now()
    const sessions = this.repo.listSessions()
    const sessionById = new Map(sessions.map((s) => [s.id, s]))
    const isSessionActive = (session: { id: string; status: string } | undefined): boolean =>
      Boolean(
        session &&
          (options?.activeSessionIds?.has(session.id) ||
            session.status === 'running' ||
            session.status === 'waiting-approval' ||
            session.status === 'waiting-input')
      )

    let removedFiles = 0
    let freedBytes = 0
    let skippedSessions = 0
    const pendingBaselineWarnings: TtlCleanupResult['pendingBaselineWarnings'] = []

    const removeFile = async (f: DirFileEntry): Promise<boolean> => {
      try {
        await fs.promises.unlink(f.absPath)
        removedFiles++
        freedBytes += f.size
        return true
      } catch {
        // ignore locked files
        return false
      }
    }

    if (await pathExists(this.paths.sessionsDir)) {
      let dirs: fs.Dirent[] = []
      try {
        dirs = (await fs.promises.readdir(this.paths.sessionsDir, { withFileTypes: true })).filter(
          (d) => d.isDirectory()
        )
      } catch {
        dirs = []
      }

      for (const dir of dirs) {
        const sessionId = dir.name
        const sRoot = path.join(this.paths.sessionsDir, sessionId)

        // Handle _vcs_trash separately with tmpAndTrashDays TTL + 15-minute recent-undo grace window
        if (sessionId === '_vcs_trash') {
          const recentGraceMs = 15 * 60 * 1000
          const trashFiles = await walkFiles(sRoot)
          const toDelete = trashFiles.filter(
            (f) =>
              (options?.forceTmpAndTrash && now - f.mtimeMs >= recentGraceMs) ||
              (now - f.mtimeMs) / MS_PER_DAY >= policy.tmpAndTrashDays
          )
          await runWithConcurrency(toDelete, TTL_DELETE_CONCURRENCY, async (f) => {
            await removeFile(f)
          })
          continue
        }

        const session = sessionById.get(sessionId)
        if (session && (session.pinned || session.neverExpire)) {
          skippedSessions++
          continue
        }

        const sessionIsActive = isSessionActive(session)
        const lastActive = session?.lastActiveAt ?? 0
        const sessionAgeDays = lastActive > 0 ? (now - lastActive) / MS_PER_DAY : 999

        // 1. tmp/ and trash/ -> 7 days (or force). Active sessions never lose tmp/;
        //    non-expired tmp/ attachments referenced by persisted messages are preserved during forceTmpAndTrash.
        const referencedTmpPaths =
          options?.forceTmpAndTrash && session && !sessionIsActive
            ? await collectReferencedAttachmentPaths(this.paths.sessionMessagesPath(session.id))
            : null
        for (const sub of ['tmp', 'trash'] as const) {
          if (sub === 'tmp' && sessionIsActive) continue
          const subFiles = await walkFiles(path.join(sRoot, sub))
          const toDelete: DirFileEntry[] = []
          for (const f of subFiles) {
            const ageDays = Math.min(sessionAgeDays, (now - f.mtimeMs) / MS_PER_DAY)
            const expired = ageDays >= policy.tmpAndTrashDays
            if (
              !expired &&
              sub === 'tmp' &&
              referencedTmpPaths &&
              referencedTmpPaths.has(normalizeComparablePath(f.absPath))
            ) {
              continue
            }
            if (options?.forceTmpAndTrash) {
              if (sub === 'trash' && now - f.mtimeMs < 15 * 60 * 1000 && !expired) {
                continue
              }
              toDelete.push(f)
            } else if (expired) {
              toDelete.push(f)
            }
          }
          await runWithConcurrency(toDelete, TTL_DELETE_CONCURRENCY, async (f) => {
            await removeFile(f)
          })
        }

        // 2. baselines/ -> accepted: 7 days; pending: warn >= 12 days, clean >= 14 days (skipped for active sessions)
        if (!sessionIsActive) {
          const baselines = session ? this.repo.listDiffBaselines(session.id) : []
          const hasPending = baselines.some(
            (b) => b.status === 'modified' || b.status === 'added' || b.status === 'deleted'
          )
          const baselineFiles = await walkFiles(path.join(sRoot, 'baselines'))
          const collectRelPathsForBlobs = (files: readonly DirFileEntry[]): string[] => {
            if (!session) return []
            const keys = new Set(files.map((f) => normalizeComparablePath(f.absPath)))
            const matched: string[] = []
            for (const rec of baselines) {
              if (rec.baselineBlobPath && keys.has(normalizeComparablePath(rec.baselineBlobPath))) {
                matched.push(rec.relPath)
              }
            }
            return matched
          }
          if (baselineFiles.length > 0) {
            let filesToRemove: DirFileEntry[] = []
            if (!hasPending) {
              filesToRemove = baselineFiles.filter(
                (f) =>
                  Math.min(sessionAgeDays, (now - f.mtimeMs) / MS_PER_DAY) >=
                  policy.acceptedBaselinesDays
              )
            } else {
              if (
                session &&
                sessionAgeDays >= Math.max(1, policy.pendingBaselinesDays - 2) &&
                sessionAgeDays < policy.pendingBaselinesDays
              ) {
                pendingBaselineWarnings.push({
                  sessionId: session.id,
                  title: session.title,
                  ageDays: Math.floor(sessionAgeDays)
                })
              }
              if (sessionAgeDays >= policy.pendingBaselinesDays) {
                filesToRemove = baselineFiles
              }
            }
            if (filesToRemove.length > 0) {
              // Delete SQLite diff_baselines rows BEFORE unlinking .blob files so a crash never leaves dangling DB paths
              if (session) {
                const rels = collectRelPathsForBlobs(filesToRemove)
                if (rels.length > 0) {
                  this.repo.deleteDiffBaselines(session.id, rels)
                }
              }
              await runWithConcurrency(filesToRemove, TTL_DELETE_CONCURRENCY, async (f) => {
                await removeFile(f)
              })
            }
          }
        }

        // 3. checkpoints/ and handoff/ -> 60 days
        for (const sub of ['checkpoints', 'handoff']) {
          const subFiles = await walkFiles(path.join(sRoot, sub))
          const expired = subFiles.filter(
            (f) =>
              Math.min(sessionAgeDays, (now - f.mtimeMs) / MS_PER_DAY) >=
              policy.checkpointsAndHandoffDays
          )
          await runWithConcurrency(expired, TTL_DELETE_CONCURRENCY, async (f) => {
            await removeFile(f)
          })
        }
      }
    }

    // 4. 2GB LRU fallback (only tmp/trash/baselines/checkpoints/handoff & orphan/_vcs_trash, never usage_records):
    //    Priority 1: orphan session dirs & _vcs_trash (oldest mtime first)
    //    Priority 2: non-exempt, non-active DB sessions (oldest lastActiveAt first)
    let lruEvictedBytes = 0
    const statsAfter = await this.getCacheStats(policy)
    if (statsAfter.totalBytes > policy.maxDiskBytes) {
      let excess = statsAfter.totalBytes - policy.maxDiskBytes

      if ((await pathExists(this.paths.sessionsDir)) && excess > 0) {
        const orphanAndVcsTrashFiles: DirFileEntry[] = []
        const orphanDirPaths: string[] = []
        let dirs: fs.Dirent[] = []
        try {
          dirs = (await fs.promises.readdir(this.paths.sessionsDir, { withFileTypes: true })).filter(
            (d) => d.isDirectory()
          )
        } catch {
          dirs = []
        }
        for (const dir of dirs) {
          if (dir.name === '_vcs_trash' || !sessionById.has(dir.name)) {
            const targetRoot = path.join(this.paths.sessionsDir, dir.name)
            orphanAndVcsTrashFiles.push(...(await walkFiles(targetRoot)))
            if (dir.name !== '_vcs_trash') {
              orphanDirPaths.push(targetRoot)
            }
          }
        }
        orphanAndVcsTrashFiles.sort((a, b) => a.mtimeMs - b.mtimeMs)
        for (const f of orphanAndVcsTrashFiles) {
          if (excess <= 0) break
          if (await removeFile(f)) {
            lruEvictedBytes += f.size
            excess -= f.size
          }
        }
        for (const orphanRoot of orphanDirPaths) {
          await pruneEmptyDirsBottomUp(orphanRoot, true)
        }
      }

      if (excess > 0) {
        const evictableSessions = sessions
          .filter((s) => !s.pinned && !s.neverExpire && !isSessionActive(s))
          .sort((a, b) => a.lastActiveAt - b.lastActiveAt)

        for (const s of evictableSessions) {
          if (excess <= 0) break
          const sRoot = this.paths.sessionDir(s.id)
          const sBaselines = this.repo.listDiffBaselines(s.id)
          for (const sub of ['tmp', 'trash', 'baselines', 'checkpoints', 'handoff']) {
            if (excess <= 0) break
            const subFiles = await walkFiles(path.join(sRoot, sub))
            if (subFiles.length === 0) continue
            const planned: DirFileEntry[] = []
            let plannedBytes = 0
            for (const f of subFiles) {
              if (excess - plannedBytes <= 0) break
              planned.push(f)
              plannedBytes += f.size
            }
            if (planned.length === 0) continue
            if (sub === 'baselines' && sBaselines.length > 0) {
              const keys = new Set(planned.map((f) => normalizeComparablePath(f.absPath)))
              const relsToDelete: string[] = []
              for (const rec of sBaselines) {
                if (rec.baselineBlobPath && keys.has(normalizeComparablePath(rec.baselineBlobPath))) {
                  relsToDelete.push(rec.relPath)
                }
              }
              if (relsToDelete.length > 0) {
                // Delete SQLite diff_baselines rows BEFORE unlinking .blob files so a crash never leaves dangling DB paths
                this.repo.deleteDiffBaselines(s.id, relsToDelete)
              }
            }
            for (const f of planned) {
              if (await removeFile(f)) {
                lruEvictedBytes += f.size
                excess -= f.size
              }
            }
          }
        }
      }
    }

    return {
      removedFiles,
      freedBytes,
      skippedSessions,
      pendingBaselineWarnings,
      lruEvictedBytes
    }
  }
}
