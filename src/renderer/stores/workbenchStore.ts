import { create } from 'zustand'
import type {
  DiffBaselineSource,
  FileContentResult,
  FileDiffView,
  FileTreeEntry,
  TerminalTabInfo,
  VcsBlameLine,
  VcsCommit,
  VcsDiscardResult,
  VcsFileDiff,
  VcsFileStatus,
  VcsKind
} from '@shared/types'
import { transport } from '../transport/ElectronIpcTransport'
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

export { makeCommitDiffViewKey, makeDiffViewKey }

export type WorkbenchTabKind = 'files' | 'vcs' | 'terminal' | 'preview' | 'diff'

export interface WorkbenchTab {
  id: string
  kind: WorkbenchTabKind
  title: string
  relPath?: string
  startLine?: number
  endLine?: number
  baselineSource?: DiffBaselineSource
  baselineSessionId?: string | null
  commitRev?: string
  commitStatus?: VcsFileDiff['status']
}

export interface ProjectWorkbenchState {
  tabs: WorkbenchTab[]
  activeTabId: string
  treeByDir: Record<string, FileTreeEntry[]>
  expandedDirs: Record<string, boolean>
  fileContentByPath: Record<string, FileContentResult>
  previewCacheOrder: string[]
  diffViewByKey: Record<string, FileDiffView>
  diffCacheOrder: string[]
  diffMetaByTabId: Record<string, DiffTabMetaSnapshot>
  tabScrollById: Record<string, TabScrollSnapshot>
  vcsKind: VcsKind
  vcsStatus: VcsFileStatus[]
  vcsLog: VcsCommit[]
  vcsError: string | null
  vcsFileHistory: { relPath: string; commits: VcsCommit[]; blame: VcsBlameLine[] } | null
  lastDiscardBackups: VcsDiscardResult[]
  terminals: TerminalTabInfo[]
  activeTerminalId: string | null
}

export interface WorkbenchTransportDeps {
  listDirectory(projectId: string, relDir?: string): Promise<FileTreeEntry[]>
  readProjectFile(projectId: string, relPath: string): Promise<FileContentResult>
  getFileDiff(
    projectId: string,
    relPath: string,
    opts: { sessionId?: string | null; source: DiffBaselineSource }
  ): Promise<FileDiffView>
  getVcsKind(projectId: string): Promise<VcsKind>
  getVcsStatus(projectId: string): Promise<VcsFileStatus[]>
  getVcsLog(
    projectId: string,
    opts: { limit: number; filePath?: string; offset?: number }
  ): Promise<VcsCommit[]>
  getVcsCommitDiff(projectId: string, rev: string): Promise<VcsFileDiff[]>
  getVcsBlame(projectId: string, relPath: string): Promise<VcsBlameLine[]>
  listTerminals(projectId: string): Promise<TerminalTabInfo[]>
  createTerminal(projectId: string): Promise<TerminalTabInfo>
  closeTerminal(terminalId: string): Promise<void>
}

export interface WorkbenchStoreOptions {
  maxDiffCacheEntries?: number
  maxPreviewCacheEntries?: number
}

