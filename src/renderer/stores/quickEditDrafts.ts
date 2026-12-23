import type {
  FileContentResult,
  FileEolKind,
  WriteProjectFileErrorCode
} from '@shared/types'
import { normalizeWorktreePathForCompare } from '../utils/worktreeHelpers'

export type QuickEditDraftStatus = 'clean' | 'dirty' | 'saving' | 'conflict' | 'error'

export interface QuickEditDraft {
  scopeKey: string
  projectId: string
  /** Effective worktree path (`null` = main repository). */
  worktreePath: string | null
  /** Canonicalized worktree scope key (`''` = main repository). */
  canonicalWorktreePath: string
  /** Normalized POSIX relative path inside the project or worktree. */
  relPath: string
  /** Preview tab ID associated with this scoped file. */
  tabId: string
  /** Baseline LF-normalized text when editing started or last save/reload completed. */
  baseText: string
  /** Complete raw-byte SHA-256 of the disk snapshot matching `baseText`. */
  baseSha256: string
  /** Original decoded encoding reported by the host. */
  encoding: FileContentResult['encoding']
  /** Original exact EOL kind reported by the host. */
  eolKind: FileEolKind
  /** Last known disk mtime in ms. */
  mtimeMs: number
  /** Current in-memory LF-normalized draft text. */
  text: string
  /** Derived dirty indicator (`text !== baseText`). */
  dirty: boolean
  /** Monotonically increasing edit/rebase revision within this draft session. */
  revision: number
  /** Revision currently being persisted to disk, or `null` when idle. */
  savingRevision: number | null
  /** Current state machine status. */
  status: QuickEditDraftStatus
  /** True when an external refresh or save conflict observed a newer disk SHA-256. */
  externalDiskChanged: boolean
  /** Latest known external disk SHA-256 if observed while dirty/saving. */
  externalDiskSha256: string | null
  /** True when the owning linked worktree was externally deleted; writes are refused while keeping copyable draft. */
  orphanedWorktree: boolean
  /** Last write failure code when `status` is `'conflict'` or `'error'`. */
  errorCode: WriteProjectFileErrorCode | null
  /** Human-readable error message when `status` is `'conflict'` or `'error'`. */
  errorMessage: string | null
  openedAt: number
  updatedAt: number
}

export type QuickEditDraftMap = Record<string, QuickEditDraft>

export interface QuickEditSaveTicket {
  scopeKey: string
  projectId: string
  worktreePath: string | null
  relPath: string
  expectedSha256: string
  content: string
  revision: number
}

export interface PreviewTabIdentityLike {
  kind: string
  relPath?: string
  worktreePath?: string | null
  isExternal?: boolean
}

export interface EnterQuickEditDraftInput {
  projectId: string
  worktreePath?: string | null
  relPath: string
  tabId?: string
  file: FileContentResult
  now?: number
}

export interface EnterQuickEditDraftResult {
  drafts: QuickEditDraftMap
  draft: QuickEditDraft | null
}

export interface BeginQuickEditSaveResult {
  drafts: QuickEditDraftMap
  ticket: QuickEditSaveTicket | null
  error?: { code: WriteProjectFileErrorCode; message: string }
}

export interface QuickEditDraftFilter {
  projectId?: string
  worktreePath?: string | null
  tabIds?: ReadonlySet<string>
}

export const ORPHANED_WORKTREE_ERROR_MESSAGE =
  '所属 Worktree 已被外部删除，无法写回原目录；请复制草稿内容后再关闭。'

export function normalizePreviewRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '')
}

export function canonicalizeWorktreeScope(worktreePath: string | null | undefined): string {
  return normalizeWorktreePathForCompare(worktreePath)
}

/**
 * Global Quick Edit scope key: `${projectId}\0${canonicalWorktreePath}\0${normalizedRelPath}`.
 * Main repository uses `''` as `canonicalWorktreePath`.
 */
