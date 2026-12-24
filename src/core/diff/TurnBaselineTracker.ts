import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ToolMutationScope } from '@shared/events'
import type { DiffBaselineRecord, Project, VcsFileStatus } from '@shared/types'
import type { BaselineManager } from './BaselineManager'
import type { VcsService } from '../vcs/VcsService'
import { resolveProjectFile } from '../files/FileTreeService'
import { normalizeToolPathForProject } from './toolMutationClassifier'

export interface TurnBeginOptions {
  /**
   * When true (real adapters that emit structured tool.call events),
   * turns without any mutating tool evidence will not attribute external workspace changes.
   */
  requireToolEvidence?: boolean
  /**
   * Unique ownership token for this turn so delayed cleanup from an earlier turn
   * can never interrupt or tear down a newer turn's baseline origin.
   */
  turnToken?: string
}

export interface TurnDiscoverOptions {
  /**
   * When true (manual abort, rate-limit, or crash interruption), allows falling back to
   * workspace discovery even if no mutating `tool.call` event arrived before interruption.
   */
  allowUnverifiedFallback?: boolean
  /**
   * Optional ownership token; when provided, discovery is ignored if the session's active
   * origin belongs to a different turn.
   */
  turnToken?: string
}

interface DirtyPreimage {
  exists: boolean
  statKey: string | null
  sha256: string | null
  /** Buffer = cached pre-turn file bytes; null = confirmed absent before turn; undefined = too large / unreadable */
  bytes: Buffer | null | undefined
}

interface RecordedTurnBaseline {
  writable: boolean
  status: Extract<DiffBaselineRecord['status'], 'modified' | 'added' | 'deleted'>
}

interface TurnOrigin {
  turnToken: string | null
  project: Project
  files: Map<string, string>
  complete: boolean
  dirty: Set<string>
  dirtyPreimages: Map<string, DirtyPreimage>
  svnUnversionedFiles: Set<string>
  svnUnversionedComplete: boolean
  head: string | null
  reliableStatus: boolean
  overlappingSiblings: Set<string>
  broadWriteOverlap: boolean
  siblingTouchedPathKeys: Set<string>
  requireToolEvidence: boolean
  fallbackBroadAllowed: boolean
  sawToolActivity: boolean
  hasBroadWrite: boolean
  touchedPathKeys: Set<string>
  touchedRelPaths: Map<string, string>
  recordedInTurn: Map<string, RecordedTurnBaseline>
}

function toPathMatchKey(relPath: string): string {
  return process.platform === 'win32' ? relPath.toLowerCase() : relPath
}

const SKIPPED_SCAN_DIRS = new Set([
  '.git',
  '.svn',
  'node_modules',
  'dist',
  'out',
  'build',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  'target',
  '__pycache__'
])
const MAX_NON_VCS_SCAN_FILES = 5000
const MAX_PREIMAGE_FILE_BYTES = 2 * 1024 * 1024
const MAX_PREIMAGE_TOTAL_BYTES = 16 * 1024 * 1024

function statFingerprint(stat: fs.BigIntStats): string {
  return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

async function inventoryAsync(
  project: Project,
  privateRoot: string,
  cancelled: () => boolean
): Promise<{ files: Map<string, string>; complete: boolean }> {
  const files = new Map<string, string>()
  let complete = true
  const queue: string[] = [project.rootPath]

  while (queue.length > 0) {
    if (cancelled()) {
      complete = false
      break
    }
    const dir = queue.pop()!
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      complete = false
      continue
    }

    for (const entry of entries) {
      if (cancelled()) {
        complete = false
        break
      }
      const absolute = path.join(dir, entry.name)
      if (SKIPPED_SCAN_DIRS.has(entry.name) || absolute === privateRoot) continue
      const rel = path.relative(project.rootPath, absolute).split(path.sep).join('/')
      try {
        if (entry.isDirectory()) {
          queue.push(absolute)
        } else if (entry.isFile()) {
          if (files.size >= MAX_NON_VCS_SCAN_FILES) {
            complete = false
            return { files, complete }
          }
          const stat = await fs.promises.stat(absolute, { bigint: true })
          files.set(rel, `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`)
        } else {
          files.set(rel, 'special')
        }
      } catch {
        complete = false
      }
    }
  }
  return { files, complete }
}

