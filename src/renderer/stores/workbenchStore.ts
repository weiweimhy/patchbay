import { create } from 'zustand'
import type {
  DiffBaselineSource,
  ExternalFileContentResult,
  FileContentResult,
  FileDiffSummary,
  FileDiffView,
  FileTreeEntry,
  TerminalTabInfo,
  VcsBlameLine,
  VcsCommit,
  VcsFileDiff,
  VcsFileStatus,
  VcsKind,
  WorktreeInfo,
  WriteProjectFileInput,
  WriteProjectFileResult
} from '@shared/types'
import { transport } from '../transport/ElectronIpcTransport'
import { useLayoutStore } from './layoutStore'
import {
  getAncestorDirs,
  loadPersistedWorkbenchMeta,
  loadWorkbenchEditorPrefs,
  resolveEffectiveDiffBinding,
  savePersistedWorkbenchMeta,
  saveWorkbenchEditorPrefs,
  serializeProjectWorkbenchMeta,
  type StorageLike
} from '../utils/workbenchHelpers'
import {
  DEFAULT_MAX_DIFF_CACHE_ENTRIES,
  DEFAULT_MAX_PREVIEW_CACHE_ENTRIES,
  lruPut,
  lruRemove,
  lruTouch,
  makeCommitDiffViewKey,
  makeDiffViewKey,
  toSyntheticCommitDiffView,
  type DiffTabMetaSnapshot,
  type TabScrollSnapshot
} from '../utils/diffTabLru'
import type { ScopedVcsDiscardBackup } from '../utils/vcsUiHelpers'
import {
  isWorktreePathInsideOrEqual,
  normalizeWorktreePathForCompare
} from '../utils/worktreeHelpers'
import {
  beginQuickEditSave,
  canonicalizeWorktreeScope,
  completeQuickEditSaveFailure,
  completeQuickEditSaveSuccess,
  enterQuickEditDraft,
  exitQuickEditDraft,
  isPreviewCacheKeyInWorktree,
  makePreviewCacheKey,
  makePreviewTabId,
  makeQuickEditScopeKey,
  markWorktreeQuickEditDraftsOrphaned,
  normalizePreviewRelPath,
  notifyQuickEditExternalDiskSnapshot,
  pruneQuickEditDraftsByProjects,
  reloadQuickEditDraftFromDisk as reloadQuickEditDraftReducer,
  removeProjectQuickEditDrafts,
  resolvePreviewTabCacheKey,
  resolvePreviewTabScopeKey,
  updateQuickEditDraftText,
  type QuickEditDraft,
  type QuickEditDraftMap,
  type QuickEditDraftStatus
} from './quickEditDrafts'

export {
  makeCommitDiffViewKey,
  makeDiffViewKey,
  makePreviewCacheKey,
  makePreviewTabId,
  makeQuickEditScopeKey,
  resolvePreviewTabCacheKey,
  resolvePreviewTabScopeKey,
  type QuickEditDraft,
  type QuickEditDraftMap,
  type QuickEditDraftStatus
}

export type WorkbenchTabKind =
  | 'hub'
  | 'files'
  | 'vcs'
  | 'diff-hub'
  | 'terminal'
  | 'plugins'
  | 'activity'
  | 'preview'
  | 'diff'
export type VcsSubTabKind = 'status' | 'log' | 'history'

export interface ProjectFileSavedEvent {
  projectId: string
  worktreePath: string | null
  relPath: string
  /** Fresh FileContentResult when saved locally; omitted for lightweight cross-window broadcasts. */
  file?: FileContentResult
  /** True when bytes on disk changed (defaults to true). No-op saves skip observer refreshes. */
  changed?: boolean
  /** Optional metadata from lightweight cross-window broadcast. */
  sha256?: string
  mtimeMs?: number
  /** 'local' = saved by this window; 'broadcast' = saved by another window (e.g. primary -> detached). */
  source?: 'local' | 'broadcast'
}

export function getParentRelDir(relPath: string): string {
  const normalized = normalizePreviewRelPath(relPath)
  const slash = normalized.lastIndexOf('/')
  return slash >= 0 ? normalized.slice(0, slash) : ''
}

export const MAX_VCS_COMMIT_DIFF_CACHE = 15
const DEFAULT_MAX_PREVIEW_CACHE_ESTIMATED_BYTES = 32 * 1024 * 1024

function estimatePreviewEntryBytes(entry: FileContentResult | undefined): number {
  if (!entry) return 0
  const richBytes =
    entry.richPreview &&
    (entry.richPreview.kind === 'pdf' ||
      entry.richPreview.kind === 'audio' ||
      entry.richPreview.kind === 'video')
      ? (entry.richPreview.dataUrl?.length ?? 0)
      : 0
  return (entry.content?.length ?? 0) + (entry.imagePreview?.dataUrl?.length ?? 0) + richBytes
}

function putPreviewCacheWithBudget(
  cache: Readonly<Record<string, FileContentResult>>,
  order: readonly string[],
  key: string,
  value: FileContentResult,
  maxEntries: number,
  pinnedKeys: ReadonlySet<string>
): { cache: Record<string, FileContentResult>; order: string[] } {
  const lru = lruPut(cache, order, key, value, maxEntries, pinnedKeys)
  let totalBytes = 0
  for (const k of lru.order) {
    totalBytes += estimatePreviewEntryBytes(lru.cache[k])
  }
  let idx = 0
  while (totalBytes > DEFAULT_MAX_PREVIEW_CACHE_ESTIMATED_BYTES && idx < lru.order.length) {
    const candidate = lru.order[idx]!
    if (candidate === key || pinnedKeys.has(candidate)) {
      idx++
      continue
    }
    totalBytes -= estimatePreviewEntryBytes(lru.cache[candidate])
    lru.order.splice(idx, 1)
    delete lru.cache[candidate]
  }
  return { cache: lru.cache, order: lru.order }
}

export interface WorkbenchTab {
  id: string
  kind: WorkbenchTabKind
  title: string
  relPath?: string
  isExternal?: boolean
  startLine?: number
  endLine?: number
  jumpNonce?: number
  jumpConsumedNonce?: number
  entryHunk?: 'first' | 'last'
  baselineSource?: DiffBaselineSource
  baselineSessionId?: string | null
  commitRev?: string
  commitStatus?: VcsFileDiff['status']
  worktreePath?: string | null
}

export interface ProjectWorkbenchState {
  tabs: WorkbenchTab[]
  activeTabId: string
  lastActiveDocTabId: string | null
  treeByDir: Record<string, FileTreeEntry[]>
  expandedDirs: Record<string, boolean>
  loadingDirs: Record<string, boolean>
  dirErrors: Record<string, string>
  revealRequest: { relPath: string; nonce: number } | null
  fileContentByPath: Record<string, FileContentResult>
  previewCacheOrder: string[]
  diffViewByKey: Record<string, FileDiffView>
  diffCacheOrder: string[]
  diffMetaByTabId: Record<string, DiffTabMetaSnapshot>
  tabScrollById: Record<string, TabScrollSnapshot>
  vcsKind: VcsKind
  vcsBranch: string | null
  vcsStatus: VcsFileStatus[]
  vcsLog: VcsCommit[]
  vcsLogHasMore: boolean
  vcsError: string | null
  vcsSubTab: VcsSubTabKind
  vcsSelectedFiles: string[]
  vcsCommitMessage: string
  vcsStatusFilter: string
  vcsLogSearch: string
  vcsSelectedCommitRev: string | null
  vcsUndoBarDismissed: boolean
  vcsFileHistory: { relPath: string; commits: VcsCommit[]; blame: VcsBlameLine[] } | null
  vcsFileHistoryLoading: boolean
  vcsFileHistoryError: string | null
  vcsFileHistoryTargetPath: string | null
  vcsCommitDiffCache: Record<string, VcsFileDiff[]>
  vcsCommitDiffCacheOrder: string[]
  lastDiscardBackups: ScopedVcsDiscardBackup[]
  terminals: TerminalTabInfo[]
  activeTerminalId: string | null
  terminalExitCodes: Record<string, number | null>
  terminalTitleOverrides: Record<string, string>
}

export interface WorkbenchTransportDeps {
  listDirectory(
    projectId: string,
    relDir?: string,
    worktreePath?: string | null
  ): Promise<FileTreeEntry[]>
  readProjectFile(
    projectId: string,
    relPath: string,
    worktreePath?: string | null
  ): Promise<FileContentResult>
  writeProjectFile?(input: WriteProjectFileInput): Promise<WriteProjectFileResult>
  readExternalFile?(rawHref: string): Promise<ExternalFileContentResult>
  getFileDiff(
    projectId: string,
    relPath: string,
    opts: {
      sessionId?: string | null
      source: DiffBaselineSource
      worktreePath?: string | null
    }
  ): Promise<FileDiffView>
  listSessionDiffs?(sessionId: string): Promise<FileDiffSummary[]>
  getVcsKind(projectId: string): Promise<VcsKind>
  getVcsBranch?(projectId: string, worktreePath?: string | null): Promise<string | null>
  getVcsStatus(projectId: string, worktreePath?: string | null): Promise<VcsFileStatus[]>
  getVcsLog(
    projectId: string,
    opts: { limit: number; filePath?: string; offset?: number; worktreePath?: string | null }
  ): Promise<VcsCommit[]>
  getVcsCommitDiff(
    projectId: string,
    rev: string,
    worktreePath?: string | null
  ): Promise<VcsFileDiff[]>
  getVcsBlame(
    projectId: string,
    relPath: string,
    worktreePath?: string | null
  ): Promise<VcsBlameLine[]>
  listTerminals(projectId: string): Promise<TerminalTabInfo[]>
  createTerminal(
    projectId: string,
    title?: string,
    worktreePath?: string | null
  ): Promise<TerminalTabInfo>
  closeTerminal(terminalId: string): Promise<void>
}

export interface WorkbenchStoreOptions {
  maxDiffCacheEntries?: number
  maxPreviewCacheEntries?: number
  /** Invoked when a user explicitly opens a file preview, diff, commit diff, or file history/blame tab. */
  onRevealWorkbench?: () => void
  /** Optional lightweight metadata storage (defaults to localStorage on singleton, null in isolated test stores). */
  storage?: StorageLike | null
  /** Throttle window in ms for persisting lightweight tab/tree metadata. Defaults to 350ms. */
  persistThrottleMs?: number
}

const DEFAULT_BUILTIN_TABS: readonly WorkbenchTab[] = [
  { id: 'builtin:hub', kind: 'hub', title: '总览' },
  { id: 'builtin:diff', kind: 'diff-hub', title: '审阅' },
  { id: 'builtin:files', kind: 'files', title: '文件' },
  { id: 'builtin:vcs', kind: 'vcs', title: 'VCS' },
  { id: 'builtin:terminal', kind: 'terminal', title: '终端' },
  { id: 'builtin:plugins', kind: 'plugins', title: '插件' }
]

function defaultProjectState(
  storage?: StorageLike | null,
  projectId?: string
): ProjectWorkbenchState {
  const base: ProjectWorkbenchState = {
    tabs: DEFAULT_BUILTIN_TABS.map((t) => ({ ...t })),
    activeTabId: 'builtin:hub',
    lastActiveDocTabId: null,
    treeByDir: {},
    expandedDirs: {},
    loadingDirs: {},
    dirErrors: {},
    revealRequest: null,
    fileContentByPath: {},
    previewCacheOrder: [],
    diffViewByKey: {},
    diffCacheOrder: [],
    diffMetaByTabId: {},
    tabScrollById: {},
    vcsKind: 'none',
    vcsBranch: null,
    vcsStatus: [],
    vcsLog: [],
    vcsLogHasMore: false,
    vcsError: null,
    vcsSubTab: 'status',
    vcsSelectedFiles: [],
    vcsCommitMessage: '',
    vcsStatusFilter: '',
    vcsLogSearch: '',
    vcsSelectedCommitRev: null,
    vcsUndoBarDismissed: false,
    vcsFileHistory: null,
    vcsFileHistoryLoading: false,
    vcsFileHistoryError: null,
    vcsFileHistoryTargetPath: null,
    vcsCommitDiffCache: {},
    vcsCommitDiffCacheOrder: [],
    lastDiscardBackups: [],
    terminals: [],
    activeTerminalId: null,
    terminalExitCodes: {},
    terminalTitleOverrides: {}
  }

  if (!storage || !projectId) return base
  const persisted = loadPersistedWorkbenchMeta(storage, projectId)
  if (!persisted) return base

  const seenIds = new Set(DEFAULT_BUILTIN_TABS.map((t) => t.id))
  const restoredClosables: WorkbenchTab[] = []
  const restoredDiffMeta: Record<string, DiffTabMetaSnapshot> = {}

  for (const tab of persisted.tabs) {
    if (tab.id.startsWith('builtin:') || seenIds.has(tab.id)) continue
    seenIds.add(tab.id)
    restoredClosables.push({ ...tab })
    if (tab.kind === 'diff' && tab.relPath) {
      restoredDiffMeta[tab.id] = {
        tabId: tab.id,
        relPath: tab.relPath,
        baselineSource: tab.commitRev ? 'vcs' : tab.baselineSource ?? (tab.baselineSessionId ? 'session' : 'vcs'),
        baselineSessionId: tab.commitRev ? null : tab.baselineSessionId ?? null,
        canUndo: false,
        commitRev: tab.commitRev,
        commitStatus: tab.commitStatus
      }
    }
  }

  const tabs = [...base.tabs, ...restoredClosables]
  const lastClosableId = restoredClosables[restoredClosables.length - 1]?.id ?? null
  let activeTabId = tabs.some((t) => t.id === persisted.activeTabId)
    ? persisted.activeTabId
    : 'builtin:hub'
  if (activeTabId === 'builtin:diff' && lastClosableId) {
    activeTabId = lastClosableId
  }
  const lastActiveDocTabId = !activeTabId.startsWith('builtin:') ? activeTabId : lastClosableId

  return {
    ...base,
    tabs,
    activeTabId,
    lastActiveDocTabId,
    expandedDirs: { ...persisted.expandedDirs },
    tabScrollById: { ...persisted.tabScrollById },
    diffMetaByTabId: restoredDiffMeta
  }
}

export function resolveDiffTabCacheKey(
  tab: WorkbenchTab,
  fallbackSessionId?: string | null
): string | null {
  if (tab.kind !== 'diff' || !tab.relPath) return null
  if (tab.commitRev) {
    return makeCommitDiffViewKey(tab.commitRev, tab.relPath)
  }
  const sessionId = tab.baselineSessionId ?? fallbackSessionId ?? null
  const source: DiffBaselineSource = tab.baselineSource ?? (sessionId ? 'session' : 'vcs')
  return makeDiffViewKey(tab.relPath, source, sessionId)
}

export interface WorkbenchStoreState {
  /**
   * Invariant #2: Right workbench state is strictly keyed by projectId,
   * completely decoupled from activeSessionId so it works with ZERO sessions open.
   */
  byProject: Record<string, ProjectWorkbenchState>
  /**
   * Independent Git Worktree scope per project (`null` = main repository).
   * Decoupled from `activeSessionId` so users can inspect any Worktree even with 0 sessions open.
   */
  selectedWorktreeByProject: Record<string, string | null>
  sessionDiffsBySession: Record<string, FileDiffSummary[]>
  /** Pure in-memory Quick Edit drafts keyed by `makeQuickEditScopeKey(projectId, worktreePath, relPath)`. Never persisted or LRU-evicted. */
  quickEditDrafts: QuickEditDraftMap
  editorLineWrap: boolean
  diffCollapseUnchanged: boolean
  enterQuickEdit(
    projectId: string,
    relPath: string,
    opts?: { worktreePath?: string | null; tabId?: string; file?: FileContentResult }
  ): QuickEditDraft | null
  updateQuickEditDraft(scopeKey: string, nextText: string): void
  exitQuickEdit(scopeKey: string): void
  discardQuickEditDraft(scopeKey: string): void
  saveQuickEditDraft(scopeKey: string): Promise<WriteProjectFileResult>
  reloadQuickEditDraftFromDisk(
    scopeKey: string,
    opts?: { keepEditing?: boolean }
  ): Promise<FileContentResult | null>
  onProjectFileSaved(event: ProjectFileSavedEvent): Promise<void>
  setSelectedWorktree(projectId: string, worktreePath: string | null): boolean
  handleWorktreeRemoved(projectId: string, removedWorktreePath: string): boolean
  syncAvailableWorktrees(projectId: string, worktrees: readonly WorktreeInfo[]): string[]
  toggleEditorLineWrap(): void
  toggleDiffCollapseUnchanged(): void
  setEditorPrefs(prefs: { editorLineWrap?: boolean; diffCollapseUnchanged?: boolean }): void
  pruneEntities(validProjectIds: ReadonlySet<string>, validSessionIds: ReadonlySet<string>): void
  resetProject(projectId: string, projectSessionIds?: readonly string[]): void
  reset(): void
  refreshSessionDiffs(
    sessionId: string | null,
    opts?: { force?: boolean }
  ): Promise<FileDiffSummary[]>
  ensureProject(projectId: string): ProjectWorkbenchState
  setActiveTab(projectId: string, tabId: string): void
  openActivityTab(projectId: string): void
  closeTab(projectId: string, tabId: string): void
  closeOtherTabs(projectId: string, keepTabId: string): void
  closeTabsToRight(projectId: string, fromTabId: string): void
  closeAllClosableTabs(projectId: string): void
  setTabScroll(projectId: string, tabId: string, scrollTop: number, scrollLeft?: number): void
  markTabJumpConsumed(projectId: string, tabId: string, nonce: number): void

