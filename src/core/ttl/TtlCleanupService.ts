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

const MS_PER_DAY = 24 * 60 * 60 * 1000

interface DirFileEntry {
  absPath: string
  size: number
  mtimeMs: number
}

function walkFiles(dirPath: string): DirFileEntry[] {
  if (!fs.existsSync(dirPath)) return []
  const result: DirFileEntry[] = []
  const stack = [dirPath]
  while (stack.length > 0) {
    const cur = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true })
    } catch {
      continue
    }
    for (const d of entries) {
      const full = path.join(cur, d.name)
      if (d.isDirectory()) {
        stack.push(full)
      } else if (d.isFile()) {
        try {
          const st = fs.statSync(full)
          result.push({ absPath: full, size: st.size, mtimeMs: st.mtimeMs })
        } catch {
          // ignore
        }
      }
    }
  }
  return result
}

export class TtlCleanupService {
  constructor(
    private readonly paths: PatchbayPaths,
    private readonly repo: PatchbayRepository
  ) {}

  getCacheStats(policy: TtlPolicyConfig): CacheStats {
    this.paths.ensureBaseDirs()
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

    const sessionDirs = fs.existsSync(this.paths.sessionsDir)
      ? fs.readdirSync(this.paths.sessionsDir, { withFileTypes: true }).filter((d) => d.isDirectory())
      : []

    for (const dir of sessionDirs) {
      const sRoot = path.join(this.paths.sessionsDir, dir.name)
      for (const file of walkFiles(sRoot)) {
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
    options?: { now?: number; forceTmpAndTrash?: boolean }
  ): TtlCleanupResult {
    const now = options?.now ?? Date.now()
    const sessions = this.repo.listSessions()
    const sessionById = new Map(sessions.map((s) => [s.id, s]))

    let removedFiles = 0
    let freedBytes = 0
    let skippedSessions = 0
    const pendingBaselineWarnings: TtlCleanupResult['pendingBaselineWarnings'] = []

    const removeFile = (f: DirFileEntry): boolean => {
      try {
        fs.unlinkSync(f.absPath)
        removedFiles++
        freedBytes += f.size
        return true
      } catch {
        // ignore locked files
        return false
      }
    }

    if (fs.existsSync(this.paths.sessionsDir)) {
      const dirs = fs
        .readdirSync(this.paths.sessionsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())

      for (const dir of dirs) {
        const sessionId = dir.name
        const sRoot = path.join(this.paths.sessionsDir, sessionId)

        // Handle _vcs_trash separately with tmpAndTrashDays TTL
        if (sessionId === '_vcs_trash') {
          for (const f of walkFiles(sRoot)) {
            const ageDays = (now - f.mtimeMs) / MS_PER_DAY
            if (options?.forceTmpAndTrash || ageDays >= policy.tmpAndTrashDays) {
              removeFile(f)
            }
          }
          continue
        }

        const session = sessionById.get(sessionId)
        if (session && (session.pinned || session.neverExpire)) {
          skippedSessions++
          continue
        }

        const lastActive = session?.lastActiveAt ?? 0
        const sessionAgeDays = lastActive > 0 ? (now - lastActive) / MS_PER_DAY : 999

        // 1. tmp/ and trash/ -> 7 days (or force)
        for (const sub of ['tmp', 'trash']) {
          for (const f of walkFiles(path.join(sRoot, sub))) {
            const ageDays = Math.min(sessionAgeDays, (now - f.mtimeMs) / MS_PER_DAY)
            if (options?.forceTmpAndTrash || ageDays >= policy.tmpAndTrashDays) {
              removeFile(f)
            }
          }
        }

        // 2. baselines/ -> accepted: 7 days; pending: warn >= 12 days, clean >= 14 days
        const baselines = session ? this.repo.listDiffBaselines(session.id) : []
        const hasPending = baselines.some(
          (b) => b.status === 'modified' || b.status === 'added' || b.status === 'deleted'
        )
        const baselineFiles = walkFiles(path.join(sRoot, 'baselines'))
        const pruneDbBaselineByBlob = (blobPath: string): void => {
          if (!session) return
          for (const rec of baselines) {
            if (rec.baselineBlobPath && path.resolve(rec.baselineBlobPath) === path.resolve(blobPath)) {
              this.repo.deleteDiffBaseline(session.id, rec.relPath)
            }
          }
        }
        if (baselineFiles.length > 0) {
          if (!hasPending) {
            for (const f of baselineFiles) {
              const ageDays = Math.min(sessionAgeDays, (now - f.mtimeMs) / MS_PER_DAY)
              if (ageDays >= policy.acceptedBaselinesDays) {
                if (removeFile(f)) pruneDbBaselineByBlob(f.absPath)
              }
            }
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
              for (const f of baselineFiles) {
                if (removeFile(f)) pruneDbBaselineByBlob(f.absPath)
              }
            }
          }
        }

        // 3. checkpoints/ and handoff/ -> 60 days
        for (const sub of ['checkpoints', 'handoff']) {
          for (const f of walkFiles(path.join(sRoot, sub))) {
            const ageDays = Math.min(sessionAgeDays, (now - f.mtimeMs) / MS_PER_DAY)
            if (ageDays >= policy.checkpointsAndHandoffDays) {
              removeFile(f)
            }
          }
        }
      }
    }

    // 4. 2GB LRU fallback across non-exempt sessions (only tmp/trash/baselines/checkpoints/handoff, never usage_records)
    let lruEvictedBytes = 0
    const statsAfter = this.getCacheStats(policy)
    if (statsAfter.totalBytes > policy.maxDiskBytes) {
      let excess = statsAfter.totalBytes - policy.maxDiskBytes
      const evictableSessions = sessions
        .filter((s) => !s.pinned && !s.neverExpire)
        .sort((a, b) => a.lastActiveAt - b.lastActiveAt)

      for (const s of evictableSessions) {
        if (excess <= 0) break
        const sRoot = this.paths.sessionDir(s.id)
        const sBaselines = this.repo.listDiffBaselines(s.id)
        for (const sub of ['tmp', 'trash', 'baselines', 'checkpoints', 'handoff']) {
          if (excess <= 0) break
          for (const f of walkFiles(path.join(sRoot, sub))) {
            if (excess <= 0) break
            if (removeFile(f)) {
              if (sub === 'baselines') {
                for (const rec of sBaselines) {
                  if (
                    rec.baselineBlobPath &&
                    path.resolve(rec.baselineBlobPath) === path.resolve(f.absPath)
                  ) {
                    this.repo.deleteDiffBaseline(s.id, rec.relPath)
                  }
                }
              }
              lruEvictedBytes += f.size
              excess -= f.size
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