async function collectFilesUnderDirAsync(
  projectRoot: string,
  relDir: string,
  privateRoot: string,
  cancelled: () => boolean,
  budget: { count: number }
): Promise<{ files: string[]; complete: boolean }> {
  const files: string[] = []
  let complete = true
  let startAbs: string
  try {
    startAbs = resolveProjectFile(projectRoot, relDir).absPath
  } catch {
    return { files, complete: false }
  }
  const queue: string[] = [startAbs]
  while (queue.length > 0) {
    if (cancelled()) {
      complete = false
      break
    }
    const dir = queue.pop()!
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      complete = false
      continue
    }
    for (const entry of entries) {
      if (cancelled()) {
        complete = false
        break
      }
      const absolute = path.join(dir, entry.name)
      if (SKIPPED_SCAN_DIRS.has(entry.name) || absolute === privateRoot) continue
      if (entry.isDirectory()) {
        queue.push(absolute)
      } else if (entry.isFile()) {
        if (budget.count >= MAX_NON_VCS_SCAN_FILES) {
          complete = false
          return { files, complete }
        }
        budget.count++
        files.push(path.relative(projectRoot, absolute).split(path.sep).join('/'))
      }
    }
  }
  return { files, complete }
}

export class TurnBaselineTracker {
  private readonly origins = new Map<string, TurnOrigin>()
  private readonly activeTokens = new Map<string, string | null>()
  private readonly activeSessionsByProject = new Map<string, Set<string>>()
  private readonly discoverQueues = new Map<string, Promise<void>>()

  constructor(
    private readonly vcs: VcsService,
    private readonly baselines: BaselineManager,
    private readonly privateRoot: string
  ) {}

  private async capturePreimage(
    projectRoot: string,
    relPath: string,
    cancelled: () => boolean,
    budget: { totalBytes: number }
  ): Promise<DirtyPreimage | null> {
    try {
      const { absPath } = resolveProjectFile(projectRoot, relPath)
      let stat: fs.BigIntStats | null = null
      try {
        stat = await fs.promises.lstat(absPath, { bigint: true })
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return null
      }
      if (cancelled()) return null

      if (!stat) {
        return {
          exists: false,
          statKey: null,
          sha256: null,
          bytes: null
        }
      }
      if (!stat.isFile()) return null

      const size = Number(stat.size)
      const statKey = statFingerprint(stat)
      if (
        Number.isFinite(size) &&
        size <= MAX_PREIMAGE_FILE_BYTES &&
        budget.totalBytes + size <= MAX_PREIMAGE_TOTAL_BYTES
      ) {
        const bytes = await fs.promises.readFile(absPath)
        if (cancelled()) return null
        budget.totalBytes += bytes.length
        return {
          exists: true,
          statKey,
          sha256: sha256(bytes),
          bytes
        }
      }
      return {
        exists: true,
        statKey,
        sha256: null,
        bytes: undefined
      }
    } catch {
      return null
    }
  }