export function makeQuickEditScopeKey(
  projectId: string,
  worktreePath: string | null | undefined,
  relPath: string
): string {
  const canonicalWt = canonicalizeWorktreeScope(worktreePath)
  const normalizedRel = normalizePreviewRelPath(relPath)
  return `${projectId}\0${canonicalWt}\0${normalizedRel}`
}

/**
 * Per-project `fileContentByPath` cache key isolated by canonical worktree scope.
 * - External files keep raw `relPath`
 * - Main repository (`worktreePath` null/empty) keeps `normalizedRelPath` for compatibility
 * - Linked worktrees use `${canonicalWorktreePath}\0${normalizedRelPath}`
 */
export function makePreviewCacheKey(
  relPath: string,
  worktreePath?: string | null,
  isExternal?: boolean
): string {
  if (isExternal) return relPath
  const normalizedRel = normalizePreviewRelPath(relPath)
  const canonicalWt = canonicalizeWorktreeScope(worktreePath)
  return canonicalWt ? `${canonicalWt}\0${normalizedRel}` : normalizedRel
}

/**
 * Preview Tab ID isolated by canonical worktree scope.
 * - External files: `preview:ext:${relPath}`
 * - Main repository: `preview:${normalizedRelPath}`
 * - Linked worktrees: `preview:wt:${canonicalWorktreePath}\0${normalizedRelPath}`
 */
export function makePreviewTabId(
  relPath: string,
  worktreePath?: string | null,
  isExternal?: boolean
): string {
  if (isExternal) return `preview:ext:${relPath}`
  const normalizedRel = normalizePreviewRelPath(relPath)
  const canonicalWt = canonicalizeWorktreeScope(worktreePath)
  return canonicalWt ? `preview:wt:${canonicalWt}\0${normalizedRel}` : `preview:${normalizedRel}`
}

export function resolvePreviewTabCacheKey(tab: PreviewTabIdentityLike): string | null {
  if (tab.kind !== 'preview' || !tab.relPath) return null
  return makePreviewCacheKey(tab.relPath, tab.worktreePath, tab.isExternal)
}

export function resolvePreviewTabScopeKey(
  projectId: string,
  tab: PreviewTabIdentityLike
): string | null {
  if (!projectId || tab.kind !== 'preview' || !tab.relPath || tab.isExternal) return null
  return makeQuickEditScopeKey(projectId, tab.worktreePath ?? null, tab.relPath)
}

export function isPreviewCacheKeyInWorktree(
  cacheKey: string,
  worktreePath: string | null | undefined
): boolean {
  const canonicalWt = canonicalizeWorktreeScope(worktreePath)
  if (!canonicalWt) return false
  return cacheKey.startsWith(`${canonicalWt}\0`)
}

/**
 * Normalizes decoded file text (whose single leading UTF-8 BOM was already stripped by QuickEditCodec)
 * to CM6 LF line endings without stripping interior BOM characters.
 */
export function normalizeQuickEditBaseText(content: string): string {
  return content.replace(/\r\n?/g, '\n')
}

function resolveFileEolKind(file: FileContentResult): FileEolKind {
  if (file.eolKind) return file.eolKind
  return file.lineEnding === 'CRLF' ? 'CRLF' : 'LF'
}