  loadDirectory(projectId: string, relDir?: string): Promise<void>
  refreshDirectoryTree(projectId: string): Promise<void>
  toggleDirectory(projectId: string, relDir: string): Promise<void>
  collapseDirectory(projectId: string, relDir: string): void
  collapseAllDirectories(projectId: string): void
  revealFileInTree(projectId: string, relPath: string): Promise<boolean>
  clearRevealRequest(projectId: string): void
  openFilePreview(
    projectId: string,
    relPath: string,
    opts?: { startLine?: number; endLine?: number; worktreePath?: string | null }
  ): Promise<void>
  openExternalFilePreview(
    projectId: string,
    rawHref: string,
    opts?: { startLine?: number; endLine?: number; openTabWhenBinary?: boolean }
  ): Promise<ExternalFileContentResult>
  refreshFilePreview(
    projectId: string,
    relPath: string,
    opts?: { isExternal?: boolean; worktreePath?: string | null }
  ): Promise<void>
  rehydratePreviewTab(projectId: string, tabId: string): Promise<void>
  openDiffTab(
    projectId: string,
    relPath: string,
    opts: { sessionId?: string | null; source: DiffBaselineSource; worktreePath?: string | null },
    entryHunk?: 'first' | 'last'
  ): Promise<void>
  openCommitFileDiffTab(projectId: string, rev: string, diff: VcsFileDiff): void
  refreshDiffTab(
    projectId: string,
    relPath: string,
    opts: { sessionId?: string | null; source: DiffBaselineSource; worktreePath?: string | null }
  ): Promise<void>
  rehydrateDiffTab(
    projectId: string,
    tabId: string,
    fallbackSessionId?: string | null,
    opts?: { validSessionIds?: ReadonlySet<string> }
  ): Promise<FileDiffView | null>
  updateDiffView(projectId: string, key: string, view: FileDiffView, tabId?: string): void

  refreshVcs(projectId: string): Promise<void>
  refreshVcsStatusSilently(projectId: string): Promise<void>
  loadMoreVcsLog(projectId: string, pageSize?: number): Promise<number>
  loadFileHistoryAndBlame(projectId: string, relPath: string): Promise<void>
  setVcsSubTab(projectId: string, subTab: VcsSubTabKind): void
  setVcsSelectedFiles(projectId: string, next: string[] | ((prev: string[]) => string[])): void
  setVcsCommitMessage(projectId: string, message: string): void
  setVcsStatusFilter(projectId: string, filter: string): void
  setVcsLogSearch(projectId: string, search: string): void
  setVcsSelectedCommitRev(projectId: string, rev: string | null): void
  setVcsUndoBarDismissed(projectId: string, dismissed: boolean): void
  cacheVcsCommitDiff(
    projectId: string,
    rev: string,
    diffs: VcsFileDiff[],
    expectedWorktreePath?: string | null
  ): void
  touchVcsCommitDiffCache(
    projectId: string,
    rev: string,
    expectedWorktreePath?: string | null
  ): void
  setLastDiscardBackups(
    projectId: string,
    backups: ScopedVcsDiscardBackup[],
    expectedWorktreePath?: string | null
  ): void

  refreshTerminals(projectId: string): Promise<void>
  ensureTerminal(
    projectId: string,
    opts?: { shouldCreate?: () => boolean }
  ): Promise<TerminalTabInfo | null>
  createTerminal(
    projectId: string,
    opts?: { title?: string; worktreePath?: string | null }
  ): Promise<TerminalTabInfo>
  restartTerminal(
    projectId: string,
    oldTerminalId: string,
    opts?: { worktreePath?: string | null }
  ): Promise<TerminalTabInfo>
  setActiveTerminal(projectId: string, terminalId: string | null): void
  setTerminalTitleOverride(projectId: string, terminalId: string, title: string | null): void
  markTerminalExited(projectId: string, terminalId: string, exitCode?: number | null): void
  closeTerminal(projectId: string, terminalId: string): Promise<void>
}