  async begin(
    id: string,
    project: Project,
    cancelled: () => boolean,
    opts?: TurnBeginOptions
  ): Promise<void> {
    const turnToken = opts?.turnToken ?? null
    let activeSet = this.activeSessionsByProject.get(project.id)
    if (!activeSet) {
      activeSet = new Set()
      this.activeSessionsByProject.set(project.id, activeSet)
    }

    activeSet.add(id)
    this.activeTokens.set(id, turnToken)

    const removeIfStillOwner = () => {
      if (this.activeTokens.get(id) === turnToken) {
        this.activeTokens.delete(id)
        this.removeActive(project.id, id)
      }
    }

    const origin: TurnOrigin = {
      turnToken,
      project,
      files: new Map(),
      complete: false,
      dirty: new Set(),
      dirtyPreimages: new Map(),
      svnUnversionedFiles: new Set(),
      svnUnversionedComplete: true,
      head: null,
      reliableStatus: false,
      overlappingSiblings: new Set(),
      broadWriteOverlap: false,
      siblingTouchedPathKeys: new Set(),
      requireToolEvidence: Boolean(opts?.requireToolEvidence),
      fallbackBroadAllowed: false,
      sawToolActivity: false,
      hasBroadWrite: false,
      touchedPathKeys: new Set(),
      touchedRelPaths: new Map(),
      recordedInTurn: new Map()
    }

    const linkOverlappingSiblings = () => {
      const currentActive = this.activeSessionsByProject.get(project.id)
      if (!currentActive) return
      for (const otherId of currentActive) {
        if (otherId === id) continue
        origin.overlappingSiblings.add(otherId)
        const otherOrigin = this.origins.get(otherId)
        if (!otherOrigin) continue
        otherOrigin.overlappingSiblings.add(id)
        if (otherOrigin.hasBroadWrite || otherOrigin.fallbackBroadAllowed) {
          origin.broadWriteOverlap = true
        }
        for (const key of otherOrigin.touchedPathKeys) {
          origin.siblingTouchedPathKeys.add(key)
        }
        if (origin.hasBroadWrite || origin.fallbackBroadAllowed) {
          otherOrigin.broadWriteOverlap = true
        }
        for (const key of origin.touchedPathKeys) {
          otherOrigin.siblingTouchedPathKeys.add(key)
        }
      }
    }
    linkOverlappingSiblings()

    if (project.vcsType === 'none') {
      const scan = await inventoryAsync(project, this.privateRoot, cancelled)
      origin.files = scan.files
      origin.complete = scan.complete
      if (!cancelled()) {
        const budget = { totalBytes: 0 }
        for (const rec of this.baselines.listBaselines(id)) {
          if (rec.status !== 'accepted' && rec.status !== 'reverted') continue
          if (cancelled()) break
          const pre = await this.capturePreimage(project.rootPath, rec.relPath, cancelled, budget)
          if (pre) origin.dirtyPreimages.set(rec.relPath, pre)
        }
      }
      if (!cancelled()) {
        this.origins.set(id, origin)
        linkOverlappingSiblings()
      } else {
        removeIfStillOwner()
      }
      return
    }

    try {
      origin.head = project.vcsType === 'git' ? await this.vcs.gitHead(project.rootPath) : null
      if (cancelled()) {
        removeIfStillOwner()
        return
      }
      const changes = await this.vcs.getStatus(project.rootPath, project.vcsType)
      if (cancelled()) {
        removeIfStillOwner()
        return
      }
      origin.reliableStatus = true
      origin.complete = true
      const budget = { totalBytes: 0 }
      const unversionedBudget = { count: 0 }
      for (const change of changes) {
        for (const file of [change.relPath, change.origPath]) {
          if (!file) continue
          if (cancelled()) {
            removeIfStillOwner()
            return
          }
          try {
            const { absPath, relPath } = resolveProjectFile(project.rootPath, file)
            if (
              project.vcsType === 'svn' &&
              change.status === 'untracked' &&
              file === change.relPath
            ) {
              let entryStat: fs.Stats | null = null
              try {
                entryStat = await fs.promises.lstat(absPath)
              } catch {
                entryStat = null
              }
              if (cancelled()) {
                removeIfStillOwner()
                return
              }
              if (entryStat?.isDirectory()) {
                const scan = await collectFilesUnderDirAsync(
                  project.rootPath,
                  relPath,
                  this.privateRoot,
                  cancelled,
                  unversionedBudget
                )
                if (!scan.complete) origin.svnUnversionedComplete = false
                for (const subRel of scan.files) {
                  if (cancelled()) {
                    removeIfStillOwner()
                    return
                  }
                  origin.svnUnversionedFiles.add(subRel)
                  if (origin.dirty.has(subRel)) continue
                  origin.dirty.add(subRel)
                  if (this.baselines.hasPendingRecord(id, subRel)) continue
                  const pre = await this.capturePreimage(project.rootPath, subRel, cancelled, budget)
                  if (cancelled()) {
                    removeIfStillOwner()
                    return
                  }
                  if (pre) {
                    origin.dirtyPreimages.set(subRel, pre)
                  }
                }
                continue
              }
            }
            if (origin.dirty.has(relPath)) continue
            origin.dirty.add(relPath)
            if (this.baselines.hasPendingRecord(id, relPath)) continue

            const pre = await this.capturePreimage(project.rootPath, relPath, cancelled, budget)
            if (cancelled()) {
              removeIfStillOwner()
              return
            }
            if (pre) {
              origin.dirtyPreimages.set(relPath, pre)
            }
          } catch {
            /* Unreadable dirty files have no trustworthy preimage. */
          }
        }
      }
    } catch {
      /* Missing status is never proof of a clean start. */
    }

    if (!cancelled()) {
      this.origins.set(id, origin)
      linkOverlappingSiblings()
    } else {
      removeIfStillOwner()
    }
  }