export function enterQuickEditDraft(
  drafts: Readonly<QuickEditDraftMap>,
  input: EnterQuickEditDraftInput
): EnterQuickEditDraftResult {
  const { projectId, file } = input
  if (!projectId || file.isExternal || file.isBinary || file.truncated) {
    return { drafts: drafts as QuickEditDraftMap, draft: null }
  }
  if (!file.editability?.allowed || !file.sha256) {
    return { drafts: drafts as QuickEditDraftMap, draft: null }
  }

  const worktreePath = input.worktreePath?.trim() || null
  const canonicalWorktreePath = canonicalizeWorktreeScope(worktreePath)
  const relPath = normalizePreviewRelPath(input.relPath || file.relPath)
  if (!relPath) {
    return { drafts: drafts as QuickEditDraftMap, draft: null }
  }

  const scopeKey = makeQuickEditScopeKey(projectId, worktreePath, relPath)
  const existing = drafts[scopeKey]
  if (existing) {
    return { drafts: drafts as QuickEditDraftMap, draft: existing }
  }

  const now = input.now ?? Date.now()
  const baseText = normalizeQuickEditBaseText(file.content)
  const tabId = input.tabId ?? makePreviewTabId(relPath, worktreePath, false)
  const draft: QuickEditDraft = {
    scopeKey,
    projectId,
    worktreePath,
    canonicalWorktreePath,
    relPath,
    tabId,
    baseText,
    baseSha256: file.sha256,
    encoding: file.encoding,
    eolKind: resolveFileEolKind(file),
    mtimeMs: file.mtimeMs,
    text: baseText,
    dirty: false,
    revision: 0,
    savingRevision: null,
    status: 'clean',
    externalDiskChanged: false,
    externalDiskSha256: null,
    orphanedWorktree: false,
    errorCode: null,
    errorMessage: null,
    openedAt: now,
    updatedAt: now
  }

  return {
    drafts: { ...drafts, [scopeKey]: draft },
    draft
  }
}

export function updateQuickEditDraftText(
  drafts: Readonly<QuickEditDraftMap>,
  scopeKey: string,
  nextText: string,
  now = Date.now()
): QuickEditDraftMap {
  const prev = drafts[scopeKey]
  if (!prev || prev.text === nextText) {
    return drafts as QuickEditDraftMap
  }

  const dirty = nextText !== prev.baseText
  const revision = prev.revision + 1
  let status: QuickEditDraftStatus
  let errorCode = prev.errorCode
  let errorMessage = prev.errorMessage

  if (prev.status === 'saving') {
    status = 'saving'
  } else if (prev.orphanedWorktree) {
    status = 'error'
    errorCode = 'WORKTREE_UNAVAILABLE'
    errorMessage = prev.errorMessage ?? ORPHANED_WORKTREE_ERROR_MESSAGE
  } else if (prev.status === 'conflict') {
    // Keep conflict state until user explicitly reloads or resolves against latest disk snapshot
    status = 'conflict'
  } else {
    status = dirty ? 'dirty' : 'clean'
    errorCode = null
    errorMessage = null
  }

  const updated: QuickEditDraft = {
    ...prev,
    text: nextText,
    dirty,
    revision,
    status,
    errorCode,
    errorMessage,
    updatedAt: now
  }

  return { ...drafts, [scopeKey]: updated }
}

export function beginQuickEditSave(
  drafts: Readonly<QuickEditDraftMap>,
  scopeKey: string,
  now = Date.now()
): BeginQuickEditSaveResult {
  const prev = drafts[scopeKey]
  if (!prev) {
    return {
      drafts: drafts as QuickEditDraftMap,
      ticket: null,
      error: { code: 'INVALID_INPUT', message: '未找到对应的编辑草稿' }
    }
  }
  if (prev.orphanedWorktree) {
    const updated: QuickEditDraft = {
      ...prev,
      status: 'error',
      errorCode: 'WORKTREE_UNAVAILABLE',
      errorMessage: prev.errorMessage ?? ORPHANED_WORKTREE_ERROR_MESSAGE,
      updatedAt: now
    }
    return {
      drafts: { ...drafts, [scopeKey]: updated },
      ticket: null,
      error: {
        code: 'WORKTREE_UNAVAILABLE',
        message: updated.errorMessage ?? ORPHANED_WORKTREE_ERROR_MESSAGE
      }
    }
  }
  if (prev.status === 'saving') {
    return {
      drafts: drafts as QuickEditDraftMap,
      ticket: null,
      error: { code: 'FILE_BUSY', message: '文件正在保存中，请稍候' }
    }
  }

  const savingRevision = prev.revision
  const updated: QuickEditDraft = {
    ...prev,
    status: 'saving',
    savingRevision,
    errorCode: null,
    errorMessage: null,
    updatedAt: now
  }

  return {
    drafts: { ...drafts, [scopeKey]: updated },
    ticket: {
      scopeKey: prev.scopeKey,
      projectId: prev.projectId,
      worktreePath: prev.worktreePath,
      relPath: prev.relPath,
      expectedSha256: prev.baseSha256,
      content: prev.text,
      revision: savingRevision
    }
  }
}

