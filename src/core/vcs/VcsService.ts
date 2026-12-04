import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type {
  VcsBlameLine,
  VcsCommit,
  VcsDiscardResult,
  VcsFileDiff,
  VcsFileStatus,
  VcsKind
} from '@shared/types'
import type { SettingsStore } from '../config/SettingsStore'
import { normalizeRelPath, resolveSafeProjectPath } from '../files/FileTreeService'
import type { PatchbayPaths } from '../paths'
import { GitProvider, isGitRepo } from './GitProvider'
import { SvnProvider, isSvnRepo } from './SvnProvider'
import type { IVcsProvider } from './types'

export class VcsService {
  private readonly git: GitProvider
  private readonly svn: SvnProvider

  constructor(
    private readonly paths: PatchbayPaths,
    private readonly settings: SettingsStore,
    gitProvider?: GitProvider,
    svnProvider?: SvnProvider
  ) {
    this.git = gitProvider ?? new GitProvider()
    this.svn = svnProvider ?? new SvnProvider(() => this.settings.get().svnPath || 'svn')
  }

  detectKind(repoPath: string): VcsKind {
    if (isGitRepo(repoPath)) return 'git'
    if (isSvnRepo(repoPath)) return 'svn'
    return 'none'
  }

  getProvider(repoPath: string, hint?: VcsKind): IVcsProvider | null {
    const kind = hint && hint !== 'none' ? hint : this.detectKind(repoPath)
    if (kind === 'git') return this.git
    if (kind === 'svn') return this.svn
    return null
  }

  async getStatus(repoPath: string, hint?: VcsKind): Promise<VcsFileStatus[]> {
    const provider = this.getProvider(repoPath, hint)
    if (!provider) return []
    return provider.getStatus(repoPath)
  }

  async getFileBaseContent(
    repoPath: string,
    relPath: string,
    rev?: string,
    hint?: VcsKind
  ): Promise<Buffer | null> {
    const provider = this.getProvider(repoPath, hint)
    if (!provider) return null
    return provider.getFileBaseContent(repoPath, relPath, rev)
  }

  async getLog(
    repoPath: string,
    opts: { limit: number; filePath?: string; offset?: number },
    hint?: VcsKind
  ): Promise<VcsCommit[]> {
    const provider = this.getProvider(repoPath, hint)
    if (!provider) return []
    return provider.getLog(repoPath, opts)
  }

  async getCommitDiff(repoPath: string, rev: string, hint?: VcsKind): Promise<VcsFileDiff[]> {
    const provider = this.getProvider(repoPath, hint)
    if (!provider) return []
    return provider.getCommitDiff(repoPath, rev)
  }

  async getBlame(repoPath: string, relPath: string, hint?: VcsKind): Promise<VcsBlameLine[]> {
    const provider = this.getProvider(repoPath, hint)
    if (!provider) return []
    return provider.getBlame(repoPath, relPath)
  }

  /**
   * Invariant #8: Every Discard / Revert MUST first back up the file to Patchbay's private trash/
   * directory (never in the user repo!) so the user can Undo.
   */
  async safeRevertFiles(
    repoPath: string,
    relPaths: string[],
    sessionId?: string | null,
    hint?: VcsKind
  ): Promise<VcsDiscardResult[]> {
    const provider = this.getProvider(repoPath, hint)
    if (!provider) {
      throw new Error('Current project is not a Git or SVN repository')
    }

    const trashDir = sessionId
      ? (this.paths.ensureSessionDirs(sessionId), this.paths.sessionTrashDir(sessionId))
      : path.join(this.paths.sessionsDir, '_vcs_trash')
    fs.mkdirSync(trashDir, { recursive: true })

    const results: VcsDiscardResult[] = []
    for (const rawRel of relPaths) {
      const normalized = normalizeRelPath(rawRel)
      const absPath = resolveSafeProjectPath(repoPath, normalized)
      if (fs.existsSync(absPath) && fs.statSync(absPath).isDirectory()) {
        throw new Error(`安全护栏拒绝直接 Discard 目录：${normalized}`)
      }

      let trashPath: string | null = null
      if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
        const hash = crypto.createHash('sha1').update(normalized).digest('hex').slice(0, 10)
        const baseName = path.basename(normalized).replace(/[\\/:*?"<>|]/g, '_')
        trashPath = path.join(trashDir, `${Date.now()}-${hash}-${baseName}`)
        fs.copyFileSync(absPath, trashPath)
      }

      await provider.revertFile(repoPath, normalized)
      results.push({
        backupId: crypto.randomUUID(),
        relPath: normalized,
        trashPath,
        restored: true
      })
    }
    return results
  }

  restoreFromTrash(repoPath: string, relPath: string, trashPath: string): void {
    const resolvedTrash = path.resolve(trashPath)
    if (!fs.existsSync(resolvedTrash) || !fs.statSync(resolvedTrash).isFile()) {
      throw new Error('Trash backup file not found')
    }
    const realSessionsDir = fs.realpathSync(this.paths.sessionsDir)
    const realTrash = fs.realpathSync(resolvedTrash)
    const relToSessions = path.relative(realSessionsDir, realTrash).replace(/\\/g, '/')
    const parts = relToSessions.split('/')
    const isInsideAllowedTrash =
      !relToSessions.startsWith('..') &&
      !path.isAbsolute(relToSessions) &&
      ((parts.length === 2 && parts[0] === '_vcs_trash') ||
        (parts.length === 3 && parts[1] === 'trash'))

    if (!isInsideAllowedTrash) {
      throw new Error('Trash backup path is outside allowed Patchbay trash directories')
    }

    const targetAbs = resolveSafeProjectPath(repoPath, relPath)
    fs.mkdirSync(path.dirname(targetAbs), { recursive: true })
    fs.copyFileSync(realTrash, targetAbs)
  }

  async commit(
    repoPath: string,
    relPaths: string[],
    message: string,
    hint?: VcsKind
  ): Promise<string> {
    const provider = this.getProvider(repoPath, hint)
    if (!provider) {
      throw new Error('Current project is not a Git or SVN repository')
    }
    return provider.commit(repoPath, relPaths, message)
  }
}