  private getMatchingOrigin(id: string, turnToken?: string): TurnOrigin | null {
    const origin = this.origins.get(id)
    if (!origin) return null
    if (turnToken !== undefined && origin.turnToken !== turnToken) return null
    return origin
  }

  hasActiveTurnToken(id: string, turnToken: string): boolean {
    const origin = this.origins.get(id)
    if (origin && origin.turnToken === turnToken) return true
    return this.activeTokens.get(id) === turnToken
  }

  recordToolActivity(id: string, scope: ToolMutationScope, turnToken?: string): void {
    const origin = this.getMatchingOrigin(id, turnToken)
    if (!origin) return
    origin.sawToolActivity = true
    if (scope.kind === 'none') return
    if (scope.kind === 'broad') {
      origin.hasBroadWrite = true
      for (const sibId of origin.overlappingSiblings) {
        const sib = this.origins.get(sibId)
        if (sib) sib.broadWriteOverlap = true
      }
      return
    }
    for (const rawPath of scope.paths) {
      const normalized = normalizeToolPathForProject(origin.project.rootPath, rawPath)
      if (!normalized) continue
      const key = toPathMatchKey(normalized)
      origin.touchedPathKeys.add(key)
      origin.touchedRelPaths.set(key, normalized)
      for (const sibId of origin.overlappingSiblings) {
        const sib = this.origins.get(sibId)
        if (sib) sib.siblingTouchedPathKeys.add(key)
      }
    }
  }

  private propagateBroadOverlapToSiblings(origin: TurnOrigin): void {
    for (const sibId of origin.overlappingSiblings) {
      const sib = this.origins.get(sibId)
      if (sib) sib.broadWriteOverlap = true
    }
  }

  markInterrupted(id: string, turnToken?: string): void {
    const origin = this.getMatchingOrigin(id, turnToken)
    if (!origin) return
    origin.fallbackBroadAllowed = true
    this.propagateBroadOverlapToSiblings(origin)
  }

  private getDiscoveryScope(
    origin: TurnOrigin,
    _allowUnverifiedFallback = false
  ): 'none' | 'paths' | 'broad' | 'broad-overlap' {
    // Strictly prefer explicit protocol-reported file paths (Antigravity edit/write/delete/move
    // tools, Codex fileChange / turn/diff/updated / approved file patches) over whole-repo VCS scans.
    if (origin.touchedPathKeys.size > 0) {
      return 'paths'
    }
    if (origin.requireToolEvidence || origin.sawToolActivity) {
      return 'none'
    }
    // Legacy/mock adapters without tool activity signals keep broad discovery only when solo
    return origin.overlappingSiblings.size > 0 ? 'none' : 'broad'
  }

  private isTouchedPath(origin: TurnOrigin, relPath: string): boolean {
    return origin.touchedPathKeys.has(toPathMatchKey(relPath))
  }

  private isContestedPath(origin: TurnOrigin, relPath: string): boolean {
    return origin.siblingTouchedPathKeys.has(toPathMatchKey(relPath))
  }

  private writeTurnBaseline(
    id: string,
    origin: TurnOrigin,
    file: string,
    bytes: Buffer | null | undefined,
    opts?: {
      statusOverride?: Extract<DiffBaselineRecord['status'], 'modified' | 'added' | 'deleted'>
      forceReadOnly?: boolean
    }
  ): void {
    if (this.origins.get(id) !== origin) return
    const contested = this.isContestedPath(origin, file)
    const mustBeReadOnly = contested || Boolean(opts?.forceReadOnly)

    if (this.baselines.hasPendingRecord(id, file)) {
      const prev = origin.recordedInTurn.get(file)
      if (prev?.writable && mustBeReadOnly) {
        const downgradedStatus: Extract<DiffBaselineRecord['status'], 'modified' | 'added' | 'deleted'> =
          prev.status === 'deleted' ? 'deleted' : 'modified'
        this.baselines.writeBaselineBytes(id, file, null, downgradedStatus)
        origin.recordedInTurn.set(file, { writable: false, status: downgradedStatus })
      }
      return
    }

    const effectiveBytes = mustBeReadOnly ? undefined : bytes
    const status: Extract<DiffBaselineRecord['status'], 'modified' | 'added' | 'deleted'> =
      effectiveBytes === null
        ? 'added'
        : opts?.statusOverride === 'deleted'
          ? 'deleted'
          : 'modified'
    this.baselines.writeBaselineBytes(id, file, effectiveBytes ?? null, status)
    this.baselines.clearObservedDiskContent(id, file)
    origin.recordedInTurn.set(file, {
      writable: effectiveBytes !== undefined,
      status
    })
  }