export function completeQuickEditSaveSuccess(
  drafts: Readonly<QuickEditDraftMap>,
  scopeKey: string,
  revision: number,
  savedFile: FileContentResult,
  now = Date.now()
): QuickEditDraftMap {
  const prev = drafts[scopeKey]
  if (!prev) return drafts as QuickEditDraftMap
  if (prev.savingRevision !== null && prev.savingRevision !== revision) {
    return drafts as QuickEditDraftMap
  }

  const savedText = normalizeQuickEditBaseText(savedFile.content)
  const savedSha256 = savedFile.sha256 ?? prev.baseSha256
  const hasNewerEdits = prev.revision > revision
  const nextText = hasNewerEdits ? prev.text : savedText
  const nextDirty = nextText !== savedText
  const nextStatus: QuickEditDraftStatus = prev.orphanedWorktree
    ? 'error'
    : nextDirty
      ? 'dirty'
      : 'clean'

  const updated: QuickEditDraft = {
    ...prev,
    baseText: savedText,
    baseSha256: savedSha256,
    encoding: savedFile.encoding,
    eolKind: resolveFileEolKind(savedFile),
    mtimeMs: savedFile.mtimeMs,
    text: nextText,
    dirty: nextDirty,
    savingRevision: null,
    status: nextStatus,
    externalDiskChanged: false,
    externalDiskSha256: null,
    errorCode: prev.orphanedWorktree ? 'WORKTREE_UNAVAILABLE' : null,
    errorMessage: prev.orphanedWorktree
      ? prev.errorMessage ?? ORPHANED_WORKTREE_ERROR_MESSAGE
      : null,
    updatedAt: now
  }

  return { ...drafts, [scopeKey]: updated }
}

export function completeQuickEditSaveFailure(
  drafts: Readonly<QuickEditDraftMap>,
  scopeKey: string,
  revision: number,
  error: { code: WriteProjectFileErrorCode; message: string },
  now = Date.now()
): QuickEditDraftMap {
  const prev = drafts[scopeKey]
  if (!prev) return drafts as QuickEditDraftMap
  if (prev.savingRevision !== null && prev.savingRevision !== revision) {
    return drafts as QuickEditDraftMap
  }

  const isConflict = error.code === 'CONFLICT'
  const isWorktreeGone = error.code === 'WORKTREE_UNAVAILABLE'

  const updated: QuickEditDraft = {
    ...prev,
    savingRevision: null,
    status: isConflict ? 'conflict' : 'error',
    externalDiskChanged: isConflict ? true : prev.externalDiskChanged,
    orphanedWorktree: isWorktreeGone ? true : prev.orphanedWorktree,
    errorCode: error.code,
    errorMessage: error.message,
    updatedAt: now
  }

  return { ...drafts, [scopeKey]: updated }
}

/**
 * Reconciles an external disk read snapshot against an open draft:
 * - Clean non-orphaned drafts auto-rebase (or exit edit mode if file became non-editable)
 * - Dirty drafts NEVER lose user edits; instead `externalDiskChanged` is flagged when SHA differs
 */
