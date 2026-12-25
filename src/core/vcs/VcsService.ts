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
import {
  inspectExactDiskPathCase,
  resolveProjectFile,
  resolveSafeProjectPath,
  trashBaseName
} from '../files/FileTreeService'
import type { PatchbayPaths } from '../paths'
import { WorkspaceFileLock } from '../utils/WorkspaceFileLock'
import { GitProvider, isGitRepo } from './GitProvider'
import { SvnProvider, isSvnRepo } from './SvnProvider'
import type { IVcsProvider } from './types'

interface DiscardMetadata {
  repo: string
  rel: string
  existed: boolean
  indexMode?: string | null
  afterIndex?: string
  afterDiskSha256: string | null
}

// Match promises.realpath used at Discard, including Windows 8.3 paths.
// Compare filesystem-resolved names, not lowercased strings (case-sensitive directories exist).
function isSameRepoPath(recordedRepo: string, currentRepoPath: string): boolean {
  if (!path.isAbsolute(recordedRepo)) return false
  try {
    const current = fs.realpathSync.native(currentRepoPath)
    return recordedRepo === current || fs.realpathSync.native(recordedRepo) === current
  } catch {
    return false
  }
}

function fingerprint(file: string): string {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return 'MISSING'
  if (stat.isSymbolicLink()) return 'SYMLINK:' + fs.readlinkSync(file)
  if (!stat.isFile()) return 'NON_FILE'
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

async function fingerprintAsync(file: string): Promise<string> {
  const stat = await fs.promises.lstat(file).catch(() => undefined)
  if (!stat) return 'MISSING'
  if (stat.isSymbolicLink()) return 'SYMLINK:' + (await fs.promises.readlink(file))
  if (!stat.isFile()) return 'NON_FILE'
  return crypto.createHash('sha256').update(await fs.promises.readFile(file)).digest('hex')
}

export class VcsService {
  private readonly git: GitProvider
  private readonly svn: SvnProvider
  private readonly fileLock: WorkspaceFileLock

  constructor(
    private readonly paths: PatchbayPaths,
    private readonly settings: SettingsStore,
    gitProvider?: GitProvider,
    svnProvider?: SvnProvider,
    fileLock?: WorkspaceFileLock
  ) {
    this.git = gitProvider ?? new GitProvider()
    this.svn = svnProvider ?? new SvnProvider(() => this.settings.get().svnPath || 'svn')
    this.fileLock = fileLock ?? new WorkspaceFileLock()
  }

  detectKind(repoPath: string): VcsKind {
    if (isGitRepo(repoPath)) return 'git'
    if (isSvnRepo(repoPath)) return 'svn'
    return 'none'
  }

  getProvider(repoPath: string, hint?: VcsKind): IVcsProvider | null {
    if (hint === 'none') return null
    const kind = hint ?? this.detectKind(repoPath)
    if (kind === 'git') return this.git
    if (kind === 'svn') return this.svn
    return null
  }

  gitHead(root: string) { return this.git.head(root) }
  gitOrigin(root: string, rel: string, rev: string) { return this.git.readOrigin(root, rel, rev) }
  async baseSize(root: string, rel: string, hint?: VcsKind): Promise<number | null> {
    const provider = this.getProvider(root, hint)
    if (provider === this.git) return this.git.blobSize(root, rel)
    if (provider === this.svn) return this.svn.baseSize(root, rel)
    return null
  }

  async getStatus(repoPath: string, hint?: VcsKind): Promise<VcsFileStatus[]> {
    const provider = this.getProvider(repoPath, hint)
    if (!provider) return []
    return provider.getStatus(repoPath)
  }

  async getBranch(repoPath: string, hint?: VcsKind): Promise<string | null> {
    const provider = this.getProvider(repoPath, hint)
    if (provider === this.git) return this.git.getBranch(repoPath)
    if (provider === this.svn) return this.svn.getBranch(repoPath)
    return null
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

    const normalizedTargets = [...new Set(relPaths.map((raw) => resolveProjectFile(repoPath, raw).relPath))]
    return this.fileLock.withFilesLock(repoPath, normalizedTargets, async () => {
      const trashDir = sessionId
        ? this.paths.sessionTrashDir(sessionId)
        : path.join(this.paths.sessionsDir, '_vcs_trash')
      resolveSafeProjectPath(this.paths.sessionsDir, trashDir)
      await fs.promises.mkdir(trashDir, { recursive: true })
      const statuses = await provider.getStatus(repoPath)
      const prepared = []
      const seen = new Set<string>()
      const realRepoPath = await fs.promises.realpath(repoPath)
      for (const rawRel of relPaths) {
        const { absPath, relPath } = resolveProjectFile(repoPath, rawRel)
        if (seen.has(relPath)) continue
        seen.add(relPath)
        const stat = await fs.promises.lstat(absPath).catch(() => undefined)
        if (stat && !stat.isFile()) throw new Error(`安全护栏拒绝 Discard 目录或链接：${relPath}`)
        const caseCheck = inspectExactDiskPathCase(repoPath, relPath)
        if (caseCheck.caseMismatch) {
          throw new Error(
            `检测到磁盘路径大小写变更（目标「${relPath}」，磁盘实际为「${caseCheck.actualRelPath}」），已阻止安全 Discard 以防误删仅改大小写的同名文件。`
          )
        }
        const entry = statuses.find(s => s.relPath === relPath)
        if (!entry || entry.discardBlocked || entry.origPath || entry.status === 'conflicted') {
          throw new Error(`无法确认状态或无损恢复此项，已停止 Discard：${relPath}`)
        }
        const isRealGit = provider.kind === 'git' && isGitRepo(repoPath)
        if (isRealGit && entry.status !== 'untracked') {
          const headMode = await this.git.headEntryMode(repoPath, relPath)
          if (headMode && headMode !== '100644' && headMode !== '100755') {
            throw new Error(`HEAD 中该路径为符号链接或特殊条目（${headMode}），无法无损回撤：${relPath}`)
          }
        }
        const backupId = crypto.randomUUID()
        const trashPath = path.join(trashDir, `${backupId.replaceAll('-', '').slice(0, 16)}-${trashBaseName(relPath)}`)
        const meta: DiscardMetadata = { repo: realRepoPath, rel: relPath, existed: !!stat, afterDiskSha256: null }
        if (stat) await fs.promises.copyFile(absPath, trashPath, fs.constants.COPYFILE_EXCL)
        else await fs.promises.writeFile(trashPath, JSON.stringify({ existed: false }), { flag: 'wx' })
        const beforeIndex = isRealGit ? await this.git.indexSignature(repoPath, relPath) : undefined
        if (isRealGit && entry.staged) meta.indexMode = await this.git.backupIndex(repoPath, relPath, trashPath + '.index')
        await fs.promises.writeFile(trashPath + '.meta.json', JSON.stringify(meta), { flag: 'wx' })
        prepared.push({ absPath, meta, staged: Boolean(entry.staged), isRealGit, beforeIndex, result: { relPath, trashPath, backupId, restored: true } })
      }
      const attempted: typeof prepared = []
      try {
        for (const item of prepared) {
          const { relPath, trashPath } = item.result
          if ((await fingerprintAsync(item.absPath)) !== (item.meta.existed ? await fingerprintAsync(trashPath) : 'MISSING')) {
            throw new Error(`备份后文件已变化：${relPath}`)
          }
          if (item.isRealGit && item.beforeIndex !== undefined) {
            const curIndex = await this.git.indexSignature(repoPath, relPath)
            if (curIndex !== item.beforeIndex) {
              throw new Error(`备份后暂存区已变化，已停止 Discard：${relPath}`)
            }
          }
          attempted.push(item)
          try {
            if (provider === this.git && item.isRealGit && !item.staged) {
              await this.git.revertFile(repoPath, relPath, { worktreeOnly: true })
            } else {
              await provider.revertFile(repoPath, relPath)
            }
          } finally {
            try {
              item.meta.afterDiskSha256 = await fingerprintAsync(item.absPath)
              await fs.promises.writeFile(trashPath + '.meta.json', JSON.stringify(item.meta))
            } catch {
              // Do not mask the primary revertFile error if disk/metadata is transiently locked
            }
            if (item.meta.indexMode !== undefined && typeof item.meta.afterDiskSha256 === 'string') {
              try {
                item.meta.afterIndex = await this.git.indexSignature(repoPath, relPath)
                await fs.promises.writeFile(trashPath + '.meta.json', JSON.stringify(item.meta))
              } catch {
                // Keep valid afterDiskSha256 metadata on disk even if git index is transiently locked
              }
            }
          }
        }
        return prepared.map(item => item.result)
      } catch (err) {
        const backups: VcsDiscardResult[] = []
        for (const { result } of attempted.reverse()) {
          try { await this.restoreFromTrash(repoPath, result.relPath, result.trashPath, { skipLock: true }) }
          catch { backups.push(result) }
        }
        throw Object.assign(new Error(`${String(err)}；${backups.length ? '部分回滚失败，仍可 Undo：' + backups.map(b => b.relPath).join('、') : '已全部回滚'}`), { backups })
      }
    })
  }

  restoreFromTrash(
    repoPath: string,
    relPath: string,
    trashPath: string,
    opts?: { skipLock?: boolean }
  ): void | Promise<void> {
    const resolvedTrash = path.resolve(trashPath)
    if (!fs.existsSync(resolvedTrash) || !fs.statSync(resolvedTrash).isFile()) {
      throw new Error('Trash backup file not found')
    }
    const realSessionsDir = fs.realpathSync.native(this.paths.sessionsDir)
    const realTrash = fs.realpathSync.native(resolvedTrash)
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

    const { absPath: targetAbs, relPath: rel } = resolveProjectFile(repoPath, relPath)
    const assertExactCase = () => {
      const caseCheck = inspectExactDiskPathCase(repoPath, rel)
      if (caseCheck.caseMismatch) {
        throw new Error(
          `检测到磁盘路径大小写变更（目标「${rel}」，磁盘实际为「${caseCheck.actualRelPath}」），已阻止 Undo 恢复以防 Windows 大小写不敏感文件系统误删或覆盖同名文件。`
        )
      }
    }
    assertExactCase()
    const manifest = realTrash + '.meta.json'
    if (!fs.existsSync(manifest) || /\.(meta\.json|index)$/.test(realTrash)) {
      throw new Error('缺少有效回收元数据，已拒绝恢复。')
    }
    resolveSafeProjectPath(path.dirname(realTrash), manifest)
    const rawMeta: unknown = JSON.parse(fs.readFileSync(manifest, 'utf8'))
    if (
      !rawMeta ||
      typeof rawMeta !== 'object' ||
      Array.isArray(rawMeta) ||
      typeof (rawMeta as DiscardMetadata).repo !== 'string' ||
      typeof (rawMeta as DiscardMetadata).rel !== 'string' ||
      typeof (rawMeta as DiscardMetadata).existed !== 'boolean' ||
      typeof (rawMeta as DiscardMetadata).afterDiskSha256 !== 'string'
    ) {
      throw new Error('回收元数据格式无效，已拒绝恢复。')
    }
    const meta = rawMeta as DiscardMetadata
    if (!isSameRepoPath(meta.repo, repoPath) || meta.rel !== rel) throw new Error('回收备份不属于此项目文件')

    const checkDiskSync = () => {
      if (fingerprint(targetAbs) !== meta.afterDiskSha256) {
        throw new Error('Discard 后磁盘文件已改变，拒绝覆盖外部编辑。')
      }
    }
    // Fail fast synchronously if disk already diverged before awaiting lock/git index work
    checkDiskSync()

    const runRestore = async (): Promise<void> => {
      const restoreDisk = async (existed: boolean) => {
        assertExactCase()
        const targetStat = await fs.promises.lstat(targetAbs).catch(() => undefined)
        if (targetStat?.isSymbolicLink()) {
          await fs.promises.unlink(targetAbs)
        } else if (targetStat && !targetStat.isFile()) {
          throw new Error('目标路径不是普通文件，拒绝覆盖。')
        }
        if (!existed) {
          await fs.promises.rm(targetAbs, { force: true })
          return
        }
        await fs.promises.mkdir(path.dirname(targetAbs), { recursive: true })
        await fs.promises.copyFile(realTrash, targetAbs)
      }
      checkDiskSync()
      if (meta.indexMode !== undefined) {
        const index = resolveSafeProjectPath(path.dirname(realTrash), realTrash + '.index')
        const mode = meta.indexMode
        const signature = await this.git.indexSignature(repoPath, rel)
        if (meta.afterIndex !== undefined && signature !== meta.afterIndex) throw new Error('Discard 后暂存区已改变，拒绝覆盖外部编辑。')
        checkDiskSync()
        await this.git.restoreIndex(repoPath, rel, index, mode)
        checkDiskSync()
        await restoreDisk(meta.existed)
        return
      }
      await restoreDisk(meta.existed)
    }

    if (opts?.skipLock) {
      return runRestore()
    }
    return this.fileLock.withFileLock(repoPath, rel, runRestore)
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