  discover(id: string, opts?: TurnDiscoverOptions): void | Promise<void> {
    const origin = this.getMatchingOrigin(id, opts?.turnToken)
    if (!origin) {
      if (opts?.turnToken !== undefined) return undefined
      return this.discoverQueues.get(id)
    }
    if (opts?.allowUnverifiedFallback) {
      origin.fallbackBroadAllowed = true
      this.propagateBroadOverlapToSiblings(origin)
    }
    const scope = this.getDiscoveryScope(origin, Boolean(opts?.allowUnverifiedFallback))
    const prevQueue = this.discoverQueues.get(id)
    if (scope === 'none') return prevQueue
    if (!prevQueue && origin.project.vcsType === 'none' && origin.files.size <= 200) {
      const current = new Map<string, string>()
      const queue = [origin.project.rootPath]
      let truncated = false
      while (queue.length > 0 && !truncated) {
        const dir = queue.pop()!
        let entries: fs.Dirent[]
        try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { truncated = true; break }
        for (const entry of entries) {
          const absolute = path.join(dir, entry.name)
          if (SKIPPED_SCAN_DIRS.has(entry.name) || absolute === this.privateRoot) continue
          const rel = path.relative(origin.project.rootPath, absolute).split(path.sep).join('/')
          try {
            if (entry.isDirectory()) queue.push(absolute)
            else if (entry.isFile()) {
              if (current.size >= 250) { truncated = true; break }
              const stat = fs.statSync(absolute, { bigint: true })
              current.set(rel, `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`)
            }
          } catch { /* ignore */ }
        }
      }
      if (!truncated) {
        const recordNonVcs = (file: string, curExists: boolean) => {
          const touched = this.isTouchedPath(origin, file)
          const contested = this.isContestedPath(origin, file)
          if (scope === 'paths' && !touched) return
          if (!touched && contested) return
          const forceReadOnly = scope === 'broad-overlap' && !touched
          const pre = origin.dirtyPreimages.get(file)
          if (pre) {
            if (!curExists) {
              this.writeTurnBaseline(id, origin, file, pre.bytes, {
                statusOverride: 'deleted',
                forceReadOnly
              })
            } else if (!pre.exists) {
              this.writeTurnBaseline(id, origin, file, null, { forceReadOnly })
            } else {
              this.writeTurnBaseline(id, origin, file, pre.bytes, {
                statusOverride: 'modified',
                forceReadOnly
              })
            }
            return
          }
          this.writeTurnBaseline(id, origin, file, undefined, {
            statusOverride: curExists ? 'modified' : 'deleted',
            forceReadOnly
          })
        }
        this.baselines.runInTransaction(() => {
          for (const [file, stat] of current) {
            if (origin.files.get(file) !== stat) recordNonVcs(file, true)
          }
          for (const [file, stat] of origin.files) {
            if (stat !== 'special' && !current.has(file)) recordNonVcs(file, false)
          }
        })
        return
      }
    }

    const next = (prevQueue ?? Promise.resolve())
      .catch(() => {})
      .then(() => {
        if (this.origins.get(id) !== origin) return
        return this.discoverAsync(id, origin)
      })
      .finally(() => {
        if (this.discoverQueues.get(id) === next) {
          this.discoverQueues.delete(id)
        }
      })
    this.discoverQueues.set(id, next)
    return next
  }