export function notifyQuickEditExternalDiskSnapshot(
  drafts: Readonly<QuickEditDraftMap>,
  scopeKey: string,
  diskFile: FileContentResult,
  now = Date.now()
): QuickEditDraftMap {
  const prev = drafts[scopeKey]
  if (!prev) return drafts as QuickEditDraftMap

  const diskSha = diskFile.sha256 ?? null
  const shaChanged = diskSha !== null ? diskSha !== prev.baseSha256 : true

  if (prev.status === 'saving') {
    if (!shaChanged) return drafts as QuickEditDraftMap
    return {
      ...drafts,
      [scopeKey]: {
        ...prev,
        externalDiskChanged: true,
        externalDiskSha256: diskSha,
        updatedAt: now
      }
    }
  }

  if (!prev.dirty && !prev.orphanedWorktree) {
    if (!diskFile.editability?.allowed || !diskFile.sha256 || diskFile.isBinary || diskFile.truncated) {
      const next = { ...drafts }
      delete next[scopeKey]
      return next
    }
    const nextText = normalizeQuickEditBaseText(diskFile.content)
    if (
      nextText === prev.baseText &&
      diskFile.sha256 === prev.baseSha256 &&
      prev.mtimeMs === diskFile.mtimeMs &&
      !prev.externalDiskChanged &&
      prev.status === 'clean'
    ) {
      return drafts as QuickEditDraftMap
    }
    return {
      ...drafts,
      [scopeKey]: {
        ...prev,
        baseText: nextText,
        baseSha256: diskFile.sha256,
        encoding: diskFile.encoding,
        eolKind: resolveFileEolKind(diskFile),
        mtimeMs: diskFile.mtimeMs,
        text: nextText,
        dirty: false,
        revision: prev.revision + 1,
        status: 'clean',
        externalDiskChanged: false,
        externalDiskSha256: null,
        errorCode: null,
        errorMessage: null,
        updatedAt: now
      }
    }
  }

  // Dirty or orphaned draft: strictly preserve user text
  if (!shaChanged) {
    if (!prev.externalDiskChanged && prev.status !== 'conflict') {
      return drafts as QuickEditDraftMap
    }
    return {
      ...drafts,
      [scopeKey]: {
        ...prev,
        externalDiskChanged: false,
        externalDiskSha256: null,
        status: prev.orphanedWorktree ? 'error' : prev.dirty ? 'dirty' : 'clean',
        errorCode: prev.status === 'conflict' ? null : prev.errorCode,
        errorMessage: prev.status === 'conflict' ? null : prev.errorMessage,
        updatedAt: now
      }
    }
  }

  if (prev.externalDiskChanged && prev.externalDiskSha256 === diskSha) {
    return drafts as QuickEditDraftMap
  }
  return {
    ...drafts,
    [scopeKey]: {
      ...prev,
      externalDiskChanged: true,
      externalDiskSha256: diskSha,
      updatedAt: now
    }
  }
}

export function reloadQuickEditDraftFromDisk(
  drafts: Readonly<QuickEditDraftMap>,
  scopeKey: string,
  diskFile: FileContentResult,
  opts?: { keepEditing?: boolean },
  now = Date.now()
): QuickEditDraftMap {
  const prev = drafts[scopeKey]
  if (!prev) return drafts as QuickEditDraftMap

  const keepEditing = opts?.keepEditing ?? true
  if (
    !keepEditing ||
    !diskFile.editability?.allowed ||
    !diskFile.sha256 ||
    diskFile.isBinary ||
    diskFile.truncated
  ) {
    const next = { ...drafts }
    delete next[scopeKey]
    return next
  }

  const nextText = normalizeQuickEditBaseText(diskFile.content)
  return {
    ...drafts,
    [scopeKey]: {
      ...prev,
      baseText: nextText,
      baseSha256: diskFile.sha256,
      encoding: diskFile.encoding,
      eolKind: resolveFileEolKind(diskFile),
      mtimeMs: diskFile.mtimeMs,
      text: nextText,
      dirty: false,
      revision: prev.revision + 1,
      savingRevision: null,
      status: 'clean',
      externalDiskChanged: false,
      externalDiskSha256: null,
      orphanedWorktree: false,
      errorCode: null,
      errorMessage: null,
      updatedAt: now
    }
  }
}

