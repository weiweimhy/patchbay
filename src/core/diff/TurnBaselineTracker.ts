import fs from 'node:fs'
import path from 'node:path'
import type { Project, VcsFileStatus } from '@shared/types'
import type { BaselineManager } from './BaselineManager'
import type { VcsService } from '../vcs/VcsService'
import { resolveProjectFile } from '../files/FileTreeService'

interface TurnOrigin {
  project: Project
  files: Map<string, string>
  complete: boolean
  dirty: Set<string>
  head: string | null
  reliableStatus: boolean
  overlapped: boolean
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

export class TurnBaselineTracker {
  private readonly origins = new Map<string, TurnOrigin>()
  private readonly activeSessionsByProject = new Map<string, Set<string>>()

  constructor(
    private readonly vcs: VcsService,
    private readonly baselines: BaselineManager,
    private readonly privateRoot: string
  ) {}

  async begin(id: string, project: Project, cancelled: () => boolean): Promise<void> {
    let activeSet = this.activeSessionsByProject.get(project.id)
    if (!activeSet) {
      activeSet = new Set()
      this.activeSessionsByProject.set(project.id, activeSet)
    }

    // R2-04: Detect concurrent sessions on the same project so neither claims ambiguous writes as revertible
    const hasConcurrent = [...activeSet].some((otherId) => otherId !== id)
    if (hasConcurrent) {
      for (const otherId of activeSet) {
        const otherOrigin = this.origins.get(otherId)
        if (otherOrigin) otherOrigin.overlapped = true
      }
    }
    activeSet.add(id)

    const origin: TurnOrigin = {
      project,
      files: new Map(),
      complete: false,
      dirty: new Set(),
      head: null,
      reliableStatus: false,
      overlapped: hasConcurrent
    }

    if (project.vcsType === 'none') {
      const scan = await inventoryAsync(project, this.privateRoot, cancelled)
      origin.files = scan.files
      origin.complete = scan.complete
      if (!cancelled()) this.origins.set(id, origin)
      else this.removeActive(project.id, id)
      return
    }

    try {
      origin.head = project.vcsType === 'git' ? await this.vcs.gitHead(project.rootPath) : null
      if (cancelled()) {
        this.removeActive(project.id, id)
        return
      }
      const changes = await this.vcs.getStatus(project.rootPath, project.vcsType)
      if (cancelled()) {
        this.removeActive(project.id, id)
        return
      }
      origin.reliableStatus = true
      origin.complete = true
      for (const change of changes) {
        for (const file of [change.relPath, change.origPath]) {
          if (!file) continue
          origin.dirty.add(file)
          try {
            const { absPath } = resolveProjectFile(project.rootPath, file)
            const stat = fs.lstatSync(absPath, { throwIfNoEntry: false })
            if (!stat || stat.isFile()) {
              this.baselines.captureIfMissing(id, project.rootPath, file)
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
    } else {
      this.removeActive(project.id, id)
    }
  }

  discover(id: string): void | Promise<void> {
    const origin = this.origins.get(id)
    if (!origin) return
    if (origin.project.vcsType === 'none' && origin.files.size <= 200) {
      const record = (file: string, bytes: Buffer | null | undefined) => {
        if (this.origins.get(id) !== origin || this.baselines.hasRecord(id, file)) return
        this.baselines.writeBaselineBytes(id, file, bytes ?? null, bytes === null ? 'added' : 'modified')
      }
      const current = new Map<string, string>()
      const queue = [origin.project.rootPath]
      let truncated = false
      while (queue.length > 0 && !truncated) {
        const dir = queue.pop()!
        let entries: fs.Dirent[]
        try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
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
        for (const [file, stat] of current) {
          if (origin.files.get(file) !== stat) record(file, undefined)
        }
        for (const [file, stat] of origin.files) {
          if (stat !== 'special' && !current.has(file)) record(file, undefined)
        }
        return
      }
    }
    return this.discoverAsync(id, origin)
  }

  private async discoverAsync(id: string, origin: TurnOrigin): Promise<void> {
    const { project } = origin
    const changed = new Set<string>()
    const record = (file: string, bytes: Buffer | null | undefined) => {
      if (this.origins.get(id) !== origin || this.baselines.hasRecord(id, file)) return
      this.baselines.writeBaselineBytes(id, file, bytes ?? null, bytes === null ? 'added' : 'modified')
    }

    if (project.vcsType === 'none') {
      const current = await inventoryAsync(project, this.privateRoot, () => this.origins.get(id) !== origin)
      for (const [file, stat] of current.files) {
        if (stat !== 'special' && origin.files.get(file) !== stat) changed.add(file)
      }
      for (const [file, stat] of origin.files) {
        if (stat !== 'special' && !current.files.has(file)) changed.add(file)
      }
      for (const file of changed) record(file, undefined)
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

    if (!statusAvailable && origin.files.size > 0) {
      const current = await inventoryAsync(project, this.privateRoot, () => this.origins.get(id) !== origin)
      for (const [file, stat] of current.files) {
        if (stat !== 'special' && origin.files.get(file) !== stat) changed.add(file)
      }
      for (const [file, stat] of origin.files) {
        if (stat !== 'special' && !current.files.has(file)) changed.add(file)
      }
    }

    const statusByPath = new Map<string, VcsFileStatus>()
    for (const change of changes) {
      statusByPath.set(change.relPath, change)
      for (const file of [change.relPath, change.origPath]) {
        if (!file) continue
        try {
          const { absPath, relPath } = resolveProjectFile(project.rootPath, file)
          const stat = fs.lstatSync(absPath, { throwIfNoEntry: false })
          if (!stat || stat.isFile()) changed.add(relPath)
        } catch {
          /* outside workspace / special path */
        }
      }
    }

    for (const file of changed) {
      if (this.origins.get(id) !== origin || this.baselines.hasRecord(id, file)) continue
      // R2-04: Never attribute project-wide changes to a writable baseline while sibling sessions overlapped
      if (origin.overlapped) continue
      if (!origin.reliableStatus || origin.dirty.has(file)) {
        record(file, undefined)
        continue
      }

      if (fixedHead) {
        const bytes = await this.vcs.gitOrigin(project.rootPath, file, fixedHead)
        const entry = statusByPath.get(file)
        if (bytes === null) {
          // Confirmed newly created file only if untracked/added and not previously dirty
          const confirmedNew = entry?.status === 'untracked' || entry?.status === 'added'
          record(file, confirmedNew && origin.complete ? null : undefined)
        } else {
          record(file, bytes)
        }
      } else if (project.vcsType === 'svn') {
        const entry = statusByPath.get(file)
        if (entry?.status === 'untracked' || entry?.status === 'added') {
          const base = await this.vcs.getFileBaseContent(project.rootPath, file, 'BASE', 'svn')
          record(file, base === null ? null : undefined)
        } else {
          const bytes = await this.vcs.getFileBaseContent(project.rootPath, file, 'BASE', 'svn')
          record(file, bytes ?? undefined)
        }
      } else {
        record(file, undefined)
      }
    }
  }

  end(id: string): void {
    const origin = this.origins.get(id)
    if (origin) {
      this.removeActive(origin.project.id, id)
    } else {
      for (const [projId, set] of this.activeSessionsByProject.entries()) {
        if (set.delete(id) && set.size === 0) this.activeSessionsByProject.delete(projId)
      }
    }
    this.origins.delete(id)
  }

  private removeActive(projectId: string, sessionId: string): void {
    const set = this.activeSessionsByProject.get(projectId)
    if (!set) return
    set.delete(sessionId)
    if (set.size === 0) this.activeSessionsByProject.delete(projectId)
  }
}