function defaultProjectState(): ProjectWorkbenchState {
  return {
    tabs: [
      { id: 'builtin:files', kind: 'files', title: '文件树' },
      { id: 'builtin:vcs', kind: 'vcs', title: 'VCS' },
      { id: 'builtin:terminal', kind: 'terminal', title: '终端' }
    ],
    activeTabId: 'builtin:files',
    treeByDir: {},
    expandedDirs: {},
    fileContentByPath: {},
    previewCacheOrder: [],
    diffViewByKey: {},
    diffCacheOrder: [],
    diffMetaByTabId: {},
    tabScrollById: {},
    vcsKind: 'none',
    vcsStatus: [],
    vcsLog: [],
    vcsError: null,
    vcsFileHistory: null,
    lastDiscardBackups: [],
    terminals: [],
    activeTerminalId: null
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
  reset(): void
  ensureProject(projectId: string): ProjectWorkbenchState
  setActiveTab(projectId: string, tabId: string): void
  closeTab(projectId: string, tabId: string): void
  setTabScroll(projectId: string, tabId: string, scrollTop: number, scrollLeft?: number): void

  loadDirectory(projectId: string, relDir?: string): Promise<void>
  toggleDirectory(projectId: string, relDir: string): Promise<void>
  openFilePreview(
    projectId: string,
    relPath: string,
    opts?: { startLine?: number; endLine?: number }
  ): Promise<void>
  rehydratePreviewTab(projectId: string, tabId: string): Promise<void>
  openDiffTab(
    projectId: string,
    relPath: string,
    opts: { sessionId?: string | null; source: DiffBaselineSource }
  ): Promise<void>
  openCommitFileDiffTab(projectId: string, rev: string, diff: VcsFileDiff): void
  refreshDiffTab(
    projectId: string,
    relPath: string,
    opts: { sessionId?: string | null; source: DiffBaselineSource }
  ): Promise<void>
  rehydrateDiffTab(
    projectId: string,
    tabId: string,
    fallbackSessionId?: string | null
  ): Promise<FileDiffView | null>
  updateDiffView(projectId: string, key: string, view: FileDiffView, tabId?: string): void

  refreshVcs(projectId: string): Promise<void>
  loadFileHistoryAndBlame(projectId: string, relPath: string): Promise<void>
  setLastDiscardBackups(projectId: string, backups: VcsDiscardResult[]): void

  refreshTerminals(projectId: string): Promise<void>
  createTerminal(projectId: string): Promise<TerminalTabInfo>
  setActiveTerminal(projectId: string, terminalId: string | null): void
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

  return create<WorkbenchStoreState>((set, get) => {
    const updateProjectState = (
      projectId: string,
      updater: (prev: ProjectWorkbenchState) => ProjectWorkbenchState
    ): void => {
      set((state) => {
        const prev = state.byProject[projectId] ?? defaultProjectState()
        return {
          byProject: {
            ...state.byProject,
            [projectId]: updater(prev)
          }
        }
      })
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
      if (active?.kind === 'preview' && active.relPath) {
        pinned.add(active.relPath)
      }
      return pinned
    }

    return {
      byProject: {},

      reset() {
        set({ byProject: {} })
      },

      ensureProject(projectId) {
        const existing = get().byProject[projectId]
        if (existing) return existing
        const created = defaultProjectState()
        set((state) => ({ byProject: { ...state.byProject, [projectId]: created } }))
        return created
      },

      setActiveTab(projectId, tabId) {
        updateProjectState(projectId, (prev) => {
          const tab = prev.tabs.find((t) => t.id === tabId)
          let diffCacheOrder = prev.diffCacheOrder
          let previewCacheOrder = prev.previewCacheOrder

          if (tab?.kind === 'diff') {
            const key = resolveDiffTabCacheKey(tab)
            if (key && prev.diffViewByKey[key]) {
              diffCacheOrder = lruTouch(diffCacheOrder, key)
            }
          } else if (tab?.kind === 'preview' && tab.relPath && prev.fileContentByPath[tab.relPath]) {
            previewCacheOrder = lruTouch(previewCacheOrder, tab.relPath)
          }

          return {
            ...prev,
            activeTabId: tabId,
            diffCacheOrder,
            previewCacheOrder
          }
        })
      },

      closeTab(projectId, tabId) {
        if (tabId.startsWith('builtin:')) return
        updateProjectState(projectId, (prev) => {
          const closing = prev.tabs.find((t) => t.id === tabId)
          const tabs = prev.tabs.filter((t) => t.id !== tabId)
          const activeTabId =
            prev.activeTabId === tabId
              ? tabs[tabs.length - 1]?.id ?? 'builtin:files'
              : prev.activeTabId

          const nextScroll = { ...prev.tabScrollById }
          delete nextScroll[tabId]

          const nextMeta = { ...prev.diffMetaByTabId }
          delete nextMeta[tabId]

          let diffViewByKey = prev.diffViewByKey
          let diffCacheOrder = prev.diffCacheOrder
          if (closing?.kind === 'diff') {
            const closingKey = resolveDiffTabCacheKey(closing)
            const stillReferenced =
              closingKey !== null &&
              tabs.some((t) => resolveDiffTabCacheKey(t) === closingKey)
            if (closingKey && !stillReferenced) {
              const removed = lruRemove(diffViewByKey, diffCacheOrder, closingKey)
              diffViewByKey = removed.cache
              diffCacheOrder = removed.order
            }
          }

          let fileContentByPath = prev.fileContentByPath
          let previewCacheOrder = prev.previewCacheOrder
          if (closing?.kind === 'preview' && closing.relPath) {
            const stillReferenced = tabs.some(
              (t) => t.kind === 'preview' && t.relPath === closing.relPath
            )
            if (!stillReferenced) {
              const removed = lruRemove(fileContentByPath, previewCacheOrder, closing.relPath)
              fileContentByPath = removed.cache
              previewCacheOrder = removed.order
            }
          }

          return {
            ...prev,
            tabs,
            activeTabId,
            tabScrollById: nextScroll,
            diffMetaByTabId: nextMeta,
            diffViewByKey,
            diffCacheOrder,
            fileContentByPath,
            previewCacheOrder
          }
        })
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

      async loadDirectory(projectId, relDir = '') {
        const entries = await deps.listDirectory(projectId, relDir)
        updateProjectState(projectId, (prev) => ({
          ...prev,
          treeByDir: { ...prev.treeByDir, [relDir]: entries }
        }))
      },

      async toggleDirectory(projectId, relDir) {
        const state = get().ensureProject(projectId)
        const isExpanded = Boolean(state.expandedDirs[relDir])
        updateProjectState(projectId, (prev) => ({
          ...prev,
          expandedDirs: { ...prev.expandedDirs, [relDir]: !isExpanded }
        }))
        if (!isExpanded && !state.treeByDir[relDir]) {
          await get().loadDirectory(projectId, relDir)
        }
      },

      async openFilePreview(projectId, relPath, opts) {
        const content = await deps.readProjectFile(projectId, relPath)
        const tabId = `preview:${relPath}`
        const fileName = relPath.split('/').pop() || relPath
        updateProjectState(projectId, (prev) => {
          const exists = prev.tabs.some((t) => t.id === tabId)
          const nextTab: WorkbenchTab = {
            id: tabId,
            kind: 'preview',
            title: fileName,
            relPath,
            startLine: opts?.startLine,
            endLine: opts?.endLine
          }
          const tabs = exists
            ? prev.tabs.map((t) => (t.id === tabId ? nextTab : t))
            : [...prev.tabs, nextTab]
          const lru = lruPut(
            prev.fileContentByPath,
            prev.previewCacheOrder,
            relPath,
            content,
            maxPreviewCache,
            new Set([relPath])
          )
          return {
            ...prev,
            tabs,
            activeTabId: tabId,
            fileContentByPath: lru.cache,
            previewCacheOrder: lru.order
          }
        })
      },

      async rehydratePreviewTab(projectId, tabId) {
        const state = get().byProject[projectId]
        const tab = state?.tabs.find((t) => t.id === tabId)
        if (!tab || tab.kind !== 'preview' || !tab.relPath) return
        if (state.fileContentByPath[tab.relPath]) return

        const relPath = tab.relPath
        const content = await deps.readProjectFile(projectId, relPath)
        updateProjectState(projectId, (prev) => {
          if (!prev.tabs.some((t) => t.id === tabId)) return prev
          const pinned = activePinnedPreviewPaths(prev)
          pinned.add(relPath)
          const lru = lruPut(
            prev.fileContentByPath,
            prev.previewCacheOrder,
            relPath,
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
      },

      async openDiffTab(projectId, relPath, opts) {
        const view = await deps.getFileDiff(projectId, relPath, opts)
        const tabId = `diff:${relPath}`
        const fileName = relPath.split('/').pop() || relPath
        const key = makeDiffViewKey(relPath, opts.source, opts.sessionId)
        updateProjectState(projectId, (prev) => {
          const exists = prev.tabs.some((t) => t.id === tabId)
          const nextTab: WorkbenchTab = {
            id: tabId,
            kind: 'diff',
            title: `Diff: ${fileName}`,
            relPath,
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
            diffViewByKey: lru.cache,
            diffCacheOrder: lru.order,
            diffMetaByTabId: {
              ...prev.diffMetaByTabId,
              [tabId]: {
                tabId,
                relPath,
                baselineSource: opts.source,
                baselineSessionId: opts.sessionId ?? null,
                canUndo: view.canUndo
              }
            }
          }
        })
      },

      openCommitFileDiffTab(projectId, rev, diff) {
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
                commitRev: rev,
                commitStatus: diff.status
              }
            }
          }
        })
      },

      async refreshDiffTab(projectId, relPath, opts) {
        const view = await deps.getFileDiff(projectId, relPath, opts)
        const tabId = `diff:${relPath}`
        const key = makeDiffViewKey(relPath, opts.source, opts.sessionId)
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
                canUndo: view.canUndo
              }
            }
          }
        })
      },

      async rehydrateDiffTab(projectId, tabId, fallbackSessionId) {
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

          const diffs = await deps.getVcsCommitDiff(projectId, rev)
          const matched = diffs.find((d) => d.relPath === relPath)
          if (!matched) return null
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
        const sessionId = tab.baselineSessionId ?? meta?.baselineSessionId ?? fallbackSessionId ?? null
        const source: DiffBaselineSource =
          tab.baselineSource ?? meta?.baselineSource ?? (sessionId ? 'session' : 'vcs')
        const key = makeDiffViewKey(relPath, source, sessionId)

        if (state.diffViewByKey[key]) {
          updateProjectState(projectId, (prev) => ({
            ...prev,
            diffCacheOrder: lruTouch(prev.diffCacheOrder, key)
          }))
          return state.diffViewByKey[key]
        }

        const view = await deps.getFileDiff(projectId, relPath, { sessionId, source })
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
            diffViewByKey: lru.cache,
            diffCacheOrder: lru.order,
            diffMetaByTabId: {
              ...prev.diffMetaByTabId,
              [tabId]: {
                tabId,
                relPath,
                baselineSource: source,
                baselineSessionId: sessionId,
                canUndo: view.canUndo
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
                    canUndo: view.canUndo
                  }
                }
              : prev.diffMetaByTabId
          }
        })
      },

      async refreshVcs(projectId) {
        try {
          const vcsKind = await deps.getVcsKind(projectId)
          updateProjectState(projectId, (prev) => ({ ...prev, vcsKind }))
          if (vcsKind === 'none') {
            updateProjectState(projectId, (prev) => ({
              ...prev,
              vcsKind,
              vcsStatus: [],
              vcsLog: [],
              vcsError: null
            }))
            return
          }
          const [vcsStatus, vcsLog] = await Promise.all([
            deps.getVcsStatus(projectId),
            deps.getVcsLog(projectId, { limit: 200 })
          ])
          updateProjectState(projectId, (prev) => ({
            ...prev,
            vcsKind,
            vcsStatus,
            vcsLog,
            vcsError: null
          }))
        } catch (err) {
          updateProjectState(projectId, (prev) => ({
            ...prev,
            vcsError: err instanceof Error ? err.message : String(err)
          }))
        }
      },

      async loadFileHistoryAndBlame(projectId, relPath) {
        const [commits, blame] = await Promise.all([
          deps.getVcsLog(projectId, { limit: 100, filePath: relPath }),
          deps.getVcsBlame(projectId, relPath)
        ])
        updateProjectState(projectId, (prev) => ({
          ...prev,
          activeTabId: 'builtin:vcs',
          vcsFileHistory: { relPath, commits, blame }
        }))
      },

      setLastDiscardBackups(projectId, backups) {
        updateProjectState(projectId, (prev) => ({ ...prev, lastDiscardBackups: backups }))
      },

      async refreshTerminals(projectId) {
        const terminals = await deps.listTerminals(projectId)
        updateProjectState(projectId, (prev) => ({
          ...prev,
          terminals,
          activeTerminalId:
            prev.activeTerminalId && terminals.some((t) => t.terminalId === prev.activeTerminalId)
              ? prev.activeTerminalId
              : terminals[0]?.terminalId ?? null
        }))
      },

      async createTerminal(projectId) {
        const created = await deps.createTerminal(projectId)
        updateProjectState(projectId, (prev) => ({
          ...prev,
          terminals: [...prev.terminals, created],
          activeTerminalId: created.terminalId
        }))
        return created
      },

      setActiveTerminal(projectId, terminalId) {
        updateProjectState(projectId, (prev) => ({ ...prev, activeTerminalId: terminalId }))
      },

      async closeTerminal(projectId, terminalId) {
        await deps.closeTerminal(terminalId)
        updateProjectState(projectId, (prev) => {
          const terminals = prev.terminals.filter((t) => t.terminalId !== terminalId)
          return {
            ...prev,
            terminals,
            activeTerminalId:
              prev.activeTerminalId === terminalId
                ? terminals[0]?.terminalId ?? null
                : prev.activeTerminalId
          }
        })
      }
    }
  })
}

export const useWorkbenchStore = createWorkbenchStore(transport)