export function exitQuickEditDraft(
  drafts: Readonly<QuickEditDraftMap>,
  scopeKey: string
): QuickEditDraftMap {
  if (!(scopeKey in drafts)) return drafts as QuickEditDraftMap
  const next = { ...drafts }
  delete next[scopeKey]
  return next
}

export const discardQuickEditDraft = exitQuickEditDraft

/**
 * When a linked worktree is externally deleted:
 * - Clean drafts in that worktree are removed.
 * - Dirty drafts in that worktree are preserved and flagged `orphanedWorktree: true`
 *   so writes are refused (never falling back to main repo) while allowing the user to copy their text.
 */
export function markWorktreeQuickEditDraftsOrphaned(
  drafts: Readonly<QuickEditDraftMap>,
  projectId: string,
  removedWorktreePath: string,
  now = Date.now()
): QuickEditDraftMap {
  const removedKey = canonicalizeWorktreeScope(removedWorktreePath)
  if (!projectId || !removedKey) return drafts as QuickEditDraftMap

  let changed = false
  const next: QuickEditDraftMap = {}
  for (const [scopeKey, draft] of Object.entries(drafts)) {
    if (draft.projectId === projectId && draft.canonicalWorktreePath === removedKey) {
      if (draft.dirty) {
        changed = true
        next[scopeKey] = {
          ...draft,
          orphanedWorktree: true,
          savingRevision: null,
          status: 'error',
          errorCode: 'WORKTREE_UNAVAILABLE',
          errorMessage: ORPHANED_WORKTREE_ERROR_MESSAGE,
          updatedAt: now
        }
      } else {
        changed = true
      }
      continue
    }
    next[scopeKey] = draft
  }

  return changed ? next : (drafts as QuickEditDraftMap)
}

export function removeProjectQuickEditDrafts(
  drafts: Readonly<QuickEditDraftMap>,
  projectId: string
): QuickEditDraftMap {
  let changed = false
  const next: QuickEditDraftMap = {}
  for (const [scopeKey, draft] of Object.entries(drafts)) {
    if (draft.projectId === projectId) {
      changed = true
      continue
    }
    next[scopeKey] = draft
  }
  return changed ? next : (drafts as QuickEditDraftMap)
}

export function pruneQuickEditDraftsByProjects(
  drafts: Readonly<QuickEditDraftMap>,
  validProjectIds: ReadonlySet<string>
): QuickEditDraftMap {
  let changed = false
  const next: QuickEditDraftMap = {}
  for (const [scopeKey, draft] of Object.entries(drafts)) {
    if (!validProjectIds.has(draft.projectId)) {
      changed = true
      continue
    }
    next[scopeKey] = draft
  }
  return changed ? next : (drafts as QuickEditDraftMap)
}

export function getQuickEditDraftForTab(
  drafts: Readonly<QuickEditDraftMap>,
  projectId: string,
  tab: PreviewTabIdentityLike
): QuickEditDraft | undefined {
  const scopeKey = resolvePreviewTabScopeKey(projectId, tab)
  return scopeKey ? drafts[scopeKey] : undefined
}

export function getDirtyQuickEditDrafts(
  drafts: Readonly<QuickEditDraftMap>,
  filter?: QuickEditDraftFilter
): QuickEditDraft[] {
  const filterWt =
    filter && filter.worktreePath !== undefined
      ? canonicalizeWorktreeScope(filter.worktreePath)
      : undefined
  const out: QuickEditDraft[] = []
  for (const draft of Object.values(drafts)) {
    if (!draft.dirty) continue
    if (filter?.projectId !== undefined && draft.projectId !== filter.projectId) continue
    if (filterWt !== undefined && draft.canonicalWorktreePath !== filterWt) continue
    if (filter?.tabIds !== undefined && !filter.tabIds.has(draft.tabId)) continue
    out.push(draft)
  }
  return out
}

export function hasDirtyQuickEditDraft(
  drafts: Readonly<QuickEditDraftMap>,
  filter?: QuickEditDraftFilter
): boolean {
  return getDirtyQuickEditDrafts(drafts, filter).length > 0
}