  private async discoverAsync(id: string, origin: TurnOrigin): Promise<void> {
    const scope = this.getDiscoveryScope(origin)
    if (scope === 'none') return
    const { project } = origin
    const changed = new Set<string>()
    const pendingWrites: Array<{
      file: string
      bytes: Buffer | null | undefined
      statusOverride?: Extract<DiffBaselineRecord['status'], 'modified' | 'added' | 'deleted'>
      forceReadOnly?: boolean
    }> = []
    const record = (
      file: string,
      bytes: Buffer | null | undefined,
      statusOverride?: Extract<DiffBaselineRecord['status'], 'modified' | 'added' | 'deleted'>,
      forceReadOnly = false
    ) => {
      pendingWrites.push({ file, bytes, statusOverride, forceReadOnly })
    }
    const flushPendingWrites = () => {
      if (pendingWrites.length === 0 || this.origins.get(id) !== origin) return
      this.baselines.runInTransaction(() => {
        for (const item of pendingWrites) {
          this.writeTurnBaseline(id, origin, item.file, item.bytes, {
            statusOverride: item.statusOverride,
            forceReadOnly: item.forceReadOnly
          })
        }
      })
      pendingWrites.length = 0
    }

    try {
      if (project.vcsType === 'none') {
      if (scope === 'paths') {
        for (const file of origin.touchedRelPaths.values()) {
          if (this.origins.get(id) !== origin) return
          const contested = this.isContestedPath(origin, file)
          let absPath: string
          try {
            absPath = resolveProjectFile(project.rootPath, file).absPath
          } catch {
            continue
          }
          const curStat = fs.lstatSync(absPath, { throwIfNoEntry: false, bigint: true })
          const curExists = curStat?.isFile() === true
          if (curStat && !curExists) continue
          const prevStat = origin.files.get(file)
          const curFingerprint = curExists && curStat ? statFingerprint(curStat) : null
          if (curExists && prevStat === curFingerprint) continue
          if (!curExists && (!prevStat || prevStat === 'special')) continue
          const pre = origin.dirtyPreimages.get(file)
          if (pre) {
            if (!curExists) {
              record(file, pre.bytes, 'deleted', contested)
            } else if (!pre.exists) {
              record(file, null, 'added', contested)
            } else {
              record(file, pre.bytes, 'modified', contested)
            }
          } else {
            record(file, undefined, curExists ? 'modified' : 'deleted', contested)
          }
        }
        return
      }
      const current = await inventoryAsync(project, this.privateRoot, () => this.origins.get(id) !== origin)
      if (this.origins.get(id) !== origin) return
      for (const [file, stat] of current.files) {
        if (stat !== 'special' && origin.files.get(file) !== stat) changed.add(file)
      }
      if (current.complete) {
        for (const [file, stat] of origin.files) {
          if (stat !== 'special' && !current.files.has(file)) changed.add(file)
        }
      }
      for (const file of changed) {
        const currentScope = this.getDiscoveryScope(origin)
        if (currentScope === 'none') return
        const touched = this.isTouchedPath(origin, file)
        const contested = this.isContestedPath(origin, file)
        if (currentScope === 'paths' && !touched) continue
        if (!touched && contested) continue
        const forceReadOnly = currentScope === 'broad-overlap' && !touched
        const curExists = current.files.has(file)
        const pre = origin.dirtyPreimages.get(file)
        if (pre) {
          if (!curExists) {
            record(file, pre.bytes, 'deleted', forceReadOnly)
          } else if (!pre.exists) {
            record(file, null, 'added', forceReadOnly)
          } else {
            record(file, pre.bytes, 'modified', forceReadOnly)
          }
        } else {
          record(file, undefined, curExists ? 'modified' : 'deleted', forceReadOnly)
        }
      }
      return
    }

    let changes: VcsFileStatus[] = []
    const fixedHead =
      origin.head && origin.head === (await this.vcs.gitHead(project.rootPath)) ? origin.head : null
    let statusAvailable = false
    try {
      changes = await this.vcs.getStatus(project.rootPath, project.vcsType)
      statusAvailable = true
    } catch {
      /* Status failure prevents trustworthy attribution */
    }

    const statusByPath = new Map<string, VcsFileStatus>()
    const svnUnversionedDirs: string[] = []
    const svnUnversionedDiscovered = new Set<string>()
    const unversionedBudget = { count: 0 }

    if (scope === 'paths') {
      // Strictly limit candidates to protocol-reported paths so unrelated workspace edits
      // (external IDE edits, build artifacts, other sessions) can never be swept into Review.
      for (const change of changes) {
        try {
          const { absPath, relPath } = resolveProjectFile(project.rootPath, change.relPath)
          statusByPath.set(relPath, change)
          if (project.vcsType === 'svn' && change.status === 'untracked') {
            const stat = fs.lstatSync(absPath, { throwIfNoEntry: false })
            if (stat?.isDirectory()) {
              svnUnversionedDirs.push(relPath)
            }
          }
        } catch {
          /* outside workspace / special path */
        }
      }
      const dirPrefixes = svnUnversionedDirs.map((dir) => `${toPathMatchKey(dir)}/`)
      for (const [key, touchedRel] of origin.touchedRelPaths) {
        try {
          const { absPath, relPath } = resolveProjectFile(project.rootPath, touchedRel)
          const stat = fs.lstatSync(absPath, { throwIfNoEntry: false })
          if (!stat || stat.isFile()) {
            changed.add(relPath)
            if (
              project.vcsType === 'svn' &&
              stat?.isFile() &&
              dirPrefixes.some((prefix) => key.startsWith(prefix))
            ) {
              svnUnversionedDiscovered.add(relPath)
            }
          }
        } catch {
          /* outside workspace / special path */
        }
      }
    } else {
      if (!statusAvailable && origin.files.size > 0) {
        const current = await inventoryAsync(project, this.privateRoot, () => this.origins.get(id) !== origin)
        for (const [file, stat] of current.files) {
          if (stat !== 'special' && origin.files.get(file) !== stat) changed.add(file)
        }
        for (const [file, stat] of origin.files) {
          if (stat !== 'special' && !current.files.has(file)) changed.add(file)
        }
      }
      for (const change of changes) {
        for (const file of [change.relPath, change.origPath]) {
          if (!file) continue
          try {
            const { absPath, relPath } = resolveProjectFile(project.rootPath, file)
            if (file === change.relPath) statusByPath.set(relPath, change)
            const stat = fs.lstatSync(absPath, { throwIfNoEntry: false })
            if (
              project.vcsType === 'svn' &&
              change.status === 'untracked' &&
              file === change.relPath &&
              stat?.isDirectory()
            ) {
              svnUnversionedDirs.push(relPath)
              const scan = await collectFilesUnderDirAsync(
                project.rootPath,
                relPath,
                this.privateRoot,
                () => this.origins.get(id) !== origin,
                unversionedBudget
              )
              for (const subRel of scan.files) {
                svnUnversionedDiscovered.add(subRel)
                changed.add(subRel)
              }
            } else if (!stat || stat.isFile()) {
              changed.add(relPath)
            }
          } catch {
            /* outside workspace / special path */
          }
        }
      }

      if (project.vcsType === 'svn' && statusAvailable) {
        for (const prevUnversioned of origin.svnUnversionedFiles) {
          if (!svnUnversionedDiscovered.has(prevUnversioned)) {
            changed.add(prevUnversioned)
          }
        }
      }
    }

    for (const file of changed) {
      if (this.origins.get(id) !== origin) return
      const currentScope = this.getDiscoveryScope(origin)
      if (currentScope === 'none') return
      const touched = this.isTouchedPath(origin, file)
      const contested = this.isContestedPath(origin, file)
      if (currentScope === 'paths' && !touched) continue
      if (!touched && contested) continue
      const forceReadOnly = currentScope === 'broad-overlap' && !touched

      if (this.baselines.hasPendingRecord(id, file)) {
        const prev = origin.recordedInTurn.get(file)
        if (prev?.writable && (contested || forceReadOnly)) {
          record(file, undefined, prev.status, true)
        }
        continue
      }

      let absPath: string
      try {
        absPath = resolveProjectFile(project.rootPath, file).absPath
      } catch {
        continue
      }
      const curStat = fs.lstatSync(absPath, { throwIfNoEntry: false, bigint: true })
      const curExists = curStat?.isFile() === true
      if (curStat && !curExists) continue

      const diskMatchesBytes = async (expected: Buffer): Promise<boolean> => {
        if (!curExists || !curStat || Number(curStat.size) !== expected.length) return false
        try {
          const curBytes = await fs.promises.readFile(absPath)
          return curBytes.equals(expected)
        } catch {
          return false
        }
      }

      if (!origin.reliableStatus) {
        if (currentScope !== 'paths') continue
        if (fixedHead) {
          const headBytes = await this.vcs.gitOrigin(project.rootPath, file, fixedHead)
          if (headBytes && (await diskMatchesBytes(headBytes))) continue
          if (headBytes === null && !curExists) continue
        }
        record(file, undefined, curExists ? 'modified' : 'deleted', true)
        continue
      }

      if (origin.dirty.has(file)) {
        const pre = origin.dirtyPreimages.get(file)
        if (!pre) continue
        if (!pre.exists && !curExists) continue
        if (pre.exists && curExists && curStat && pre.statKey === statFingerprint(curStat)) {
          continue
        }
        if (pre.exists && curExists && pre.sha256 !== null) {
          try {
            const curBytes = await fs.promises.readFile(absPath)
            if (this.origins.get(id) !== origin) return
            if (sha256(curBytes) === pre.sha256) continue
          } catch {
            // File disappeared or became unreadable during check; fall through to record
          }
        }
        if (!curExists) {
          record(file, pre.bytes, 'deleted', forceReadOnly)
        } else if (!pre.exists) {
          record(file, null, 'added', forceReadOnly)
        } else {
          record(file, pre.bytes, 'modified', forceReadOnly)
        }
        continue
      }

      if (fixedHead) {
        const bytes = await this.vcs.gitOrigin(project.rootPath, file, fixedHead)
        const entry = statusByPath.get(file)
        if (bytes === null) {
          if (!curExists) continue
          // Confirmed newly created file only if untracked/added and not previously dirty
          const confirmedNew = entry?.status === 'untracked' || entry?.status === 'added'
          record(file, confirmedNew && origin.complete ? null : undefined, undefined, forceReadOnly)
        } else if (bytes !== undefined) {
          if (await diskMatchesBytes(bytes)) continue
          record(file, bytes, curExists ? 'modified' : 'deleted', forceReadOnly)
        } else {
          record(file, undefined, curExists ? 'modified' : 'deleted', forceReadOnly)
        }
      } else if (project.vcsType === 'svn') {
        const entry = statusByPath.get(file)
        const isUnversionedTreeFile = svnUnversionedDiscovered.has(file)
        if (entry?.status === 'untracked' || entry?.status === 'added' || isUnversionedTreeFile) {
          if (!curExists) continue
          const base = await this.vcs.getFileBaseContent(project.rootPath, file, 'BASE', 'svn')
          if (base !== null && (await diskMatchesBytes(base))) continue
          const safeNew =
            base === null &&
            origin.complete &&
            (!isUnversionedTreeFile || origin.svnUnversionedComplete)
          record(file, safeNew ? null : undefined, undefined, forceReadOnly)
        } else {
          const bytes = await this.vcs.getFileBaseContent(project.rootPath, file, 'BASE', 'svn')
          if (bytes !== null && (await diskMatchesBytes(bytes))) continue
          record(file, bytes ?? undefined, curExists ? 'modified' : 'deleted', forceReadOnly)
        }
      } else {
        if (origin.head) {
          const origBytes = await this.vcs.gitOrigin(project.rootPath, file, origin.head)
          if (origBytes && (await diskMatchesBytes(origBytes))) continue
          if (origBytes === null && !curExists) continue
        }
        record(file, undefined, curExists ? 'modified' : 'deleted', forceReadOnly)
      }
    }
    } finally {
      flushPendingWrites()
    }
  }

  end(id: string, turnToken?: string): void {
    const origin = this.origins.get(id)
    if (turnToken !== undefined) {
      if (origin) {
        if (origin.turnToken !== turnToken) return
      } else if (this.activeTokens.get(id) !== turnToken) {
        return
      }
    }
    if (origin) {
      this.removeActive(origin.project.id, id)
    } else {
      for (const [projId, set] of this.activeSessionsByProject.entries()) {
        if (set.delete(id) && set.size === 0) this.activeSessionsByProject.delete(projId)
      }
    }
    if (turnToken === undefined || this.activeTokens.get(id) === turnToken) {
      this.activeTokens.delete(id)
    }
    this.origins.delete(id)
    this.discoverQueues.delete(id)
  }

  dispose(): void {
    this.origins.clear()
    this.activeTokens.clear()
    this.activeSessionsByProject.clear()
    this.discoverQueues.clear()
  }

  private removeActive(projectId: string, sessionId: string): void {
    const set = this.activeSessionsByProject.get(projectId)
    if (!set) return
    set.delete(sessionId)
    if (set.size === 0) this.activeSessionsByProject.delete(projectId)
  }
}
