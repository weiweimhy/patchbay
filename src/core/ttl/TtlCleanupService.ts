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

function normalizeComparablePath(filePath: string): string {
  const resolved = path.resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function collectReferencedAttachmentPaths(messagesPath: string): Set<string> {
  const referenced = new Set<string>()
  if (!fs.existsSync(messagesPath)) return referenced
  try {
    const raw = fs.readFileSync(messagesPath, 'utf8')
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
    // Ignore unreadable or corrupt messages.json
  }
  return referenced
}

function pruneEmptyDirsBottomUp(rootDir: string, removeRootIfEmpty: boolean): void {
  if (!fs.existsSync(rootDir)) return
  try {
    const entries = fs.readdirSync(rootDir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isDirectory()) {
        pruneEmptyDirsBottomUp(path.join(rootDir, entry.name), true)
      }
    }
    if (removeRootIfEmpty && fs.readdirSync(rootDir).length === 0) {
      fs.rmdirSync(rootDir)
    }
  } catch {
    // ignore cleanup failures
  }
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
    options?: {
      now?: number
      forceTmpAndTrash?: boolean
      activeSessionIds?: ReadonlySet<string>
    }
  ): TtlCleanupResult {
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

        const sessionIsActive = isSessionActive(session)
        const lastActive = session?.lastActiveAt ?? 0
        const sessionAgeDays = lastActive > 0 ? (now - lastActive) / MS_PER_DAY : 999

        // 1. tmp/ and trash/ -> 7 days (or force). Active sessions never lose tmp/;
        //    non-expired tmp/ attachments referenced by persisted messages are preserved during forceTmpAndTrash.
        const referencedTmpPaths =
          options?.forceTmpAndTrash && session && !sessionIsActive
            ? collectReferencedAttachmentPaths(this.paths.sessionMessagesPath(session.id))
            : null
        for (const sub of ['tmp', 'trash'] as const) {
          if (sub === 'tmp' && sessionIsActive) continue
          for (const f of walkFiles(path.join(sRoot, sub))) {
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
            if (options?.forceTmpAndTrash || expired) {
              removeFile(f)
            }
          }
        }

        // 2. baselines/ -> accepted: 7 days; pending: warn >= 12 days, clean >= 14 days (skipped for active sessions)
        if (!sessionIsActive) {
          const baselines = session ? this.repo.listDiffBaselines(session.id) : []
          const hasPending = baselines.some(
            (b) => b.status === 'modified' || b.status === 'added' || b.status === 'deleted'
          )
          const baselineFiles = walkFiles(path.join(sRoot, 'baselines'))
          const pruneDbBaselineByBlob = (blobPath: string): void => {
            if (!session) return
            const targetKey = normalizeComparablePath(blobPath)
            for (const rec of baselines) {
              if (rec.baselineBlobPath && normalizeComparablePath(rec.baselineBlobPath) === targetKey) {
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

    // 4. 2GB LRU fallback (only tmp/trash/baselines/checkpoints/handoff & orphan/_vcs_trash, never usage_records):
    //    Priority 1: orphan session dirs & _vcs_trash (oldest mtime first)
    //    Priority 2: non-exempt, non-active DB sessions (oldest lastActiveAt first)
    let lruEvictedBytes = 0
    const statsAfter = this.getCacheStats(policy)
    if (statsAfter.totalBytes > policy.maxDiskBytes) {
      let excess = statsAfter.totalBytes - policy.maxDiskBytes

      if (fs.existsSync(this.paths.sessionsDir) && excess > 0) {
        const orphanAndVcsTrashFiles: DirFileEntry[] = []
        const orphanDirPaths: string[] = []
        const dirs = fs
          .readdirSync(this.paths.sessionsDir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
        for (const dir of dirs) {
          if (dir.name === '_vcs_trash' || !sessionById.has(dir.name)) {
            const targetRoot = path.join(this.paths.sessionsDir, dir.name)
            orphanAndVcsTrashFiles.push(...walkFiles(targetRoot))
            if (dir.name !== '_vcs_trash') {
              orphanDirPaths.push(targetRoot)
            }
          }
        }
        orphanAndVcsTrashFiles.sort((a, b) => a.mtimeMs - b.mtimeMs)
        for (const f of orphanAndVcsTrashFiles) {
          if (excess <= 0) break
          if (removeFile(f)) {
            lruEvictedBytes += f.size
            excess -= f.size
          }
        }
        for (const orphanRoot of orphanDirPaths) {
          pruneEmptyDirsBottomUp(orphanRoot, true)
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
            for (const f of walkFiles(path.join(sRoot, sub))) {
              if (excess <= 0) break
              if (removeFile(f)) {
                if (sub === 'baselines') {
                  const targetKey = normalizeComparablePath(f.absPath)
                  for (const rec of sBaselines) {
                    if (
                      rec.baselineBlobPath &&
                      normalizeComparablePath(rec.baselineBlobPath) === targetKey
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