export function createWorkbenchStore(
  deps: WorkbenchTransportDeps,
  options?: WorkbenchStoreOptions
) {
  const maxDiffCache = Math.max(
    1,
    Math.floor(options?.maxDiffCacheEntries ?? DEFAULT_MAX_DIFF_CACHE_ENTRIES)
  )
  const maxPreviewCache = Math.max(
    1,
    Math.floor(options?.maxPreviewCacheEntries ?? DEFAULT_MAX_PREVIEW_CACHE_ENTRIES)
  )

  const storage = options?.storage ?? null
  const persistThrottleMs = Math.max(0, Math.floor(options?.persistThrottleMs ?? 350))
  const initialEditorPrefs = loadWorkbenchEditorPrefs(storage)
  const pendingPersistTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const fileHistorySeqByProject = new Map<string, number>()
  const vcsRefreshSeqByProject = new Map<string, number>()
  const vcsLogSeqByProject = new Map<string, number>()
  const docOpenSeqByProject = new Map<string, number>()
  const dirLoadSeqByKey = new Map<string, number>()
  const treeRefreshSeqByProject = new Map<string, number>()
  const previewSeqByKey = new Map<string, number>()
  const diffTabSeqByKey = new Map<string, number>()
  const sessionDiffSeqBySession = new Map<string, number>()
  const sessionDiffInFlightBySession = new Map<string, Promise<FileDiffSummary[]>>()
  const ensureTerminalInFlightByProject = new Map<string, Promise<TerminalTabInfo | null>>()
  const ensureTerminalShouldCreateByProject = new Map<string, () => boolean>()
  const createTerminalInFlightCountByProject = new Map<string, number>()
  const projectGenerationByProject = new Map<string, number>()
  const scopeGenerationByProject = new Map<string, number>()
  const sessionGenerationBySession = new Map<string, number>()

  let storeGeneration = 0
  let nextNonce = 1
  const getProjectGen = (projectId: string): number => projectGenerationByProject.get(projectId) ?? 0
  const getScopeGen = (projectId: string): number => scopeGenerationByProject.get(projectId) ?? 0
  const getSessionGen = (sessionId: string): number => sessionGenerationBySession.get(sessionId) ?? 0
  const isProjectCurrent = (projectId: string, gen: number, projGen: number): boolean =>
    gen === storeGeneration && getProjectGen(projectId) === projGen
  const isScopeCurrent = (
    projectId: string,
    gen: number,
    projGen: number,
    scopeGen: number
  ): boolean =>
    gen === storeGeneration &&
    getProjectGen(projectId) === projGen &&
    getScopeGen(projectId) === scopeGen
  const clearWorktreeScopedCaches = (prev: ProjectWorkbenchState): ProjectWorkbenchState => ({
    ...prev,
    treeByDir: {},
    loadingDirs: {},
    dirErrors: {},
    revealRequest: null,
    // Preview cache is isolated by canonical worktree scope (`makePreviewCacheKey`),
    // so switching the worktree switcher preserves already-loaded preview tabs across scopes.
    diffViewByKey: {},
    diffCacheOrder: [],
    vcsBranch: null,
    vcsStatus: [],
    vcsSelectedFiles: [],
    vcsLog: [],
    vcsLogHasMore: false,
    vcsError: null,
    vcsSelectedCommitRev: null,
    vcsFileHistory: null,
    vcsFileHistoryLoading: false,
    vcsFileHistoryError: null,
    vcsFileHistoryTargetPath: null,
    vcsCommitDiffCache: {},
    vcsCommitDiffCacheOrder: [],
    lastDiscardBackups: []
  })
  const allocateNonce = (): number => nextNonce++
  const bumpDocOpenSeq = (projectId: string): number => {
    const next = (docOpenSeqByProject.get(projectId) ?? 0) + 1
    docOpenSeqByProject.set(projectId, next)
    return next
  }
  const makePreviewSeqKey = (
    projectId: string,
    relPath: string,
    worktreePath?: string | null,
    isExternal?: boolean
  ): string => {
    if (isExternal) return `${projectId}\0ext\0${relPath}`
    return makeQuickEditScopeKey(projectId, worktreePath, relPath)
  }
  const bumpPreviewSeq = (
    projectId: string,
    relPath: string,
    worktreePath?: string | null,
    isExternal?: boolean
  ): { key: string; seq: number } => {
    const key = makePreviewSeqKey(projectId, relPath, worktreePath, isExternal)
    const seq = (previewSeqByKey.get(key) ?? 0) + 1
    previewSeqByKey.set(key, seq)
    return { key, seq }
  }
  const bumpDiffTabSeq = (projectId: string, tabId: string): number => {
    const key = `${projectId}\0${tabId}`
    const next = (diffTabSeqByKey.get(key) ?? 0) + 1
    diffTabSeqByKey.set(key, next)
    return next
  }

  const removeTerminalFromProjectState = (
    prev: ProjectWorkbenchState,
    terminalId: string
  ): ProjectWorkbenchState => {
    const removedIdx = prev.terminals.findIndex((t) => t.terminalId === terminalId)
    const hasOverride = terminalId in prev.terminalTitleOverrides
    const hasExitCode = terminalId in prev.terminalExitCodes
    if (removedIdx < 0 && !hasOverride && !hasExitCode && prev.activeTerminalId !== terminalId) {
      return prev
    }
    const terminals =
      removedIdx >= 0 ? prev.terminals.filter((t) => t.terminalId !== terminalId) : prev.terminals
    const nextOverrides = hasOverride ? { ...prev.terminalTitleOverrides } : prev.terminalTitleOverrides
    if (hasOverride) {
      delete nextOverrides[terminalId]
    }
    const nextExitCodes = hasExitCode ? { ...prev.terminalExitCodes } : prev.terminalExitCodes
    if (hasExitCode) {
      delete nextExitCodes[terminalId]
    }
    let nextActiveTerminalId = prev.activeTerminalId
    if (prev.activeTerminalId === terminalId) {
      if (terminals.length > 0) {
        const fallbackIdx =
          removedIdx >= 0 ? Math.min(Math.max(0, removedIdx - 1), terminals.length - 1) : 0
        nextActiveTerminalId = terminals[fallbackIdx]?.terminalId ?? null
      } else {
        nextActiveTerminalId = null
      }
    }
    return {
      ...prev,
      terminals,
      activeTerminalId: nextActiveTerminalId,
      terminalTitleOverrides: nextOverrides,
      terminalExitCodes: nextExitCodes
    }
  }

  const closeTabsMatching = (
    prev: ProjectWorkbenchState,
    shouldClose: (tab: WorkbenchTab, index: number) => boolean
  ): ProjectWorkbenchState => {
    const closingTabs: WorkbenchTab[] = []
    const remainingTabs: WorkbenchTab[] = []
    prev.tabs.forEach((tab, index) => {
      if (!tab.id.startsWith('builtin:') && shouldClose(tab, index)) {
        closingTabs.push(tab)
      } else {
        remainingTabs.push(tab)
      }
    })
    if (closingTabs.length === 0) return prev

    const closingIds = new Set(closingTabs.map((t) => t.id))
    const oldClosables = prev.tabs.filter((t) => !t.id.startsWith('builtin:'))
    const remainingClosables = remainingTabs.filter((t) => !t.id.startsWith('builtin:'))
    let activeTabId = prev.activeTabId
    if (closingIds.has(prev.activeTabId)) {
      if (remainingClosables.length > 0) {
        const oldClosableIdx = oldClosables.findIndex((t) => t.id === prev.activeTabId)
        const fallbackClosableIdx = Math.min(
          Math.max(0, oldClosableIdx - 1),
          remainingClosables.length - 1
        )
        activeTabId = remainingClosables[fallbackClosableIdx].id
      } else {
        activeTabId = 'builtin:diff'
      }
    }

    let lastActiveDocTabId: string | null
    if (!activeTabId.startsWith('builtin:')) {
      lastActiveDocTabId = activeTabId
    } else if (
      prev.lastActiveDocTabId &&
      remainingClosables.some((t) => t.id === prev.lastActiveDocTabId)
    ) {
      lastActiveDocTabId = prev.lastActiveDocTabId
    } else {
      lastActiveDocTabId = remainingClosables[remainingClosables.length - 1]?.id ?? null
    }

    const nextScroll = { ...prev.tabScrollById }
    const nextMeta = { ...prev.diffMetaByTabId }
    for (const id of closingIds) {
      delete nextScroll[id]
      delete nextMeta[id]
    }

    let diffViewByKey = prev.diffViewByKey
    let diffCacheOrder = prev.diffCacheOrder
    let fileContentByPath = prev.fileContentByPath
    let previewCacheOrder = prev.previewCacheOrder

    for (const closing of closingTabs) {
      if (closing.kind === 'diff') {
        const closingKey = resolveDiffTabCacheKey(closing)
        const stillReferenced =
          closingKey !== null &&
          remainingTabs.some((t) => resolveDiffTabCacheKey(t) === closingKey)
        if (closingKey && !stillReferenced) {
          const removed = lruRemove(diffViewByKey, diffCacheOrder, closingKey)
          diffViewByKey = removed.cache
          diffCacheOrder = removed.order
        }
      } else if (closing.kind === 'preview' && closing.relPath) {
        const closingKey = resolvePreviewTabCacheKey(closing)
        const stillReferenced =
          closingKey !== null &&
          remainingTabs.some((t) => resolvePreviewTabCacheKey(t) === closingKey)
        if (closingKey && !stillReferenced) {
          const removed = lruRemove(fileContentByPath, previewCacheOrder, closingKey)
          fileContentByPath = removed.cache
          previewCacheOrder = removed.order
        }
      }
    }

    return {
      ...prev,
      tabs: remainingTabs,
      activeTabId,
      lastActiveDocTabId,
      tabScrollById: nextScroll,
      diffMetaByTabId: nextMeta,
      diffViewByKey,
      diffCacheOrder,
      fileContentByPath,
      previewCacheOrder
    }
  }

  return create<WorkbenchStoreState>((set, get) => {
    const flushProjectPersist = (projectId: string): void => {
      if (!storage) return
      const existingTimer = pendingPersistTimers.get(projectId)
      if (existingTimer !== undefined) {
        clearTimeout(existingTimer)
        pendingPersistTimers.delete(projectId)
      }
      const proj = get().byProject[projectId]
      if (!proj) return
      const meta = serializeProjectWorkbenchMeta({
        tabs: proj.tabs,
        activeTabId: proj.activeTabId,
        expandedDirs: proj.expandedDirs,
        tabScrollById: proj.tabScrollById
      })
      savePersistedWorkbenchMeta(storage, projectId, meta)
    }

    const scheduleProjectPersist = (projectId: string): void => {
      if (!storage) return
      if (persistThrottleMs === 0) {
        flushProjectPersist(projectId)
        return
      }
      if (pendingPersistTimers.has(projectId)) return
      const timer = setTimeout(() => {
        pendingPersistTimers.delete(projectId)
        flushProjectPersist(projectId)
      }, persistThrottleMs)
      pendingPersistTimers.set(projectId, timer)
    }

    let beforeUnloadHandler: (() => void) | null = null
    if (storage && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      beforeUnloadHandler = () => {
        for (const projectId of [...pendingPersistTimers.keys()]) {
          flushProjectPersist(projectId)
        }
      }
      window.addEventListener('beforeunload', beforeUnloadHandler)
    }

    const updateProjectState = (
      projectId: string,
      updater: (prev: ProjectWorkbenchState) => ProjectWorkbenchState
    ): void => {
      let shouldPersist = false
      set((state) => {
        const prev = state.byProject[projectId] ?? defaultProjectState(storage, projectId)
        const next = updater(prev)
        if (next === prev && state.byProject[projectId]) {
          return state
        }
        if (
          next.tabs !== prev.tabs ||
          next.activeTabId !== prev.activeTabId ||
          next.expandedDirs !== prev.expandedDirs ||
          next.tabScrollById !== prev.tabScrollById
        ) {
          shouldPersist = true
        }
        return {
          byProject: {
            ...state.byProject,
            [projectId]: next
          }
        }
      })
      if (shouldPersist) {
        scheduleProjectPersist(projectId)
      }
    }

    const activePinnedDiffKeys = (prev: ProjectWorkbenchState): Set<string> => {
      const pinned = new Set<string>()
      const active = prev.tabs.find((t) => t.id === prev.activeTabId)
      if (active) {
        const key = resolveDiffTabCacheKey(active)
        if (key) pinned.add(key)
      }
      return pinned
    }

    const activePinnedPreviewPaths = (prev: ProjectWorkbenchState): Set<string> => {
      const pinned = new Set<string>()
      const active = prev.tabs.find((t) => t.id === prev.activeTabId)
      const cacheKey = active ? resolvePreviewTabCacheKey(active) : null
      if (cacheKey) {
        pinned.add(cacheKey)
      }
      return pinned
    }

    const pruneDraftsForClosedPreviewTabs = (
      drafts: Readonly<QuickEditDraftMap>,
      projectId: string,
      prevTabs: readonly WorkbenchTab[],
      remainingTabs: readonly WorkbenchTab[]
    ): QuickEditDraftMap => {
      const remainingScopeKeys = new Set<string>()
      for (const tab of remainingTabs) {
        const sk = resolvePreviewTabScopeKey(projectId, tab)
        if (sk) remainingScopeKeys.add(sk)
      }
      let next = drafts as QuickEditDraftMap
      for (const tab of prevTabs) {
        const sk = resolvePreviewTabScopeKey(projectId, tab)
        if (sk && !remainingScopeKeys.has(sk) && sk in next) {
          next = exitQuickEditDraft(next, sk)
        }
      }
      return next
    }

    const closeProjectTabsMatching = (
      projectId: string,
      shouldClose: (tab: WorkbenchTab, index: number) => boolean
    ): void => {
      let shouldPersist = false
      const closedDiffTabIds: string[] = []
      set((state) => {
        const prev = state.byProject[projectId]
        if (!prev) return state
        const nextProj = closeTabsMatching(prev, shouldClose)
        if (nextProj === prev) return state
        shouldPersist = true
        const remainingIds = new Set(nextProj.tabs.map((t) => t.id))
        for (const tab of prev.tabs) {
          if (tab.kind === 'diff' && !remainingIds.has(tab.id)) {
            closedDiffTabIds.push(tab.id)
          }
        }
        const nextDrafts = pruneDraftsForClosedPreviewTabs(
          state.quickEditDrafts,
          projectId,
          prev.tabs,
          nextProj.tabs
        )
        return {
          byProject: {
            ...state.byProject,
            [projectId]: nextProj
          },
          ...(nextDrafts !== state.quickEditDrafts ? { quickEditDrafts: nextDrafts } : {})
        }
      })
      for (const tabId of closedDiffTabIds) {
        bumpDiffTabSeq(projectId, tabId)
      }
      if (shouldPersist) {
        scheduleProjectPersist(projectId)
      }
    }

    const getSelectedWorktree = (projectId: string): string | null => {
      const raw = get().selectedWorktreeByProject[projectId]
      const trimmed = typeof raw === 'string' ? raw.trim() : ''
      return trimmed || null
    }

    return {
      byProject: {},
      selectedWorktreeByProject: {},
      sessionDiffsBySession: {},
      quickEditDrafts: {},
      editorLineWrap: initialEditorPrefs.editorLineWrap,
      diffCollapseUnchanged: initialEditorPrefs.diffCollapseUnchanged,

      enterQuickEdit(projectId, relPath, opts) {
        if (!projectId || !relPath) return null
        const normalizedRel = normalizePreviewRelPath(relPath)
        const worktreePath =
          opts?.worktreePath !== undefined
            ? opts.worktreePath?.trim() || null
            : getSelectedWorktree(projectId)
        const cacheKey = makePreviewCacheKey(normalizedRel, worktreePath, false)
        const file = opts?.file ?? get().byProject[projectId]?.fileContentByPath[cacheKey]
        if (!file) return null
        const res = enterQuickEditDraft(get().quickEditDrafts, {
          projectId,
          worktreePath,
          relPath: normalizedRel,
          tabId: opts?.tabId,
          file
        })
        if (res.draft && res.drafts !== get().quickEditDrafts) {
          set({ quickEditDrafts: res.drafts })
        }
        return res.draft
      },

      updateQuickEditDraft(scopeKey, nextText) {
        set((state) => {
          const next = updateQuickEditDraftText(state.quickEditDrafts, scopeKey, nextText)
          return next === state.quickEditDrafts ? state : { quickEditDrafts: next }
        })
      },

      exitQuickEdit(scopeKey) {
        set((state) => {
          const next = exitQuickEditDraft(state.quickEditDrafts, scopeKey)
          return next === state.quickEditDrafts ? state : { quickEditDrafts: next }
        })
      },

      discardQuickEditDraft(scopeKey) {
        set((state) => {
          const next = exitQuickEditDraft(state.quickEditDrafts, scopeKey)
          return next === state.quickEditDrafts ? state : { quickEditDrafts: next }
        })
      },

      async saveQuickEditDraft(scopeKey) {
        if (typeof deps.writeProjectFile !== 'function') {
          return {
            ok: false,
            code: 'PERMISSION_DENIED',
            message: '当前运行环境不支持写入项目文件'
          }
        }
        const begin = beginQuickEditSave(get().quickEditDrafts, scopeKey)
        if (begin.drafts !== get().quickEditDrafts) {
          set({ quickEditDrafts: begin.drafts })
        }
        if (!begin.ticket) {
          return {
            ok: false,
            code: begin.error?.code ?? 'INVALID_INPUT',
            message: begin.error?.message ?? '无法发起保存'
          }
        }
        const ticket = begin.ticket
        const gen = storeGeneration
        const projGen = getProjectGen(ticket.projectId)
        let result: WriteProjectFileResult
        try {
          result = await deps.writeProjectFile({
            projectId: ticket.projectId,
            worktreePath: ticket.worktreePath,
            relPath: ticket.relPath,
            expectedSha256: ticket.expectedSha256,
            content: ticket.content
          })
        } catch (err) {
          result = {
            ok: false,
            code: 'WRITE_FAILED',
            message: err instanceof Error ? err.message : String(err)
          }
        }

        if (!isProjectCurrent(ticket.projectId, gen, projGen)) {
          return result
        }

        if (result.ok) {
          bumpPreviewSeq(ticket.projectId, ticket.relPath, ticket.worktreePath, false)
          const cacheKey = makePreviewCacheKey(ticket.relPath, ticket.worktreePath, false)
          set((state) => {
            const nextDrafts = completeQuickEditSaveSuccess(
              state.quickEditDrafts,
              ticket.scopeKey,
              ticket.revision,
              result.file
            )
            const prevProj = state.byProject[ticket.projectId]
            if (!prevProj) {
              return nextDrafts === state.quickEditDrafts ? state : { quickEditDrafts: nextDrafts }
            }
            const pinned = activePinnedPreviewPaths(prevProj)
            pinned.add(cacheKey)
            const lru = putPreviewCacheWithBudget(
              prevProj.fileContentByPath,
              prevProj.previewCacheOrder,
              cacheKey,
              result.file,
              maxPreviewCache,
              pinned
            )
            return {
              quickEditDrafts: nextDrafts,
              byProject: {
                ...state.byProject,
                [ticket.projectId]: {
                  ...prevProj,
                  fileContentByPath: lru.cache,
                  previewCacheOrder: lru.order
                }
              }
            }
          })
          if (result.changed) {
            void get()
              .onProjectFileSaved({
                projectId: ticket.projectId,
                worktreePath: ticket.worktreePath,
                relPath: result.file.relPath,
                file: result.file,
                changed: true,
                sha256: result.file.sha256,
                mtimeMs: result.file.mtimeMs,
                source: 'local'
              })
              .catch(() => {})
          }
          return result
        }

        set((state) => {
          const nextDrafts = completeQuickEditSaveFailure(
            state.quickEditDrafts,
            ticket.scopeKey,
            ticket.revision,
            { code: result.code, message: result.message }
          )
          return nextDrafts === state.quickEditDrafts ? state : { quickEditDrafts: nextDrafts }
        })
        return result
      },

      async reloadQuickEditDraftFromDisk(scopeKey, opts) {
        const draft = get().quickEditDrafts[scopeKey]
        if (!draft) return null
        const gen = storeGeneration
        const projGen = getProjectGen(draft.projectId)
        const { key: previewSeqKey, seq: previewSeq } = bumpPreviewSeq(
          draft.projectId,
          draft.relPath,
          draft.worktreePath,
          false
        )
        const content = draft.worktreePath
          ? await deps.readProjectFile(draft.projectId, draft.relPath, draft.worktreePath)
          : await deps.readProjectFile(draft.projectId, draft.relPath)
        if (
          !isProjectCurrent(draft.projectId, gen, projGen) ||
          previewSeqByKey.get(previewSeqKey) !== previewSeq
        ) {
          return null
        }
        const cacheKey = makePreviewCacheKey(draft.relPath, draft.worktreePath, false)
        set((state) => {
          const nextDrafts = reloadQuickEditDraftReducer(
            state.quickEditDrafts,
            scopeKey,
            content,
            opts
          )
          const prevProj = state.byProject[draft.projectId]
          if (!prevProj) {
            return nextDrafts === state.quickEditDrafts ? state : { quickEditDrafts: nextDrafts }
          }
          const pinned = activePinnedPreviewPaths(prevProj)
          pinned.add(cacheKey)
          const lru = putPreviewCacheWithBudget(
            prevProj.fileContentByPath,
            prevProj.previewCacheOrder,
            cacheKey,
            content,
            maxPreviewCache,
            pinned
          )
          return {
            quickEditDrafts: nextDrafts,
            byProject: {
              ...state.byProject,
              [draft.projectId]: {
                ...prevProj,
                fileContentByPath: lru.cache,
                previewCacheOrder: lru.order
              }
            }
          }
        })
        return content
      },

      async onProjectFileSaved(event) {
        if (!event.projectId || !event.relPath) return
        if (event.changed === false) return

        const normalizedRel = normalizePreviewRelPath(event.relPath)
        if (!normalizedRel) return

        const savedWorktreePath = event.worktreePath?.trim() || null
        const savedWtKey = canonicalizeWorktreeScope(savedWorktreePath)
        const cacheKey = makePreviewCacheKey(normalizedRel, savedWorktreePath, false)
        const scopeKey = makeQuickEditScopeKey(event.projectId, savedWorktreePath, normalizedRel)

        const initialState = get()
        const initialProj = initialState.byProject[event.projectId]
        const hasDraft = scopeKey in initialState.quickEditDrafts
        if (!initialProj && !hasDraft) return

        // 1. Invalidate any in-flight older preview reads for this exact scoped file
        bumpPreviewSeq(event.projectId, normalizedRel, savedWorktreePath, false)

        const selectedWorktreePath = getSelectedWorktree(event.projectId)
        const matchesSelectedScope =
          canonicalizeWorktreeScope(selectedWorktreePath) === savedWtKey

        const tasks: Promise<unknown>[] = []

        if (event.file) {
          // Local save or explicit snapshot: ensure preview cache & draft baseline are synchronized
          const savedFile = event.file
          if (initialProj && initialProj.fileContentByPath[cacheKey] !== savedFile) {
            updateProjectState(event.projectId, (prev) => {
              const pinned = activePinnedPreviewPaths(prev)
              pinned.add(cacheKey)
              const lru = putPreviewCacheWithBudget(
                prev.fileContentByPath,
                prev.previewCacheOrder,
                cacheKey,
                savedFile,
                maxPreviewCache,
                pinned
              )
              return {
                ...prev,
                fileContentByPath: lru.cache,
                previewCacheOrder: lru.order
              }
            })
          }
          const curDraft = get().quickEditDrafts[scopeKey]
          if (
            curDraft &&
            (curDraft.baseSha256 !== savedFile.sha256 || curDraft.mtimeMs !== savedFile.mtimeMs)
          ) {
            set((state) => {
              if (!(scopeKey in state.quickEditDrafts)) return state
              const nextDrafts = notifyQuickEditExternalDiskSnapshot(
                state.quickEditDrafts,
                scopeKey,
                savedFile
              )
              return nextDrafts === state.quickEditDrafts ? state : { quickEditDrafts: nextDrafts }
            })
          }
        } else {
          // Lightweight cross-window broadcast (e.g. Primary -> Detached secondary window):
          // refresh active matching preview tab in-place to avoid blank flash; evict inactive cache entries.
          const activeTab = initialProj?.tabs.find((t) => t.id === initialProj.activeTabId)
          const isMatchingActivePreviewTab = Boolean(
            activeTab &&
              activeTab.kind === 'preview' &&
              !activeTab.isExternal &&
              activeTab.relPath &&
              normalizePreviewRelPath(activeTab.relPath) === normalizedRel &&
              canonicalizeWorktreeScope(
                activeTab.worktreePath !== undefined
                  ? activeTab.worktreePath
                  : selectedWorktreePath
              ) === savedWtKey
          )

          if (isMatchingActivePreviewTab || hasDraft) {
            const gen = storeGeneration
            const projGen = getProjectGen(event.projectId)
            const seqKey = makePreviewSeqKey(
              event.projectId,
              normalizedRel,
              savedWorktreePath,
              false
            )
            const refreshPromise = get().refreshFilePreview(event.projectId, normalizedRel, {
              isExternal: false,
              worktreePath: savedWorktreePath
            })
            const expectedPreviewSeq = previewSeqByKey.get(seqKey)
            tasks.push(
              refreshPromise.catch(() => {
                // On broadcast refresh failure, evict stale read-only preview cache (when no newer
                // read/save superseded it and no local Quick Edit draft owns the tab) so the UI
                // never silently displays stale pre-save content.
                if (
                  !isProjectCurrent(event.projectId, gen, projGen) ||
                  previewSeqByKey.get(seqKey) !== expectedPreviewSeq ||
                  scopeKey in get().quickEditDrafts
                ) {
                  return
                }
                updateProjectState(event.projectId, (prev) => {
                  if (!(cacheKey in prev.fileContentByPath)) return prev
                  const removed = lruRemove(prev.fileContentByPath, prev.previewCacheOrder, cacheKey)
                  return {
                    ...prev,
                    fileContentByPath: removed.cache,
                    previewCacheOrder: removed.order
                  }
                })
              })
            )
          } else if (initialProj && cacheKey in initialProj.fileContentByPath) {
            updateProjectState(event.projectId, (prev) => {
              if (!(cacheKey in prev.fileContentByPath)) return prev
              const removed = lruRemove(prev.fileContentByPath, prev.previewCacheOrder, cacheKey)
              return {
                ...prev,
                fileContentByPath: removed.cache,
                previewCacheOrder: removed.order
              }
            })
          }
        }

        if (initialProj && matchesSelectedScope) {
          // 2. Lightweight VCS Status refresh (never triggers full Commit Log / Blame)
          tasks.push(get().refreshVcsStatusSilently(event.projectId).catch(() => {}))

          // 3. Local parent directory refresh (only if already loaded; preserves expandedDirs & scroll)
          const parentDir = getParentRelDir(normalizedRel)
          if (Object.prototype.hasOwnProperty.call(initialProj.treeByDir, parentDir)) {
            const gen = storeGeneration
            const projGen = getProjectGen(event.projectId)
            const scopeGen = getScopeGen(event.projectId)
            const dirKey = `${event.projectId}\0${parentDir}`
            const dirSeq = (dirLoadSeqByKey.get(dirKey) ?? 0) + 1
            dirLoadSeqByKey.set(dirKey, dirSeq)
            const listPromise = savedWorktreePath
              ? deps.listDirectory(event.projectId, parentDir, savedWorktreePath)
              : deps.listDirectory(event.projectId, parentDir)
            tasks.push(
              listPromise
                .then((entries) => {
                  if (
                    !isScopeCurrent(event.projectId, gen, projGen, scopeGen) ||
                    dirLoadSeqByKey.get(dirKey) !== dirSeq
                  ) {
                    return
                  }
                  updateProjectState(event.projectId, (prev) => {
                    const clearLoading = parentDir in prev.loadingDirs
                    const hasDir = Object.prototype.hasOwnProperty.call(prev.treeByDir, parentDir)
                    if (!hasDir && !clearLoading) {
                      return prev
                    }
                    const nextLoading = clearLoading ? { ...prev.loadingDirs } : prev.loadingDirs
                    if (clearLoading) {
                      delete nextLoading[parentDir]
                    }
                    if (!hasDir) {
                      return {
                        ...prev,
                        loadingDirs: nextLoading
                      }
                    }
                    const nextErrors =
                      parentDir in prev.dirErrors ? { ...prev.dirErrors } : prev.dirErrors
                    if (parentDir in prev.dirErrors) {
                      delete nextErrors[parentDir]
                    }
                    return {
                      ...prev,
                      treeByDir: { ...prev.treeByDir, [parentDir]: entries },
                      loadingDirs: nextLoading,
                      dirErrors: nextErrors
                    }
                  })
                })
                .catch(() => {
                  // Silent local parent directory refresh must not disrupt editing,
                  // but still clear any superseded in-flight loadingDirs flag for this dirSeq.
                  if (
                    !isScopeCurrent(event.projectId, gen, projGen, scopeGen) ||
                    dirLoadSeqByKey.get(dirKey) !== dirSeq
                  ) {
                    return
                  }
                  updateProjectState(event.projectId, (prev) => {
                    if (!(parentDir in prev.loadingDirs)) return prev
                    const nextLoading = { ...prev.loadingDirs }
                    delete nextLoading[parentDir]
                    return {
                      ...prev,
                      loadingDirs: nextLoading
                    }
                  })
                })
            )
          }

          // 4. Refresh open matching Workspace / Session Diff tabs (Commit Diff untouched)
          //    and evict stale inactive/alternate-mode non-commit Diff cache entries for this file
          const matchingDiffTabs = initialProj.tabs.filter((tab) => {
            if (tab.kind !== 'diff' || tab.commitRev || !tab.relPath) return false
            if (normalizePreviewRelPath(tab.relPath) !== normalizedRel) return false
            const tabWtKey = canonicalizeWorktreeScope(
              tab.worktreePath !== undefined ? tab.worktreePath : selectedWorktreePath
            )
            return tabWtKey === savedWtKey
          })

          const refreshingDiffKeys = new Set<string>()
          for (const diffTab of matchingDiffTabs) {
            const meta = initialProj.diffMetaByTabId[diffTab.id]
            const sessionId = diffTab.baselineSessionId ?? meta?.baselineSessionId ?? null
            const source: DiffBaselineSource =
              diffTab.baselineSource ?? meta?.baselineSource ?? (sessionId ? 'session' : 'vcs')
            const effectiveSessionId = source === 'session' ? sessionId : null
            refreshingDiffKeys.add(makeDiffViewKey(diffTab.relPath!, source, effectiveSessionId))
            tasks.push(
              get()
                .refreshDiffTab(event.projectId, diffTab.relPath!, {
                  source,
                  sessionId: effectiveSessionId,
                  worktreePath: savedWorktreePath
                })
                .catch(() => {})
            )
          }

          const staleDiffKeys = Object.keys(initialProj.diffViewByKey).filter((key) => {
            if (key.startsWith('commit::')) return false
            if (refreshingDiffKeys.has(key)) return false
            if (!key.startsWith('vcs::') && !key.startsWith('session::')) return false
            const parts = key.split('::')
            if (parts.length < 3) return false
            const cachedRel = normalizePreviewRelPath(parts.slice(2).join('::'))
            return cachedRel === normalizedRel
          })
          if (staleDiffKeys.length > 0) {
            updateProjectState(event.projectId, (prev) => {
              let diffViewByKey = prev.diffViewByKey
              let diffCacheOrder = prev.diffCacheOrder
              let changed = false
              for (const key of staleDiffKeys) {
                if (key in diffViewByKey) {
                  const removed = lruRemove(diffViewByKey, diffCacheOrder, key)
                  diffViewByKey = removed.cache
                  diffCacheOrder = removed.order
                  changed = true
                }
              }
              return changed ? { ...prev, diffViewByKey, diffCacheOrder } : prev
            })
          }
        }

        if (tasks.length > 0) {
          await Promise.allSettled(tasks)
        }
      },

      setSelectedWorktree(projectId, worktreePath) {
        if (!projectId) return false
        const nextNormalized = worktreePath?.trim() || null
        const prev = get().selectedWorktreeByProject[projectId] ?? null
        if (
          normalizeWorktreePathForCompare(prev) ===
          normalizeWorktreePathForCompare(nextNormalized)
        ) {
          // Ensure canonical key is stored when switching from undefined -> null if needed, without resetting caches
          if (!(projectId in get().selectedWorktreeByProject) && nextNormalized !== null) {
            set((state) => ({
              selectedWorktreeByProject: {
                ...state.selectedWorktreeByProject,
                [projectId]: nextNormalized
              }
            }))
          }
          return false
        }
        scopeGenerationByProject.set(projectId, getScopeGen(projectId) + 1)
        set((state) => {
          const existing = state.byProject[projectId]
          return {
            selectedWorktreeByProject: {
              ...state.selectedWorktreeByProject,
              [projectId]: nextNormalized
            },
            ...(existing
              ? {
                  byProject: {
                    ...state.byProject,
                    [projectId]: clearWorktreeScopedCaches(existing)
                  }
                }
              : {})
          }
        })
        return true
      },

      handleWorktreeRemoved(projectId, removedWorktreePath) {
        if (!projectId) return false
        const removedKey = normalizeWorktreePathForCompare(removedWorktreePath)
        if (!removedKey) return false
        const curSelected = get().selectedWorktreeByProject[projectId] ?? null
        const wasSelected = normalizeWorktreePathForCompare(curSelected) === removedKey
        const existing = get().byProject[projectId]
        const curDrafts = get().quickEditDrafts
        const hasDraftsInRemoved = Object.values(curDrafts).some(
          (d) => d.projectId === projectId && d.canonicalWorktreePath === removedKey
        )

        const isTabDirtyDraft = (tab: WorkbenchTab, draftsMap: QuickEditDraftMap): boolean => {
          const sk = resolvePreviewTabScopeKey(projectId, tab)
          return Boolean(sk && draftsMap[sk]?.dirty)
        }

        const isTabFromRemovedWorktree = (tab: WorkbenchTab): boolean => {
          if (tab.id.startsWith('builtin:') || tab.isExternal) return false
          if (tab.worktreePath === null) return false
          if (typeof tab.worktreePath === 'string' && tab.worktreePath.trim()) {
            return normalizeWorktreePathForCompare(tab.worktreePath) === removedKey
          }
          if (tab.kind === 'preview' && tab.relPath) {
            const cacheKey = resolvePreviewTabCacheKey(tab)
            const absPath =
              (cacheKey ? existing?.fileContentByPath[cacheKey]?.absPath : undefined) ??
              existing?.fileContentByPath[tab.relPath]?.absPath
            if (absPath) {
              return isWorktreePathInsideOrEqual(removedWorktreePath, absPath)
            }
          }
          return false
        }

        const hasStaleTabs = Boolean(existing?.tabs.some((tab) => isTabFromRemovedWorktree(tab)))
        const hasStaleTerminals = Boolean(
          existing?.terminals.some((t) => isWorktreePathInsideOrEqual(removedWorktreePath, t.cwd))
        )
        const hasStalePreviewCache = Boolean(
          existing &&
            Object.keys(existing.fileContentByPath).some((k) =>
              isPreviewCacheKeyInWorktree(k, removedWorktreePath)
            )
        )
        if (
          !wasSelected &&
          !hasStaleTabs &&
          !hasStaleTerminals &&
          !hasDraftsInRemoved &&
          !hasStalePreviewCache
        ) {
          return false
        }

        if (wasSelected) {
          scopeGenerationByProject.set(projectId, getScopeGen(projectId) + 1)
        }

        let shouldPersist = false
        set((state) => {
          const nextDrafts = markWorktreeQuickEditDraftsOrphaned(
            state.quickEditDrafts,
            projectId,
            removedWorktreePath
          )
          const prevProj = state.byProject[projectId]
          let nextProj = prevProj
          if (prevProj) {
            if (hasStaleTabs) {
              nextProj = closeTabsMatching(
                prevProj,
                (tab) => isTabFromRemovedWorktree(tab) && !isTabDirtyDraft(tab, nextDrafts)
              )
              if (nextProj.tabs !== prevProj.tabs || nextProj.activeTabId !== prevProj.activeTabId) {
                shouldPersist = true
              }
            }
            if (nextProj) {
              const keptCacheKeys = new Set<string>()
              for (const tab of nextProj.tabs) {
                const ck = resolvePreviewTabCacheKey(tab)
                if (ck) keptCacheKeys.add(ck)
              }
              let fileContentByPath = nextProj.fileContentByPath
              let previewCacheOrder = nextProj.previewCacheOrder
              let cacheChanged = false
              for (const key of Object.keys(nextProj.fileContentByPath)) {
                if (isPreviewCacheKeyInWorktree(key, removedWorktreePath) && !keptCacheKeys.has(key)) {
                  const removed = lruRemove(fileContentByPath, previewCacheOrder, key)
                  fileContentByPath = removed.cache
                  previewCacheOrder = removed.order
                  cacheChanged = true
                }
              }
              if (cacheChanged) {
                nextProj = { ...nextProj, fileContentByPath, previewCacheOrder }
              }
            }
            if (hasStaleTerminals && nextProj) {
              const staleTermIds = nextProj.terminals
                .filter((t) => isWorktreePathInsideOrEqual(removedWorktreePath, t.cwd))
                .map((t) => t.terminalId)
              for (const tid of staleTermIds) {
                nextProj = removeTerminalFromProjectState(nextProj, tid)
              }
            }
            if (wasSelected && nextProj) {
              nextProj = clearWorktreeScopedCaches(nextProj)
            }
          }
          return {
            ...(nextDrafts !== state.quickEditDrafts ? { quickEditDrafts: nextDrafts } : {}),
            ...(wasSelected
              ? {
                  selectedWorktreeByProject: {
                    ...state.selectedWorktreeByProject,
                    [projectId]: null
                  }
                }
              : {}),
            ...(nextProj && nextProj !== prevProj
              ? {
                  byProject: {
                    ...state.byProject,
                    [projectId]: nextProj
                  }
                }
              : {})
          }
        })
        if (shouldPersist) {
          scheduleProjectPersist(projectId)
        }
        return true
      },

      syncAvailableWorktrees(projectId, worktrees) {
        if (!projectId || !Array.isArray(worktrees) || worktrees.length === 0) {
          return []
        }
        // Only reconcile against a valid git worktree list that includes the main repository entry
        if (!worktrees.some((wt) => wt.isMain)) {
          return []
        }

        const liveWorktreeKeys = new Set<string>()
        for (const wt of worktrees) {
          if (wt.missing || wt.prunable) continue
          const key = normalizeWorktreePathForCompare(wt.path)
          if (key) liveWorktreeKeys.add(key)
        }

        const staleByKey = new Map<string, string>()
        const recordCandidate = (rawPath: string | null | undefined) => {
          const trimmed = typeof rawPath === 'string' ? rawPath.trim() : ''
          if (!trimmed) return
          const key = normalizeWorktreePathForCompare(trimmed)
          if (!key || liveWorktreeKeys.has(key) || staleByKey.has(key)) return
          staleByKey.set(key, trimmed)
        }

        const state = get()
        recordCandidate(state.selectedWorktreeByProject[projectId])

        const proj = state.byProject[projectId]
        if (proj) {
          for (const tab of proj.tabs) {
            if (!tab.id.startsWith('builtin:') && !tab.isExternal) {
              recordCandidate(tab.worktreePath)
            }
          }
        }

        for (const draft of Object.values(state.quickEditDrafts)) {
          if (draft.projectId === projectId && draft.worktreePath) {
            recordCandidate(draft.worktreePath)
          }
        }

        const removedPaths: string[] = []
        for (const stalePath of staleByKey.values()) {
          if (get().handleWorktreeRemoved(projectId, stalePath)) {
            removedPaths.push(stalePath)
          }
        }
        return removedPaths
      },

      toggleEditorLineWrap() {
        set((state) => {
          const nextWrap = !state.editorLineWrap
          saveWorkbenchEditorPrefs(storage, {
            editorLineWrap: nextWrap,
            diffCollapseUnchanged: state.diffCollapseUnchanged
          })
          return { editorLineWrap: nextWrap }
        })
      },

      toggleDiffCollapseUnchanged() {
        set((state) => {
          const nextCollapse = !state.diffCollapseUnchanged
          saveWorkbenchEditorPrefs(storage, {
            editorLineWrap: state.editorLineWrap,
            diffCollapseUnchanged: nextCollapse
          })
          return { diffCollapseUnchanged: nextCollapse }
        })
      },

      setEditorPrefs(prefs) {
        set((state) => {
          const nextWrap =
            typeof prefs.editorLineWrap === 'boolean'
              ? prefs.editorLineWrap
              : state.editorLineWrap
          const nextCollapse =
            typeof prefs.diffCollapseUnchanged === 'boolean'
              ? prefs.diffCollapseUnchanged
              : state.diffCollapseUnchanged
          if (
            nextWrap === state.editorLineWrap &&
            nextCollapse === state.diffCollapseUnchanged
          ) {
            return state
          }
          saveWorkbenchEditorPrefs(storage, {
            editorLineWrap: nextWrap,
            diffCollapseUnchanged: nextCollapse
          })
          return {
            editorLineWrap: nextWrap,
            diffCollapseUnchanged: nextCollapse
          }
        })
      },

      pruneEntities(validProjectIds, validSessionIds) {
        for (const [projectId, timer] of pendingPersistTimers.entries()) {
          if (!validProjectIds.has(projectId)) {
            clearTimeout(timer)
            pendingPersistTimers.delete(projectId)
          }
        }
        for (const map of [
          fileHistorySeqByProject,
          vcsRefreshSeqByProject,
          vcsLogSeqByProject,
          docOpenSeqByProject,
          treeRefreshSeqByProject,
          ensureTerminalInFlightByProject,
          ensureTerminalShouldCreateByProject,
          createTerminalInFlightCountByProject,
          projectGenerationByProject,
          scopeGenerationByProject
        ] as const) {
          for (const projectId of map.keys()) {
            if (!validProjectIds.has(projectId)) {
              map.delete(projectId)
            }
          }
        }
        for (const map of [dirLoadSeqByKey, previewSeqByKey, diffTabSeqByKey] as const) {
          for (const compositeKey of map.keys()) {
            const sep = compositeKey.indexOf('\0')
            const projectId = sep >= 0 ? compositeKey.slice(0, sep) : compositeKey
            if (!validProjectIds.has(projectId)) {
              map.delete(compositeKey)
            }
          }
        }
        for (const sessionId of sessionDiffSeqBySession.keys()) {
          if (!validSessionIds.has(sessionId)) {
            sessionDiffSeqBySession.delete(sessionId)
            sessionDiffInFlightBySession.delete(sessionId)
          }
        }
        for (const sessionId of sessionGenerationBySession.keys()) {
          if (!validSessionIds.has(sessionId)) {
            sessionGenerationBySession.delete(sessionId)
          }
        }
        set((state) => {
          let projectsChanged = false
          const nextByProject: Record<string, ProjectWorkbenchState> = {}
          for (const [pid, pState] of Object.entries(state.byProject)) {
            if (validProjectIds.has(pid)) {
              nextByProject[pid] = pState
            } else {
              projectsChanged = true
            }
          }
          let selectedWorktreesChanged = false
          const nextSelectedWorktrees: Record<string, string | null> = {}
          for (const [pid, wt] of Object.entries(state.selectedWorktreeByProject)) {
            if (validProjectIds.has(pid)) {
              nextSelectedWorktrees[pid] = wt
            } else {
              selectedWorktreesChanged = true
            }
          }
          let sessionsChanged = false
          const nextSessionDiffs: Record<string, FileDiffSummary[]> = {}
          for (const [sid, diffs] of Object.entries(state.sessionDiffsBySession)) {
            if (validSessionIds.has(sid)) {
              nextSessionDiffs[sid] = diffs
            } else {
              sessionsChanged = true
            }
          }
          const nextDrafts = pruneQuickEditDraftsByProjects(state.quickEditDrafts, validProjectIds)
          const draftsChanged = nextDrafts !== state.quickEditDrafts
          if (!projectsChanged && !sessionsChanged && !selectedWorktreesChanged && !draftsChanged)
            return state
          return {
            ...(projectsChanged ? { byProject: nextByProject } : {}),
            ...(selectedWorktreesChanged ? { selectedWorktreeByProject: nextSelectedWorktrees } : {}),
            ...(sessionsChanged ? { sessionDiffsBySession: nextSessionDiffs } : {}),
            ...(draftsChanged ? { quickEditDrafts: nextDrafts } : {})
          }
        })
      },

      resetProject(projectId, projectSessionIds) {
        // Bump monotonic per-project generation BEFORE clearing seq maps so any in-flight
        // requests started against the previous rootPath can never collide with seq=1 after reset.
        projectGenerationByProject.set(projectId, getProjectGen(projectId) + 1)
        scopeGenerationByProject.set(projectId, getScopeGen(projectId) + 1)
        const timer = pendingPersistTimers.get(projectId)
        if (timer !== undefined) {
          clearTimeout(timer)
          pendingPersistTimers.delete(projectId)
        }
        if (storage) {
          savePersistedWorkbenchMeta(
            storage,
            projectId,
            serializeProjectWorkbenchMeta({
              tabs: [],
              activeTabId: 'builtin:hub',
              expandedDirs: {},
              tabScrollById: {}
            })
          )
        }
        for (const map of [
          fileHistorySeqByProject,
          vcsRefreshSeqByProject,
          vcsLogSeqByProject,
          docOpenSeqByProject,
          treeRefreshSeqByProject,
          ensureTerminalInFlightByProject,
          ensureTerminalShouldCreateByProject,
          createTerminalInFlightCountByProject
        ] as const) {
          map.delete(projectId)
        }
        const prefix = `${projectId}\0`
        for (const map of [dirLoadSeqByKey, previewSeqByKey, diffTabSeqByKey] as const) {
          for (const compositeKey of map.keys()) {
            if (compositeKey.startsWith(prefix)) {
              map.delete(compositeKey)
            }
          }
        }
        const sessionIdSet = projectSessionIds ? new Set(projectSessionIds) : null
        if (sessionIdSet && sessionIdSet.size > 0) {
          for (const sid of sessionIdSet) {
            sessionGenerationBySession.set(sid, getSessionGen(sid) + 1)
            sessionDiffSeqBySession.delete(sid)
            sessionDiffInFlightBySession.delete(sid)
          }
        }
        set((state) => {
          const hadProject = projectId in state.byProject
          let nextByProject = state.byProject
          if (hadProject) {
            nextByProject = { ...state.byProject }
            delete nextByProject[projectId]
          }
          const hadSelectedWt = projectId in state.selectedWorktreeByProject
          let nextSelectedWt = state.selectedWorktreeByProject
          if (hadSelectedWt) {
            nextSelectedWt = { ...state.selectedWorktreeByProject }
            delete nextSelectedWt[projectId]
          }
          let nextSessionDiffs = state.sessionDiffsBySession
          let diffsChanged = false
          if (sessionIdSet && sessionIdSet.size > 0) {
            const copy = { ...state.sessionDiffsBySession }
            for (const sid of sessionIdSet) {
              if (sid in copy) {
                delete copy[sid]
                diffsChanged = true
              }
            }
            if (diffsChanged) {
              nextSessionDiffs = copy
            }
          }
          const nextDrafts = removeProjectQuickEditDrafts(state.quickEditDrafts, projectId)
          const draftsChanged = nextDrafts !== state.quickEditDrafts
          if (!hadProject && !hadSelectedWt && !diffsChanged && !draftsChanged) return state
          return {
            ...(hadProject ? { byProject: nextByProject } : {}),
            ...(hadSelectedWt ? { selectedWorktreeByProject: nextSelectedWt } : {}),
            ...(diffsChanged ? { sessionDiffsBySession: nextSessionDiffs } : {}),
            ...(draftsChanged ? { quickEditDrafts: nextDrafts } : {})
          }
        })
      },

      reset() {
        storeGeneration += 1
        if (beforeUnloadHandler && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('beforeunload', beforeUnloadHandler)
          beforeUnloadHandler = null
        }
        for (const timer of pendingPersistTimers.values()) {
          clearTimeout(timer)
        }
        pendingPersistTimers.clear()
        fileHistorySeqByProject.clear()
        vcsRefreshSeqByProject.clear()
        vcsLogSeqByProject.clear()
        docOpenSeqByProject.clear()
        dirLoadSeqByKey.clear()
        treeRefreshSeqByProject.clear()
        previewSeqByKey.clear()
        diffTabSeqByKey.clear()
        sessionDiffSeqBySession.clear()
        sessionDiffInFlightBySession.clear()
        ensureTerminalInFlightByProject.clear()
        ensureTerminalShouldCreateByProject.clear()
        createTerminalInFlightCountByProject.clear()
        projectGenerationByProject.clear()
        scopeGenerationByProject.clear()
        sessionGenerationBySession.clear()
        set({
          byProject: {},
          selectedWorktreeByProject: {},
          sessionDiffsBySession: {},
          quickEditDrafts: {}
        })
      },

      async refreshSessionDiffs(sessionId, opts) {
        if (!sessionId || typeof deps.listSessionDiffs !== 'function') {
          return []
        }
        if (!opts?.force) {
          const existingInFlight = sessionDiffInFlightBySession.get(sessionId)
          if (existingInFlight) {
            return existingInFlight
          }
        }
        const gen = storeGeneration
        const sessionGen = getSessionGen(sessionId)
        const seq = (sessionDiffSeqBySession.get(sessionId) ?? 0) + 1
        sessionDiffSeqBySession.set(sessionId, seq)

        const task = deps
          .listSessionDiffs(sessionId)
          .then((list) => {
            if (
              gen === storeGeneration &&
              getSessionGen(sessionId) === sessionGen &&
              sessionDiffSeqBySession.get(sessionId) === seq
            ) {
              set((state) => ({
                sessionDiffsBySession: {
                  ...state.sessionDiffsBySession,
                  [sessionId]: list
                }
              }))
            }
            return list
          })
          .catch(() => {
            if (
              gen === storeGeneration &&
              getSessionGen(sessionId) === sessionGen &&
              sessionDiffSeqBySession.get(sessionId) === seq
            ) {
              set((state) => ({
                sessionDiffsBySession: {
                  ...state.sessionDiffsBySession,
                  [sessionId]: state.sessionDiffsBySession[sessionId] ?? []
                }
              }))
            }
            return get().sessionDiffsBySession[sessionId] ?? []
          })
          .finally(() => {
            if (
              gen === storeGeneration &&
              getSessionGen(sessionId) === sessionGen &&
              sessionDiffInFlightBySession.get(sessionId) === task
            ) {
              sessionDiffInFlightBySession.delete(sessionId)
            }
          })

        sessionDiffInFlightBySession.set(sessionId, task)
        return task
      },

      ensureProject(projectId) {
        const existing = get().byProject[projectId]
        if (existing) return existing
        const created = defaultProjectState(storage, projectId)
        set((state) => ({ byProject: { ...state.byProject, [projectId]: created } }))
        return created
      },

      setActiveTab(projectId, tabId) {
        bumpDocOpenSeq(projectId)
        updateProjectState(projectId, (prev) => {
          let resolvedTabId = tabId
          if (tabId === 'builtin:diff') {
            const closables = prev.tabs.filter((t) => !t.id.startsWith('builtin:'))
            if (closables.length > 0) {
              const preferred =
                prev.lastActiveDocTabId &&
                closables.some((t) => t.id === prev.lastActiveDocTabId)
                  ? prev.lastActiveDocTabId
                  : closables[closables.length - 1].id
              resolvedTabId = preferred
            }
          }

          const tab = prev.tabs.find((t) => t.id === resolvedTabId)
          let diffCacheOrder = prev.diffCacheOrder
          let previewCacheOrder = prev.previewCacheOrder

          if (tab?.kind === 'diff') {
            const key = resolveDiffTabCacheKey(tab)
            if (key && prev.diffViewByKey[key]) {
              diffCacheOrder = lruTouch(diffCacheOrder, key)
            }
          } else if (tab?.kind === 'preview' && tab.relPath) {
            const cacheKey = resolvePreviewTabCacheKey(tab)
            if (cacheKey && prev.fileContentByPath[cacheKey]) {
              previewCacheOrder = lruTouch(previewCacheOrder, cacheKey)
            }
          }

          const lastActiveDocTabId = !resolvedTabId.startsWith('builtin:')
            ? resolvedTabId
            : prev.lastActiveDocTabId

          return {
            ...prev,
            activeTabId: resolvedTabId,
            lastActiveDocTabId,
            diffCacheOrder,
            previewCacheOrder
          }
        })
      },

      openActivityTab(projectId) {
        if (!projectId) return
        options?.onRevealWorkbench?.()
        get().setActiveTab(projectId, 'builtin:activity')
      },

      closeTab(projectId, tabId) {
        if (tabId.startsWith('builtin:')) return
        closeProjectTabsMatching(projectId, (tab) => tab.id === tabId)
      },

      closeOtherTabs(projectId, keepTabId) {
        closeProjectTabsMatching(projectId, (tab) => tab.id !== keepTabId)
      },

      closeTabsToRight(projectId, fromTabId) {
        const proj = get().byProject[projectId]
        if (!proj) return
        const pivotIndex = proj.tabs.findIndex((t) => t.id === fromTabId)
        if (pivotIndex < 0) return
        closeProjectTabsMatching(projectId, (_tab, idx) => idx > pivotIndex)
      },

      closeAllClosableTabs(projectId) {
        closeProjectTabsMatching(projectId, () => true)
      },

      setTabScroll(projectId, tabId, scrollTop, scrollLeft = 0) {
        const safeTop = Number.isFinite(scrollTop) && scrollTop > 0 ? scrollTop : 0
        const safeLeft = Number.isFinite(scrollLeft) && scrollLeft > 0 ? scrollLeft : 0
        updateProjectState(projectId, (prev) => {
          const cur = prev.tabScrollById[tabId]
          if (cur && cur.scrollTop === safeTop && cur.scrollLeft === safeLeft) {
            return prev
          }
          return {
            ...prev,
            tabScrollById: {
              ...prev.tabScrollById,
              [tabId]: { scrollTop: safeTop, scrollLeft: safeLeft, updatedAt: Date.now() }
            }
          }
        })
      },

      markTabJumpConsumed(projectId, tabId, nonce) {
        updateProjectState(projectId, (prev) => ({
          ...prev,
          tabs: prev.tabs.map((tab) =>
            tab.id === tabId && tab.jumpNonce === nonce
              ? { ...tab, jumpConsumedNonce: nonce }
              : tab
          )
        }))
      },

      async loadDirectory(projectId, relDir = '') {
        const gen = storeGeneration
        const projGen = getProjectGen(projectId)
        const scopeGen = getScopeGen(projectId)
        const worktreePath = getSelectedWorktree(projectId)
        const dirKey = `${projectId}\0${relDir}`
        const seq = (dirLoadSeqByKey.get(dirKey) ?? 0) + 1
        dirLoadSeqByKey.set(dirKey, seq)
        updateProjectState(projectId, (prev) => {
          const nextErrors = { ...prev.dirErrors }
          delete nextErrors[relDir]
          return {
            ...prev,
            loadingDirs: { ...prev.loadingDirs, [relDir]: true },
            dirErrors: nextErrors
          }
        })
        try {
          const entries = worktreePath
            ? await deps.listDirectory(projectId, relDir, worktreePath)
            : await deps.listDirectory(projectId, relDir)
          if (
            !isScopeCurrent(projectId, gen, projGen, scopeGen) ||
            dirLoadSeqByKey.get(dirKey) !== seq
          )
            return
          updateProjectState(projectId, (prev) => {
            const nextLoading = { ...prev.loadingDirs }
            delete nextLoading[relDir]
            const nextErrors = { ...prev.dirErrors }
            delete nextErrors[relDir]
            return {
              ...prev,
              treeByDir: { ...prev.treeByDir, [relDir]: entries },
              loadingDirs: nextLoading,
              dirErrors: nextErrors
            }
          })
        } catch (err) {
          if (
            !isScopeCurrent(projectId, gen, projGen, scopeGen) ||
            dirLoadSeqByKey.get(dirKey) !== seq
          )
            return
          const message = err instanceof Error ? err.message : String(err)
          updateProjectState(projectId, (prev) => {
            const nextLoading = { ...prev.loadingDirs }
            delete nextLoading[relDir]
            return {
              ...prev,
              loadingDirs: nextLoading,
              dirErrors: { ...prev.dirErrors, [relDir]: message }
            }
          })
          throw err
        }
      },

      async refreshDirectoryTree(projectId) {
        const gen = storeGeneration
        const projGen = getProjectGen(projectId)
        const scopeGen = getScopeGen(projectId)
        const worktreePath = getSelectedWorktree(projectId)
        const treeSeq = (treeRefreshSeqByProject.get(projectId) ?? 0) + 1
        treeRefreshSeqByProject.set(projectId, treeSeq)
        const current = get().ensureProject(projectId)
        const expandedKeys = Object.keys(current.expandedDirs)
          .filter((dir) => Boolean(current.expandedDirs[dir]) && dir !== '')
          .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
        const dirsToFetch = ['', ...expandedKeys]

        const results = await Promise.allSettled(
          dirsToFetch.map(async (dir) => ({
            dir,
            entries: worktreePath
              ? await deps.listDirectory(projectId, dir, worktreePath)
              : await deps.listDirectory(projectId, dir)
          }))
        )
        if (
          !isScopeCurrent(projectId, gen, projGen, scopeGen) ||
          treeRefreshSeqByProject.get(projectId) !== treeSeq
        )
          return

        updateProjectState(projectId, (prev) => {
          const nextTreeByDir: Record<string, FileTreeEntry[]> = { ...prev.treeByDir }
          const nextExpandedDirs: Record<string, boolean> = { ...prev.expandedDirs }
          const nextDirErrors: Record<string, string> = { ...prev.dirErrors }
          const nextLoadingDirs: Record<string, boolean> = { ...prev.loadingDirs }
          const removedDirs = new Set<string>()

          results.forEach((result, idx) => {
            const dir = dirsToFetch[idx]
            delete nextLoadingDirs[dir]
            if (result.status === 'fulfilled') {
              nextTreeByDir[dir] = result.value.entries
              delete nextDirErrors[dir]
            } else if (dir === '') {
              nextDirErrors[''] =
                result.reason instanceof Error ? result.reason.message : String(result.reason)
            } else {
              removedDirs.add(dir)
            }
          })

          // Verify each expanded subdir still exists as a directory in its refreshed parent
          for (const dir of expandedKeys) {
            if (removedDirs.has(dir)) continue
            const slash = dir.lastIndexOf('/')
            const parentDir = slash >= 0 ? dir.slice(0, slash) : ''
            const parentEntries = nextTreeByDir[parentDir]
            if (parentEntries) {
              const stillExists = parentEntries.some(
                (entry) => entry.isDirectory && entry.relPath === dir
              )
              if (!stillExists) {
                removedDirs.add(dir)
              }
            }
          }

          if (removedDirs.size > 0) {
            const isRemovedOrDescendant = (pathKey: string): boolean => {
              if (removedDirs.has(pathKey)) return true
              for (const removed of removedDirs) {
                if (pathKey.startsWith(`${removed}/`)) return true
              }
              return false
            }

            for (const key of Object.keys(nextExpandedDirs)) {
              if (isRemovedOrDescendant(key)) {
                delete nextExpandedDirs[key]
              }
            }
            for (const key of Object.keys(nextTreeByDir)) {
              if (key !== '' && isRemovedOrDescendant(key)) {
                delete nextTreeByDir[key]
              }
            }
            for (const key of Object.keys(nextDirErrors)) {
              if (key !== '' && isRemovedOrDescendant(key)) {
                delete nextDirErrors[key]
              }
            }
          }

          return {
            ...prev,
            treeByDir: nextTreeByDir,
            expandedDirs: nextExpandedDirs,
            loadingDirs: nextLoadingDirs,
            dirErrors: nextDirErrors
          }
        })
      },

      async toggleDirectory(projectId, relDir) {
        const state = get().ensureProject(projectId)
        const isExpanded = Boolean(state.expandedDirs[relDir])
        if (isExpanded) {
          updateProjectState(projectId, (prev) => {
            const nextExpanded = { ...prev.expandedDirs }
            delete nextExpanded[relDir]
            return { ...prev, expandedDirs: nextExpanded }
          })
          return
        }

        updateProjectState(projectId, (prev) => ({
          ...prev,
          expandedDirs: { ...prev.expandedDirs, [relDir]: true }
        }))
        if (!state.treeByDir[relDir] || state.dirErrors[relDir]) {
          try {
            await get().loadDirectory(projectId, relDir)
          } catch {
            // Error is persisted in dirErrors[relDir] for inline display & retry
          }
        }
      },

      collapseDirectory(projectId, relDir) {
        updateProjectState(projectId, (prev) => {
          if (!prev.expandedDirs[relDir]) return prev
          const nextExpanded = { ...prev.expandedDirs }
          delete nextExpanded[relDir]
          return { ...prev, expandedDirs: nextExpanded }
        })
      },

      collapseAllDirectories(projectId) {
        updateProjectState(projectId, (prev) => ({
          ...prev,
          expandedDirs: {}
        }))
      },

      async revealFileInTree(projectId, relPath) {
        const gen = storeGeneration
        const projGen = getProjectGen(projectId)
        const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
        if (!normalized || normalized === '..' || normalized.startsWith('../')) return false
        const state = get().ensureProject(projectId)
        const ancestors = getAncestorDirs(normalized)
        const parentDir = ancestors[ancestors.length - 1] ?? ''
        const missing = ancestors.filter((dir) => !state.treeByDir[dir])

        if (missing.length > 0) {
          await Promise.allSettled(missing.map((dir) => get().loadDirectory(projectId, dir)))
          if (!isProjectCurrent(projectId, gen, projGen)) return false
        }

        const hasTargetInParent = (): boolean => {
          const latest = get().byProject[projectId]
          const entries = latest?.treeByDir[parentDir]
          return Boolean(entries?.some((entry) => entry.relPath === normalized))
        }

        // Force-refresh parent (and missing chain) if target isn't in cached entries
        if (!hasTargetInParent()) {
          const dirsToRefresh = missing.includes(parentDir)
            ? ancestors.filter((dir) => dir !== parentDir)
            : [...ancestors]
          if (dirsToRefresh.length > 0) {
            await Promise.allSettled(dirsToRefresh.map((dir) => get().loadDirectory(projectId, dir)))
            if (!isProjectCurrent(projectId, gen, projGen)) return false
          }
          if (!hasTargetInParent() && !dirsToRefresh.includes(parentDir)) {
            await Promise.allSettled([get().loadDirectory(projectId, parentDir)])
            if (!isProjectCurrent(projectId, gen, projGen)) return false
          }
        }

        if (!isProjectCurrent(projectId, gen, projGen) || !hasTargetInParent()) {
          return false
        }

        const nonce = allocateNonce()
        updateProjectState(projectId, (prev) => {
          const nextExpanded = { ...prev.expandedDirs }
          for (const dir of ancestors) {
            if (dir) nextExpanded[dir] = true
          }
          return {
            ...prev,
            activeTabId: 'builtin:files',
            expandedDirs: nextExpanded,
            revealRequest: { relPath: normalized, nonce }
          }
        })
        return true
      },

      clearRevealRequest(projectId) {
        updateProjectState(projectId, (prev) =>
          prev.revealRequest ? { ...prev, revealRequest: null } : prev
        )
      },

      async openFilePreview(projectId, relPath, opts) {
        const gen = storeGeneration
        const projGen = getProjectGen(projectId)
        const scopeGen = getScopeGen(projectId)
        const normalizedRelPath = normalizePreviewRelPath(relPath)
        const hasExplicitWorktree = opts?.worktreePath !== undefined
        const worktreePath = hasExplicitWorktree
          ? opts.worktreePath?.trim() || null
          : getSelectedWorktree(projectId)
        const openSeq = bumpDocOpenSeq(projectId)
        const { key: previewSeqKey, seq: previewSeq } = bumpPreviewSeq(
          projectId,
          normalizedRelPath,
          worktreePath,
          false
        )
        const content = worktreePath
          ? await deps.readProjectFile(projectId, normalizedRelPath, worktreePath)
          : await deps.readProjectFile(projectId, normalizedRelPath)
        const scopeValid = hasExplicitWorktree
          ? isProjectCurrent(projectId, gen, projGen)
          : isScopeCurrent(projectId, gen, projGen, scopeGen)
        if (
          !scopeValid ||
          docOpenSeqByProject.get(projectId) !== openSeq ||
          previewSeqByKey.get(previewSeqKey) !== previewSeq
        ) {
          return
        }
        const tabId = makePreviewTabId(normalizedRelPath, worktreePath, false)
        const cacheKey = makePreviewCacheKey(normalizedRelPath, worktreePath, false)
        const scopeKey = makeQuickEditScopeKey(projectId, worktreePath, normalizedRelPath)
        const fileName = normalizedRelPath.split('/').pop() || normalizedRelPath
        const hasLineTarget = opts?.startLine !== undefined && opts.startLine > 0
        const jumpNonce = hasLineTarget ? allocateNonce() : undefined
        updateProjectState(projectId, (prev) => {
          const exists = prev.tabs.some((t) => t.id === tabId)
          const nextTab: WorkbenchTab = {
            id: tabId,
            kind: 'preview',
            title: fileName,
            relPath: normalizedRelPath,
            worktreePath: worktreePath ?? null,
            startLine: hasLineTarget ? opts?.startLine : undefined,
            endLine: hasLineTarget ? opts?.endLine : undefined,
            jumpNonce,
            jumpConsumedNonce: undefined
          }
          const tabs = exists
            ? prev.tabs.map((t) => (t.id === tabId ? nextTab : t))
            : [...prev.tabs, nextTab]
          const lru = putPreviewCacheWithBudget(
            prev.fileContentByPath,
            prev.previewCacheOrder,
            cacheKey,
            content,
            maxPreviewCache,
            new Set([cacheKey])
          )
          const nextScroll = hasLineTarget ? { ...prev.tabScrollById } : prev.tabScrollById
          if (hasLineTarget) {
            delete nextScroll[tabId]
          }
          return {
            ...prev,
            tabs,
            activeTabId: tabId,
            lastActiveDocTabId: tabId,
            tabScrollById: nextScroll,
            fileContentByPath: lru.cache,
            previewCacheOrder: lru.order
          }
        })
        set((state) => {
          if (!(scopeKey in state.quickEditDrafts)) return state
          const nextDrafts = notifyQuickEditExternalDiskSnapshot(
            state.quickEditDrafts,
            scopeKey,
            content
          )
          return nextDrafts === state.quickEditDrafts ? state : { quickEditDrafts: nextDrafts }
        })
        options?.onRevealWorkbench?.()
      },

      async openExternalFilePreview(projectId, rawHref, opts) {
        if (typeof deps.readExternalFile !== 'function') {
          throw new Error('当前环境不支持读取工作区外本地文件')
        }
        const gen = storeGeneration
        const projGen = getProjectGen(projectId)
        const openSeq = bumpDocOpenSeq(projectId)
        const content = await deps.readExternalFile(rawHref)
        if (!isProjectCurrent(projectId, gen, projGen) || docOpenSeqByProject.get(projectId) !== openSeq) {
          return content
        }
        if (content.isBinary && !content.imagePreview && opts?.openTabWhenBinary === false) {
          return content
        }
        const key = content.relPath
        bumpPreviewSeq(projectId, key, null, true)
        const tabId = makePreviewTabId(key, null, true)
        const cacheKey = makePreviewCacheKey(key, null, true)
        const fileName = key.split('/').pop() || key
        const startLine = opts?.startLine ?? content.startLine
        const endLine = opts?.endLine ?? content.endLine
        const hasLineTarget = startLine !== undefined && startLine > 0
        const jumpNonce = hasLineTarget ? allocateNonce() : undefined
        updateProjectState(projectId, (prev) => {
          const exists = prev.tabs.some((t) => t.id === tabId)
          const nextTab: WorkbenchTab = {
            id: tabId,
            kind: 'preview',
            title: fileName,
            relPath: key,
            isExternal: true,
            startLine: hasLineTarget ? startLine : undefined,
            endLine: hasLineTarget ? endLine : undefined,
            jumpNonce,
            jumpConsumedNonce: undefined
          }
          const tabs = exists
            ? prev.tabs.map((t) => (t.id === tabId ? nextTab : t))
            : [...prev.tabs, nextTab]
          const lru = putPreviewCacheWithBudget(
            prev.fileContentByPath,
            prev.previewCacheOrder,
            cacheKey,
            content,
            maxPreviewCache,
            new Set([cacheKey])
          )
          const nextScroll = hasLineTarget ? { ...prev.tabScrollById } : prev.tabScrollById
          if (hasLineTarget) {
            delete nextScroll[tabId]
          }
          return {
            ...prev,
            tabs,
            activeTabId: tabId,
            lastActiveDocTabId: tabId,
            tabScrollById: nextScroll,
            fileContentByPath: lru.cache,
            previewCacheOrder: lru.order
          }
        })
        options?.onRevealWorkbench?.()
        return content
      },

      async refreshFilePreview(projectId, relPath, opts) {
        const gen = storeGeneration
        const projGen = getProjectGen(projectId)
        const proj = get().byProject[projectId]
        const normalizedRel = normalizePreviewRelPath(relPath)

        let isExternal = opts?.isExternal === true
        let worktreePath: string | null = null
        if (isExternal) {
          worktreePath = null
        } else if (opts?.worktreePath !== undefined) {
          worktreePath = opts.worktreePath?.trim() || null
        } else {
          const activeTab = proj?.tabs.find((t) => t.id === proj.activeTabId)
          if (
            activeTab?.kind === 'preview' &&
            activeTab.relPath &&
            (activeTab.isExternal
              ? activeTab.relPath === relPath
              : normalizePreviewRelPath(activeTab.relPath) === normalizedRel)
          ) {
            isExternal = Boolean(activeTab.isExternal)
            worktreePath = isExternal
              ? null
              : activeTab.worktreePath !== undefined
                ? activeTab.worktreePath
                : getSelectedWorktree(projectId)
          } else {
            const selectedWtKey = canonicalizeWorktreeScope(getSelectedWorktree(projectId))
            const matchingTabs = (proj?.tabs ?? []).filter(
              (t) =>
                t.kind === 'preview' &&
                t.relPath &&
                (t.isExternal
                  ? t.relPath === relPath
                  : normalizePreviewRelPath(t.relPath) === normalizedRel)
            )
            const matchedInScope =
              matchingTabs.find(
                (t) => !t.isExternal && canonicalizeWorktreeScope(t.worktreePath) === selectedWtKey
              ) ?? (matchingTabs.length === 1 ? matchingTabs[0] : undefined)
            if (matchedInScope?.isExternal) {
              isExternal = true
              worktreePath = null
            } else if (matchedInScope && matchedInScope.worktreePath !== undefined) {
              worktreePath = matchedInScope.worktreePath
            } else {
              worktreePath = getSelectedWorktree(projectId)
            }
          }
        }

        const effectiveRelPath = isExternal ? relPath : normalizedRel
        const cacheKey = makePreviewCacheKey(effectiveRelPath, worktreePath, isExternal)
        const { key: previewSeqKey, seq: previewSeq } = bumpPreviewSeq(
          projectId,
          effectiveRelPath,
          worktreePath,
          isExternal
        )
        const content = isExternal
          ? typeof deps.readExternalFile === 'function'
            ? await deps.readExternalFile(effectiveRelPath)
            : (() => {
                throw new Error('当前环境不支持读取工作区外本地文件')
              })()
          : worktreePath
            ? await deps.readProjectFile(projectId, effectiveRelPath, worktreePath)
            : await deps.readProjectFile(projectId, effectiveRelPath)
        if (
          !isProjectCurrent(projectId, gen, projGen) ||
          previewSeqByKey.get(previewSeqKey) !== previewSeq
        ) {
          return
        }
        updateProjectState(projectId, (prev) => {
          const pinned = activePinnedPreviewPaths(prev)
          pinned.add(cacheKey)
          const lru = putPreviewCacheWithBudget(
            prev.fileContentByPath,
            prev.previewCacheOrder,
            cacheKey,
            content,
            maxPreviewCache,
            pinned
          )
          return {
            ...prev,
            fileContentByPath: lru.cache,
            previewCacheOrder: lru.order
          }
        })
        if (!isExternal) {
          const scopeKey = makeQuickEditScopeKey(projectId, worktreePath, effectiveRelPath)
          set((state) => {
            if (!(scopeKey in state.quickEditDrafts)) return state
            const nextDrafts = notifyQuickEditExternalDiskSnapshot(
              state.quickEditDrafts,
              scopeKey,
              content
            )
            return nextDrafts === state.quickEditDrafts ? state : { quickEditDrafts: nextDrafts }
          })
        }
      },

      async rehydratePreviewTab(projectId, tabId) {
        const gen = storeGeneration
        const projGen = getProjectGen(projectId)
        const state = get().byProject[projectId]
        const tab = state?.tabs.find((t) => t.id === tabId)
        if (!tab || tab.kind !== 'preview' || !tab.relPath) return

        const isExternal = Boolean(tab.isExternal)
        const tabWorktreePath = isExternal
          ? null
          : tab.worktreePath !== undefined
            ? tab.worktreePath?.trim() || null
            : getSelectedWorktree(projectId)
        const effectiveRelPath = isExternal ? tab.relPath : normalizePreviewRelPath(tab.relPath)
        const cacheKey = makePreviewCacheKey(effectiveRelPath, tabWorktreePath, isExternal)
        if (state.fileContentByPath[cacheKey]) return

        const { key: previewSeqKey, seq: previewSeq } = bumpPreviewSeq(
          projectId,
          effectiveRelPath,
          tabWorktreePath,
          isExternal
        )
        const content = isExternal
          ? typeof deps.readExternalFile === 'function'
            ? await deps.readExternalFile(effectiveRelPath)
            : (() => {
                throw new Error('当前环境不支持读取工作区外本地文件')
              })()
          : tabWorktreePath
            ? await deps.readProjectFile(projectId, effectiveRelPath, tabWorktreePath)
            : await deps.readProjectFile(projectId, effectiveRelPath)
        if (
          !isProjectCurrent(projectId, gen, projGen) ||
          previewSeqByKey.get(previewSeqKey) !== previewSeq
        ) {
          return
        }
        updateProjectState(projectId, (prev) => {
          if (!prev.tabs.some((t) => t.id === tabId)) return prev
          const pinned = activePinnedPreviewPaths(prev)
          pinned.add(cacheKey)
          const lru = putPreviewCacheWithBudget(
            prev.fileContentByPath,
            prev.previewCacheOrder,
            cacheKey,
            content,
            maxPreviewCache,
            pinned
          )
          return {
            ...prev,
            fileContentByPath: lru.cache,
            previewCacheOrder: lru.order
          }
        })
        if (!isExternal) {
          const scopeKey = makeQuickEditScopeKey(projectId, tabWorktreePath, effectiveRelPath)
          set((stateNow) => {
            if (!(scopeKey in stateNow.quickEditDrafts)) return stateNow
            const nextDrafts = notifyQuickEditExternalDiskSnapshot(
              stateNow.quickEditDrafts,
              scopeKey,
              content
            )
            return nextDrafts === stateNow.quickEditDrafts
              ? stateNow
              : { quickEditDrafts: nextDrafts }
          })
        }
      },

      async openDiffTab(projectId, relPath, opts, entryHunk) {
        const gen = storeGeneration
        const projGen = getProjectGen(projectId)
        const scopeGen = getScopeGen(projectId)
        const worktreePath =
          opts.worktreePath !== undefined ? opts.worktreePath : getSelectedWorktree(projectId)
        const openSeq = bumpDocOpenSeq(projectId)
        const tabId = `diff:${relPath}`
        bumpDiffTabSeq(projectId, tabId)
        const originTabId = get().byProject[projectId]?.activeTabId
        const diffOpts = worktreePath ? { ...opts, worktreePath } : opts
        const view = await deps.getFileDiff(projectId, relPath, diffOpts)
        if (
          !isScopeCurrent(projectId, gen, projGen, scopeGen) ||
          docOpenSeqByProject.get(projectId) !== openSeq
        )
          return
        if (entryHunk && get().byProject[projectId]?.activeTabId !== originTabId) return
        const fileName = relPath.split('/').pop() || relPath
        const key = makeDiffViewKey(relPath, opts.source, opts.sessionId)
        updateProjectState(projectId, (prev) => {
          const exists = prev.tabs.some((t) => t.id === tabId)
          const nextTab: WorkbenchTab = {
            id: tabId,
            kind: 'diff',
            title: `Diff: ${fileName}`,
            relPath,
            worktreePath: worktreePath ?? null,
            ...(entryHunk && { entryHunk, jumpNonce: allocateNonce() }),
            baselineSource: opts.source,
            baselineSessionId: opts.sessionId ?? null
          }
          const tabs = exists
            ? prev.tabs.map((t) => (t.id === tabId ? nextTab : t))
            : [...prev.tabs, nextTab]
          const lru = lruPut(
            prev.diffViewByKey,
            prev.diffCacheOrder,
            key,
            view,
            maxDiffCache,
            new Set([key])
          )
          return {
            ...prev,
            tabs,
            activeTabId: tabId,
            lastActiveDocTabId: tabId,
            diffViewByKey: lru.cache,
            diffCacheOrder: lru.order,
            diffMetaByTabId: {
              ...prev.diffMetaByTabId,
              [tabId]: {
                tabId,
                relPath,
                baselineSource: opts.source,
                baselineSessionId: opts.sessionId ?? null,
                canUndo: view.canUndo,
                hunkCount: view.totalHunkCount ?? view.hunks.length,
                externalConflict: view.externalConflict
              }
            }
          }
        })
        options?.onRevealWorkbench?.()
      },

      openCommitFileDiffTab(projectId, rev, diff) {
        bumpDocOpenSeq(projectId)
        const worktreePath = getSelectedWorktree(projectId)
        const tabId = `commit-diff:${rev}:${diff.relPath}`
        const fileName = diff.relPath.split('/').pop() || diff.relPath
        const key = makeCommitDiffViewKey(rev, diff.relPath)
        const syntheticView = toSyntheticCommitDiffView(diff)
        updateProjectState(projectId, (prev) => {
          const exists = prev.tabs.some((t) => t.id === tabId)
          const nextTab: WorkbenchTab = {
            id: tabId,
            kind: 'diff',
            title: `${rev.slice(0, 7)}: ${fileName}`,
            relPath: diff.relPath,
            worktreePath: worktreePath ?? null,
            commitRev: rev,
            commitStatus: diff.status
          }
          const tabs = exists
            ? prev.tabs.map((t) => (t.id === tabId ? nextTab : t))
            : [...prev.tabs, nextTab]
          const lru = lruPut(
            prev.diffViewByKey,
            prev.diffCacheOrder,
            key,
            syntheticView,
            maxDiffCache,
            new Set([key])
          )
          return {
            ...prev,
            tabs,
            activeTabId: tabId,
            lastActiveDocTabId: tabId,
            diffViewByKey: lru.cache,
            diffCacheOrder: lru.order,
            diffMetaByTabId: {
              ...prev.diffMetaByTabId,
              [tabId]: {
                tabId,
                relPath: diff.relPath,
                baselineSource: 'vcs',
                baselineSessionId: null,
                canUndo: false,
                hunkCount: syntheticView.totalHunkCount ?? syntheticView.hunks.length,
                externalConflict: false,
                commitRev: rev,
                commitStatus: diff.status
              }
            }
          }
        })
        options?.onRevealWorkbench?.()
      },

      async refreshDiffTab(projectId, relPath, opts) {
        const gen = storeGeneration
        const projGen = getProjectGen(projectId)
        const scopeGen = getScopeGen(projectId)
        const worktreePath =
          opts.worktreePath !== undefined ? opts.worktreePath : getSelectedWorktree(projectId)
        const tabId = `diff:${relPath}`
        const tabOpKey = `${projectId}\0${tabId}`
        const tabOpSeq = bumpDiffTabSeq(projectId, tabId)
        const diffOpts = worktreePath ? { ...opts, worktreePath } : opts
        const view = await deps.getFileDiff(projectId, relPath, diffOpts)
        if (
          !isScopeCurrent(projectId, gen, projGen, scopeGen) ||
          diffTabSeqByKey.get(tabOpKey) !== tabOpSeq
        )
          return
        const key = makeDiffViewKey(relPath, opts.source, opts.sessionId)
        updateProjectState(projectId, (prev) => {
          if (!prev.tabs.some((t) => t.id === tabId)) return prev
          const pinned = activePinnedDiffKeys(prev)
          pinned.add(key)
          const lru = lruPut(
            prev.diffViewByKey,
            prev.diffCacheOrder,
            key,
            view,
            maxDiffCache,
            pinned
          )
          return {
            ...prev,
            tabs: prev.tabs.map((t) =>
              t.id === tabId
                ? { ...t, baselineSource: opts.source, baselineSessionId: opts.sessionId ?? null }
                : t
            ),
            diffViewByKey: lru.cache,
            diffCacheOrder: lru.order,
            diffMetaByTabId: {
              ...prev.diffMetaByTabId,
              [tabId]: {
                tabId,
                relPath,
                baselineSource: opts.source,
                baselineSessionId: opts.sessionId ?? null,
                canUndo: view.canUndo,
                hunkCount: view.totalHunkCount ?? view.hunks.length,
                externalConflict: view.externalConflict
              }
            }
          }
        })
      },

      async rehydrateDiffTab(projectId, tabId, fallbackSessionId, opts) {
        const gen = storeGeneration
        const projGen = getProjectGen(projectId)
        const scopeGen = getScopeGen(projectId)
        const worktreePath = getSelectedWorktree(projectId)
        const tabOpKey = `${projectId}\0${tabId}`
        const tabOpSeq = bumpDiffTabSeq(projectId, tabId)
        const state = get().byProject[projectId]
        const tab = state?.tabs.find((t) => t.id === tabId)
        if (!tab || tab.kind !== 'diff' || !tab.relPath) return null

        const relPath = tab.relPath
        if (tab.commitRev) {
          const rev = tab.commitRev
          const key = makeCommitDiffViewKey(rev, relPath)
          if (state.diffViewByKey[key]) {
            updateProjectState(projectId, (prev) => ({
              ...prev,
              diffCacheOrder: lruTouch(prev.diffCacheOrder, key)
            }))
            return state.diffViewByKey[key]
          }

          const diffs = worktreePath
            ? await deps.getVcsCommitDiff(projectId, rev, worktreePath)
            : await deps.getVcsCommitDiff(projectId, rev)
          if (
            !isScopeCurrent(projectId, gen, projGen, scopeGen) ||
            diffTabSeqByKey.get(tabOpKey) !== tabOpSeq
          )
            return null
          const matched = diffs.find((d) => d.relPath === relPath)
          if (!matched) {
            throw new Error(`提交 ${rev.slice(0, 7)} 中未找到文件：${relPath}`)
          }
          const syntheticView = toSyntheticCommitDiffView(matched)
          updateProjectState(projectId, (prev) => {
            if (!prev.tabs.some((t) => t.id === tabId)) return prev
            const pinned = activePinnedDiffKeys(prev)
            pinned.add(key)
            const lru = lruPut(
              prev.diffViewByKey,
              prev.diffCacheOrder,
              key,
              syntheticView,
              maxDiffCache,
              pinned
            )
            return {
              ...prev,
              diffViewByKey: lru.cache,
              diffCacheOrder: lru.order
            }
          })
          return syntheticView
        }

        const meta = state.diffMetaByTabId[tabId]
        let sessionId: string | null
        let source: DiffBaselineSource
        if (opts?.validSessionIds) {
          const resolved = resolveEffectiveDiffBinding({
            baselineSource: tab.baselineSource ?? meta?.baselineSource,
            baselineSessionId: tab.baselineSessionId ?? meta?.baselineSessionId ?? null,
            validSessionIds: opts.validSessionIds,
            fallbackSessionId
          })
          sessionId = resolved.effectiveSessionId
          source = resolved.effectiveSource
        } else {
          sessionId = tab.baselineSessionId ?? meta?.baselineSessionId ?? fallbackSessionId ?? null
          source = tab.baselineSource ?? meta?.baselineSource ?? (sessionId ? 'session' : 'vcs')
        }
        const key = makeDiffViewKey(relPath, source, sessionId)

        if (state.diffViewByKey[key]) {
          updateProjectState(projectId, (prev) => {
            const tabChanged =
              tab.baselineSource !== source || (tab.baselineSessionId ?? null) !== sessionId
            return {
              ...prev,
              tabs: tabChanged
                ? prev.tabs.map((t) =>
                    t.id === tabId
                      ? { ...t, baselineSource: source, baselineSessionId: sessionId }
                      : t
                  )
                : prev.tabs,
              diffCacheOrder: lruTouch(prev.diffCacheOrder, key),
              diffMetaByTabId: tabChanged
                ? {
                    ...prev.diffMetaByTabId,
                    [tabId]: {
                      ...(prev.diffMetaByTabId[tabId] ?? {
                        tabId,
                        relPath,
                        canUndo: state.diffViewByKey[key].canUndo
                      }),
                      baselineSource: source,
                      baselineSessionId: sessionId
                    }
                  }
                : prev.diffMetaByTabId
            }
          })
          return state.diffViewByKey[key]
        }

        const view = worktreePath
          ? await deps.getFileDiff(projectId, relPath, { sessionId, source, worktreePath })
          : await deps.getFileDiff(projectId, relPath, { sessionId, source })
        if (
          !isScopeCurrent(projectId, gen, projGen, scopeGen) ||
          diffTabSeqByKey.get(tabOpKey) !== tabOpSeq
        )
          return null
        updateProjectState(projectId, (prev) => {
          if (!prev.tabs.some((t) => t.id === tabId)) return prev
          const pinned = activePinnedDiffKeys(prev)
          pinned.add(key)
          const lru = lruPut(
            prev.diffViewByKey,
            prev.diffCacheOrder,
            key,
            view,
            maxDiffCache,
            pinned
          )
          const tabChanged =
            tab.baselineSource !== source || (tab.baselineSessionId ?? null) !== sessionId
          return {
            ...prev,
            tabs: tabChanged
              ? prev.tabs.map((t) =>
                  t.id === tabId
                    ? { ...t, baselineSource: source, baselineSessionId: sessionId }
                    : t
                )
              : prev.tabs,
            diffViewByKey: lru.cache,
            diffCacheOrder: lru.order,
            diffMetaByTabId: {
              ...prev.diffMetaByTabId,
              [tabId]: {
                tabId,
                relPath,
                baselineSource: source,
                baselineSessionId: sessionId,
                canUndo: view.canUndo,
                hunkCount: view.totalHunkCount ?? view.hunks.length,
                externalConflict: view.externalConflict
              }
            }
          }
        })
        return view
      },

      updateDiffView(projectId, key, view, tabId) {
        updateProjectState(projectId, (prev) => {
          const pinned = activePinnedDiffKeys(prev)
          pinned.add(key)
          const lru = lruPut(
            prev.diffViewByKey,
            prev.diffCacheOrder,
            key,
            view,
            maxDiffCache,
            pinned
          )
          const targetTabId = tabId ?? `diff:${view.relPath}`
          const prevMeta = prev.diffMetaByTabId[targetTabId]
          return {
            ...prev,
            diffViewByKey: lru.cache,
            diffCacheOrder: lru.order,
            diffMetaByTabId: prevMeta
              ? {
                  ...prev.diffMetaByTabId,
                  [targetTabId]: {
                    ...prevMeta,
                    canUndo: view.canUndo,
                    hunkCount: view.totalHunkCount ?? view.hunks.length,
                    externalConflict: view.externalConflict
                  }
                }
              : prev.diffMetaByTabId
          }
        })
      },

      async refreshVcs(projectId) {
        const gen = storeGeneration
        const projGen = getProjectGen(projectId)
        const scopeGen = getScopeGen(projectId)
        const worktreePath = getSelectedWorktree(projectId)
        const statusSeq = (vcsRefreshSeqByProject.get(projectId) ?? 0) + 1
        const logSeq = (vcsLogSeqByProject.get(projectId) ?? 0) + 1
        vcsRefreshSeqByProject.set(projectId, statusSeq)
        vcsLogSeqByProject.set(projectId, logSeq)
        const initialLogLimit = 200
        try {
          const vcsKind = await deps.getVcsKind(projectId)
          if (!isScopeCurrent(projectId, gen, projGen, scopeGen)) return
          const kindStatusCurrent = vcsRefreshSeqByProject.get(projectId) === statusSeq
          const kindLogCurrent = vcsLogSeqByProject.get(projectId) === logSeq
          if (!kindStatusCurrent && !kindLogCurrent) return
          if (kindStatusCurrent) {
            updateProjectState(projectId, (prev) => ({ ...prev, vcsKind }))
          }
          if (vcsKind === 'none') {
            updateProjectState(projectId, (prev) => ({
              ...prev,
              vcsKind,
              ...(kindStatusCurrent
                ? {
                    vcsBranch: null,
                    vcsStatus: [],
                    vcsSelectedFiles: [],
                    vcsError: null
                  }
                : {}),
              ...(kindLogCurrent
                ? {
                    vcsLog: [],
                    vcsLogHasMore: false
                  }
                : {})
            }))
            return
          }
          const [vcsStatus, vcsLog, vcsBranch] = await Promise.all([
            worktreePath ? deps.getVcsStatus(projectId, worktreePath) : deps.getVcsStatus(projectId),
            worktreePath
              ? deps.getVcsLog(projectId, { limit: initialLogLimit, worktreePath })
              : deps.getVcsLog(projectId, { limit: initialLogLimit }),
            deps.getVcsBranch
              ? (worktreePath
                  ? deps.getVcsBranch(projectId, worktreePath)
                  : deps.getVcsBranch(projectId)
                ).catch(() => null)
              : Promise.resolve(null)
          ])
          if (!isScopeCurrent(projectId, gen, projGen, scopeGen)) return
          const statusCurrent = vcsRefreshSeqByProject.get(projectId) === statusSeq
          const logCurrent = vcsLogSeqByProject.get(projectId) === logSeq
          if (!statusCurrent && !logCurrent) return
          const validPaths = statusCurrent ? new Set(vcsStatus.map((item) => item.relPath)) : null
          updateProjectState(projectId, (prev) => {
            const prunedSelected = validPaths
              ? prev.vcsSelectedFiles.filter((p) => validPaths.has(p))
              : prev.vcsSelectedFiles
            return {
              ...prev,
              vcsKind,
              ...(statusCurrent
                ? {
                    vcsBranch,
                    vcsStatus,
                    vcsSelectedFiles:
                      prunedSelected.length === prev.vcsSelectedFiles.length
                        ? prev.vcsSelectedFiles
                        : prunedSelected
                  }
                : {}),
              ...(logCurrent
                ? {
                    vcsLog,
                    vcsLogHasMore: vcsLog.length >= initialLogLimit
                  }
                : {}),
              vcsError: null
            }
          })
        } catch (err) {
          if (
            !isScopeCurrent(projectId, gen, projGen, scopeGen) ||
            (vcsRefreshSeqByProject.get(projectId) !== statusSeq &&
              vcsLogSeqByProject.get(projectId) !== logSeq)
          )
            return
          updateProjectState(projectId, (prev) => ({
            ...prev,
            vcsError: err instanceof Error ? err.message : String(err)
          }))
        }
      },

      async refreshVcsStatusSilently(projectId) {
        const gen = storeGeneration
        const projGen = getProjectGen(projectId)
        const scopeGen = getScopeGen(projectId)
        const worktreePath = getSelectedWorktree(projectId)
        const seq = (vcsRefreshSeqByProject.get(projectId) ?? 0) + 1
        vcsRefreshSeqByProject.set(projectId, seq)
        try {
          const current = get().byProject[projectId]
          const kind =
            current && current.vcsKind !== 'none'
              ? current.vcsKind
              : await deps.getVcsKind(projectId)
          if (
            !isScopeCurrent(projectId, gen, projGen, scopeGen) ||
            vcsRefreshSeqByProject.get(projectId) !== seq
          )
            return
          if (kind === 'none') return
          const [vcsStatus, branchResult] = await Promise.all([
            worktreePath ? deps.getVcsStatus(projectId, worktreePath) : deps.getVcsStatus(projectId),
            deps.getVcsBranch
              ? (worktreePath
                  ? deps.getVcsBranch(projectId, worktreePath)
                  : deps.getVcsBranch(projectId)
                )
                  .then((value) => ({ ok: true as const, value }))
                  .catch(() => ({ ok: false as const, value: null }))
              : Promise.resolve({ ok: false as const, value: null })
          ])
          if (
            !isScopeCurrent(projectId, gen, projGen, scopeGen) ||
            vcsRefreshSeqByProject.get(projectId) !== seq
          )
            return
          const validPaths = new Set(vcsStatus.map((item) => item.relPath))
          updateProjectState(projectId, (prev) => {
            const nextBranch = branchResult.ok ? branchResult.value : prev.vcsBranch
            const prunedSelected = prev.vcsSelectedFiles.filter((p) => validPaths.has(p))
            const selectedUnchanged = prunedSelected.length === prev.vcsSelectedFiles.length
            const statusUnchanged =
              prev.vcsStatus.length === vcsStatus.length &&
              prev.vcsStatus.every((item, idx) => {
                const next = vcsStatus[idx]
                return (
                  next !== undefined &&
                  item.relPath === next.relPath &&
                  item.status === next.status &&
                  item.staged === next.staged &&
                  item.origPath === next.origPath
                )
              })
            if (
              prev.vcsKind === kind &&
              prev.vcsBranch === nextBranch &&
              prev.vcsError === null &&
              selectedUnchanged &&
              statusUnchanged
            ) {
              return prev
            }
            return {
              ...prev,
              vcsKind: kind,
              vcsBranch: nextBranch,
              vcsStatus,
              vcsSelectedFiles: selectedUnchanged ? prev.vcsSelectedFiles : prunedSelected,
              vcsError: null
            }
          })
        } catch {
          // Silent background status refresh after Diff mutations must not interrupt review flow
        }
      },

      async loadMoreVcsLog(projectId, pageSize = 100) {
        const gen = storeGeneration
        const projGen = getProjectGen(projectId)
        const scopeGen = getScopeGen(projectId)
        const worktreePath = getSelectedWorktree(projectId)
        const current = get().ensureProject(projectId)
        if (current.vcsKind === 'none') return 0
        const safeLimit = Math.max(1, Math.floor(pageSize))
        const offset = current.vcsLog.length
        const nextPage = worktreePath
          ? await deps.getVcsLog(projectId, { limit: safeLimit, offset, worktreePath })
          : await deps.getVcsLog(projectId, { limit: safeLimit, offset })
        if (!isScopeCurrent(projectId, gen, projGen, scopeGen)) return 0
        let addedCount = 0
        updateProjectState(projectId, (prev) => {
          const seen = new Set(prev.vcsLog.map((c) => c.rev))
          const appended: VcsCommit[] = []
          for (const commit of nextPage) {
            if (!seen.has(commit.rev)) {
              seen.add(commit.rev)
              appended.push(commit)
            }
          }
          addedCount = appended.length
          return {
            ...prev,
            vcsLog: appended.length > 0 ? [...prev.vcsLog, ...appended] : prev.vcsLog,
            vcsLogHasMore: nextPage.length >= safeLimit && appended.length > 0
          }
        })
        return addedCount
      },

      async loadFileHistoryAndBlame(projectId, relPath) {
        const gen = storeGeneration
        const projGen = getProjectGen(projectId)
        const scopeGen = getScopeGen(projectId)
        const worktreePath = getSelectedWorktree(projectId)
        const seq = (fileHistorySeqByProject.get(projectId) ?? 0) + 1
        fileHistorySeqByProject.set(projectId, seq)
        updateProjectState(projectId, (prev) => ({
          ...prev,
          activeTabId: 'builtin:vcs',
          vcsSubTab: 'history',
          vcsFileHistoryLoading: true,
          vcsFileHistoryError: null,
          vcsFileHistoryTargetPath: relPath
        }))
        options?.onRevealWorkbench?.()
        try {
          const [commits, blame] = await Promise.all([
            worktreePath
              ? deps.getVcsLog(projectId, { limit: 100, filePath: relPath, worktreePath })
              : deps.getVcsLog(projectId, { limit: 100, filePath: relPath }),
            worktreePath
              ? deps.getVcsBlame(projectId, relPath, worktreePath)
              : deps.getVcsBlame(projectId, relPath)
          ])
          if (
            !isScopeCurrent(projectId, gen, projGen, scopeGen) ||
            fileHistorySeqByProject.get(projectId) !== seq
          )
            return
          updateProjectState(projectId, (prev) => ({
            ...prev,
            vcsFileHistory: { relPath, commits, blame },
            vcsFileHistoryLoading: false,
            vcsFileHistoryError: null,
            vcsFileHistoryTargetPath: relPath
          }))
        } catch (err) {
          if (
            isScopeCurrent(projectId, gen, projGen, scopeGen) &&
            fileHistorySeqByProject.get(projectId) === seq
          ) {
            const message = err instanceof Error ? err.message : String(err)
            updateProjectState(projectId, (prev) => ({
              ...prev,
              vcsFileHistoryLoading: false,
              vcsFileHistoryError: message
            }))
          }
          throw err
        }
      },

      setVcsSubTab(projectId, subTab) {
        updateProjectState(projectId, (prev) =>
          prev.vcsSubTab === subTab ? prev : { ...prev, vcsSubTab: subTab }
        )
      },

      setVcsSelectedFiles(projectId, next) {
        updateProjectState(projectId, (prev) => {
          const resolved = typeof next === 'function' ? next(prev.vcsSelectedFiles) : next
          return { ...prev, vcsSelectedFiles: resolved }
        })
      },

      setVcsCommitMessage(projectId, message) {
        updateProjectState(projectId, (prev) =>
          prev.vcsCommitMessage === message ? prev : { ...prev, vcsCommitMessage: message }
        )
      },

      setVcsStatusFilter(projectId, filter) {
        updateProjectState(projectId, (prev) =>
          prev.vcsStatusFilter === filter ? prev : { ...prev, vcsStatusFilter: filter }
        )
      },

      setVcsLogSearch(projectId, search) {
        updateProjectState(projectId, (prev) =>
          prev.vcsLogSearch === search ? prev : { ...prev, vcsLogSearch: search }
        )
      },

      setVcsSelectedCommitRev(projectId, rev) {
        updateProjectState(projectId, (prev) =>
          prev.vcsSelectedCommitRev === rev ? prev : { ...prev, vcsSelectedCommitRev: rev }
        )
      },

      setVcsUndoBarDismissed(projectId, dismissed) {
        updateProjectState(projectId, (prev) =>
          prev.vcsUndoBarDismissed === dismissed ? prev : { ...prev, vcsUndoBarDismissed: dismissed }
        )
      },

      cacheVcsCommitDiff(projectId, rev, diffs, expectedWorktreePath) {
        if (
          expectedWorktreePath !== undefined &&
          normalizeWorktreePathForCompare(getSelectedWorktree(projectId)) !==
            normalizeWorktreePathForCompare(expectedWorktreePath)
        ) {
          return
        }
        updateProjectState(projectId, (prev) => {
          const pinned = prev.vcsSelectedCommitRev ? new Set([prev.vcsSelectedCommitRev]) : undefined
          const lru = lruPut(
            prev.vcsCommitDiffCache,
            prev.vcsCommitDiffCacheOrder,
            rev,
            diffs,
            MAX_VCS_COMMIT_DIFF_CACHE,
            pinned
          )
          return {
            ...prev,
            vcsCommitDiffCache: lru.cache,
            vcsCommitDiffCacheOrder: lru.order
          }
        })
      },

      touchVcsCommitDiffCache(projectId, rev, expectedWorktreePath) {
        if (
          expectedWorktreePath !== undefined &&
          normalizeWorktreePathForCompare(getSelectedWorktree(projectId)) !==
            normalizeWorktreePathForCompare(expectedWorktreePath)
        ) {
          return
        }
        updateProjectState(projectId, (prev) => {
          if (!prev.vcsCommitDiffCache[rev]) return prev
          return {
            ...prev,
            vcsCommitDiffCacheOrder: lruTouch(prev.vcsCommitDiffCacheOrder, rev)
          }
        })
      },

      setLastDiscardBackups(projectId, backups, expectedWorktreePath) {
        const currentScope = getSelectedWorktree(projectId)
        if (
          expectedWorktreePath !== undefined &&
          normalizeWorktreePathForCompare(currentScope) !==
            normalizeWorktreePathForCompare(expectedWorktreePath)
        ) {
          return
        }
        const scope =
          expectedWorktreePath !== undefined ? expectedWorktreePath?.trim() || null : currentScope
        const scopedBackups = backups.map((b) =>
          b.worktreePath !== undefined ? b : { ...b, worktreePath: scope }
        )
        const hasRestorable = scopedBackups.some((b) => Boolean(b.trashPath))
        updateProjectState(projectId, (prev) => ({
          ...prev,
          lastDiscardBackups: scopedBackups,
          vcsUndoBarDismissed: hasRestorable ? false : prev.vcsUndoBarDismissed
        }))
      },

      async refreshTerminals(projectId) {
        const gen = storeGeneration
        const projGen = getProjectGen(projectId)
        const terminals = await deps.listTerminals(projectId)
        if (!isProjectCurrent(projectId, gen, projGen)) return
        updateProjectState(projectId, (prev) => {
          const liveIds = new Set(terminals.map((t) => t.terminalId))
          const preservedExited = prev.terminals.filter(
            (t) => !t.alive && !liveIds.has(t.terminalId)
          )
          const merged = [...terminals, ...preservedExited]
          return {
            ...prev,
            terminals: merged,
            activeTerminalId:
              prev.activeTerminalId && merged.some((t) => t.terminalId === prev.activeTerminalId)
                ? prev.activeTerminalId
                : merged[0]?.terminalId ?? null
          }
        })
      },

      async ensureTerminal(projectId, opts) {
        const gen = storeGeneration
        const projGen = getProjectGen(projectId)
        const currentProj = get().byProject[projectId]
        const existingTerminals = currentProj?.terminals ?? []
        if (existingTerminals.length > 0) {
          return (
            existingTerminals.find((t) => t.terminalId === currentProj?.activeTerminalId) ??
            existingTerminals[0] ??
            null
          )
        }

        if (opts?.shouldCreate) {
          ensureTerminalShouldCreateByProject.set(projectId, opts.shouldCreate)
        } else {
          ensureTerminalShouldCreateByProject.delete(projectId)
        }

        const existingInFlight = ensureTerminalInFlightByProject.get(projectId)
        if (existingInFlight) {
          return existingInFlight
        }

        const task = (async (): Promise<TerminalTabInfo | null> => {
          await get().refreshTerminals(projectId)
          if (!isProjectCurrent(projectId, gen, projGen)) return null
          const afterRefreshProj = get().byProject[projectId]
          const afterRefreshTerminals = afterRefreshProj?.terminals ?? []
          if (afterRefreshTerminals.length > 0) {
            return (
              afterRefreshTerminals.find(
                (t) => t.terminalId === afterRefreshProj?.activeTerminalId
              ) ??
              afterRefreshTerminals[0] ??
              null
            )
          }
          if ((createTerminalInFlightCountByProject.get(projectId) ?? 0) > 0) {
            return null
          }
          const shouldCreate = ensureTerminalShouldCreateByProject.get(projectId)
          if (shouldCreate && !shouldCreate()) {
            return null
          }
          return await get().createTerminal(projectId)
        })()

        ensureTerminalInFlightByProject.set(projectId, task)
        try {
          return await task
        } finally {
          if (ensureTerminalInFlightByProject.get(projectId) === task) {
            ensureTerminalInFlightByProject.delete(projectId)
            ensureTerminalShouldCreateByProject.delete(projectId)
          }
        }
      },

      async createTerminal(projectId, opts) {
        const gen = storeGeneration
        const projGen = getProjectGen(projectId)
        const worktreePath =
          opts?.worktreePath !== undefined ? opts.worktreePath : getSelectedWorktree(projectId)
        createTerminalInFlightCountByProject.set(
          projectId,
          (createTerminalInFlightCountByProject.get(projectId) ?? 0) + 1
        )
        try {
          const created = worktreePath
            ? await deps.createTerminal(projectId, opts?.title, worktreePath)
            : opts?.title !== undefined
              ? await deps.createTerminal(projectId, opts.title)
              : await deps.createTerminal(projectId)
          if (!isProjectCurrent(projectId, gen, projGen)) return created
          updateProjectState(projectId, (prev) => ({
            ...prev,
            terminals: [...prev.terminals, created],
            activeTerminalId: created.terminalId
          }))
          return created
        } finally {
          if (isProjectCurrent(projectId, gen, projGen)) {
            const remaining = (createTerminalInFlightCountByProject.get(projectId) ?? 1) - 1
            if (remaining <= 0) {
              createTerminalInFlightCountByProject.delete(projectId)
            } else {
              createTerminalInFlightCountByProject.set(projectId, remaining)
            }
          }
        }
      },

      async restartTerminal(projectId, oldTerminalId, opts) {
        const gen = storeGeneration
        const projGen = getProjectGen(projectId)
        const prevProj = get().byProject[projectId]
        const oldIndex = prevProj?.terminals.findIndex((t) => t.terminalId === oldTerminalId) ?? -1
        const oldTerm = oldIndex >= 0 ? prevProj?.terminals[oldIndex] : undefined
        const preservedTitle =
          prevProj?.terminalTitleOverrides[oldTerminalId] ?? oldTerm?.title ?? null
        const worktreePath =
          opts?.worktreePath !== undefined ? opts.worktreePath : getSelectedWorktree(projectId)

        const created = worktreePath
          ? await deps.createTerminal(projectId, undefined, worktreePath)
          : await deps.createTerminal(projectId)
        if (!isProjectCurrent(projectId, gen, projGen)) return created
        updateProjectState(projectId, (prev) => {
          const idx = prev.terminals.findIndex((t) => t.terminalId === oldTerminalId)
          const terminals =
            idx >= 0
              ? prev.terminals.map((t, i) => (i === idx ? created : t))
              : [...prev.terminals, created]
          const nextOverrides = { ...prev.terminalTitleOverrides }
          delete nextOverrides[oldTerminalId]
          if (preservedTitle && preservedTitle.trim()) {
            nextOverrides[created.terminalId] = preservedTitle.trim()
          }
          const nextExitCodes = { ...prev.terminalExitCodes }
          delete nextExitCodes[oldTerminalId]
          return {
            ...prev,
            terminals,
            activeTerminalId:
              prev.activeTerminalId === oldTerminalId || prev.activeTerminalId === null
                ? created.terminalId
                : prev.activeTerminalId,
            terminalTitleOverrides: nextOverrides,
            terminalExitCodes: nextExitCodes
          }
        })

        try {
          await deps.closeTerminal(oldTerminalId)
        } catch {
          // Old exited terminal may already be cleaned up on host
        }
        return created
      },

      setActiveTerminal(projectId, terminalId) {
        updateProjectState(projectId, (prev) => ({ ...prev, activeTerminalId: terminalId }))
      },

      setTerminalTitleOverride(projectId, terminalId, title) {
        const trimmed = title?.trim() ?? ''
        updateProjectState(projectId, (prev) => {
          const nextOverrides = { ...prev.terminalTitleOverrides }
          if (trimmed) {
            nextOverrides[terminalId] = trimmed
          } else {
            delete nextOverrides[terminalId]
          }
          return { ...prev, terminalTitleOverrides: nextOverrides }
        })
      },

      markTerminalExited(projectId, terminalId, exitCode) {
        updateProjectState(projectId, (prev) => {
          // Graceful shell exit (e.g. user typed `exit`, exitCode === 0): auto-close the tab
          if (exitCode === 0) {
            return removeTerminalFromProjectState(prev, terminalId)
          }
          if (!prev.terminals.some((t) => t.terminalId === terminalId)) {
            return prev
          }
          let changed = false
          const terminals = prev.terminals.map((t) => {
            if (t.terminalId === terminalId && t.alive) {
              changed = true
              return { ...t, alive: false }
            }
            return t
          })
          const hasNewCode =
            exitCode !== undefined && prev.terminalExitCodes[terminalId] !== exitCode
          if (!changed && !hasNewCode) return prev
          return {
            ...prev,
            terminals,
            terminalExitCodes:
              exitCode !== undefined
                ? { ...prev.terminalExitCodes, [terminalId]: exitCode }
                : prev.terminalExitCodes
          }
        })
      },

      async closeTerminal(projectId, terminalId) {
        const gen = storeGeneration
        const projGen = getProjectGen(projectId)
        try {
          await deps.closeTerminal(terminalId)
        } catch (err) {
          const code =
            err && typeof err === 'object' && 'code' in err
              ? String((err as { code?: unknown }).code ?? '')
              : ''
          const msg = err instanceof Error ? err.message : String(err)
          const isAlreadyGone =
            code === 'TERMINAL_NOT_FOUND' ||
            code === 'NOT_FOUND' ||
            /not\s*found|already\s*(closed|exited|disposed)|不存在|已关闭|已退出|已销毁/i.test(msg)
          const localTerm = get().byProject[projectId]?.terminals.find(
            (t) => t.terminalId === terminalId
          )
          if (!isAlreadyGone && localTerm?.alive !== false) {
            throw err
          }
        }
        if (!isProjectCurrent(projectId, gen, projGen)) return
        updateProjectState(projectId, (prev) => removeTerminalFromProjectState(prev, terminalId))
      }
    }
  })
}

export const useWorkbenchStore = createWorkbenchStore(transport, {
  onRevealWorkbench: () => useLayoutStore.getState().ensureRightVisible(),
  storage: typeof window !== 'undefined' ? window.localStorage : null
})
