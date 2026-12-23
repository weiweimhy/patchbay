import fs from 'node:fs'
import path from 'node:path'
import { normalizeRelPath } from '../files/FileTreeService'

/**
 * Coordinates per-file async mutations across DiffService, VcsService, and turn helpers
 * within a workspace so concurrent hunk/revert/undo/discard operations serialize cleanly
 * without deadlocking on multi-file batches.
 */
export class WorkspaceFileLock {
  private readonly locks = new Map<string, Promise<void>>()
  private readonly realRootCache = new Map<string, string>()

  private normalizeRootKey(projectRoot: string): string {
    const resolved = path.resolve(projectRoot)
    const cached = this.realRootCache.get(resolved)
    if (cached) return cached
    let realRoot = resolved
    try {
      realRoot =
        typeof fs.realpathSync.native === 'function'
          ? fs.realpathSync.native(resolved)
          : fs.realpathSync(resolved)
    } catch {
      // Fallback to resolved path when target root is temporarily unavailable
    }
    const normalized = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot
    if (this.realRootCache.size >= 256) {
      const oldest = this.realRootCache.keys().next().value
      if (oldest !== undefined) this.realRootCache.delete(oldest)
    }
    this.realRootCache.set(resolved, normalized)
    return normalized
  }

  private buildCanonicalFileKey(rootKey: string, relPath: string): string {
    const normalizedRel = normalizeRelPath(relPath)
    const combined = normalizedRel ? path.resolve(rootKey, normalizedRel) : path.resolve(rootKey)
    return process.platform === 'win32' ? combined.toLowerCase() : combined
  }

  private async normalizeRootKeyAsync(projectRoot: string): Promise<string> {
    const resolved = path.resolve(projectRoot)
    const cached = this.realRootCache.get(resolved)
    if (cached) return cached
    let realRoot = resolved
    try {
      realRoot = await fs.promises.realpath(resolved)
    } catch {
      // Fallback to resolved path when target root is temporarily unavailable
    }
    const normalized = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot
    if (this.realRootCache.size >= 256) {
      const oldest = this.realRootCache.keys().next().value
      if (oldest !== undefined) this.realRootCache.delete(oldest)
    }
    this.realRootCache.set(resolved, normalized)
    return normalized
  }

  fileKey(projectRoot: string, relPath: string): string {
    return this.buildCanonicalFileKey(this.normalizeRootKey(projectRoot), relPath)
  }

  /**
   * Evicts cached realpath mappings for a workspace root (e.g. when removing a Git worktree)
   * so stale entries do not accumulate or shadow a recreated directory/symlink.
   */
  evictRootKey(projectRoot: string): void {
    const trimmed = projectRoot.trim()
    if (!trimmed) return
    const resolved = path.resolve(trimmed)
    this.realRootCache.delete(resolved)
    const targetKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    let realTargetKey: string | null = null
    try {
      const real =
        typeof fs.realpathSync.native === 'function'
          ? fs.realpathSync.native(resolved)
          : fs.realpathSync(resolved)
      realTargetKey = process.platform === 'win32' ? real.toLowerCase() : real
    } catch {
      // Directory may already be deleted; match against resolved path and cached values
    }
    for (const [cachedKey, cachedVal] of this.realRootCache.entries()) {
      const normalizedCachedKey = process.platform === 'win32' ? cachedKey.toLowerCase() : cachedKey
      if (
        normalizedCachedKey === targetKey ||
        cachedVal === targetKey ||
        (realTargetKey !== null &&
          (normalizedCachedKey === realTargetKey || cachedVal === realTargetKey))
      ) {
        this.realRootCache.delete(cachedKey)
      }
    }
  }

  async fileKeyAsync(projectRoot: string, relPath: string): Promise<string> {
    const rootKey = await this.normalizeRootKeyAsync(projectRoot)
    return this.buildCanonicalFileKey(rootKey, relPath)
  }

  async withFileLock<T>(projectRoot: string, relPath: string, task: () => Promise<T>): Promise<T> {
    const key = await this.fileKeyAsync(projectRoot, relPath)
    return this.acquireKey(key, task)
  }

  async withFilesLock<T>(
    projectRoot: string,
    relPaths: readonly string[],
    task: () => Promise<T>
  ): Promise<T> {
    const rootKey = await this.normalizeRootKeyAsync(projectRoot)
    const uniqueKeys = [...new Set(relPaths.map((rel) => this.buildCanonicalFileKey(rootKey, rel)))]
    uniqueKeys.sort()
    const runAt = (index: number): Promise<T> => {
      if (index >= uniqueKeys.length) return task()
      return this.acquireKey(uniqueKeys[index]!, () => runAt(index + 1))
    }
    return runAt(0)
  }

  private async acquireKey<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.catch(() => {}).then(() => current)
    this.locks.set(key, tail)
    await prev.catch(() => {})
    try {
      return await task()
    } finally {
      release()
      if (this.locks.get(key) === tail) {
        this.locks.delete(key)
      }
    }
  }
}
