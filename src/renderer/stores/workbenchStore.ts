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
  commitDiff?: VcsFileDiff
}

export interface ProjectWorkbenchState {
  tabs: WorkbenchTab[]
  activeTabId: string
  treeByDir: Record<string, FileTreeEntry[]>
  expandedDirs: Record<string, boolean>
  fileContentByPath: Record<string, FileContentResult>
  diffViewByKey: Record<string, FileDiffView>
  vcsKind: VcsKind
  vcsStatus: VcsFileStatus[]
  vcsLog: VcsCommit[]
  vcsError: string | null
  vcsFileHistory: { relPath: string; commits: VcsCommit[]; blame: VcsBlameLine[] } | null
  lastDiscardBackups: VcsDiscardResult[]
  terminals: TerminalTabInfo[]
  activeTerminalId: string | null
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
    diffViewByKey: {},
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

interface WorkbenchStoreState {
  /**
   * Invariant #2: Right workbench state is strictly keyed by projectId,
   * completely decoupled from activeSessionId so it works with ZERO sessions open.
   */
  byProject: Record<string, ProjectWorkbenchState>
  ensureProject(projectId: string): ProjectWorkbenchState
  setActiveTab(projectId: string, tabId: string): void
  closeTab(projectId: string, tabId: string): void

  loadDirectory(projectId: string, relDir?: string): Promise<void>
  toggleDirectory(projectId: string, relDir: string): Promise<void>
  openFilePreview(
    projectId: string,
    relPath: string,
    opts?: { startLine?: number; endLine?: number }
  ): Promise<void>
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
  updateDiffView(projectId: string, key: string, view: FileDiffView): void

  refreshVcs(projectId: string): Promise<void>
  loadFileHistoryAndBlame(projectId: string, relPath: string): Promise<void>
  setLastDiscardBackups(projectId: string, backups: VcsDiscardResult[]): void

  refreshTerminals(projectId: string): Promise<void>
  createTerminal(projectId: string): Promise<TerminalTabInfo>
  setActiveTerminal(projectId: string, terminalId: string | null): void
  closeTerminal(projectId: string, terminalId: string): Promise<void>
}

export function makeDiffViewKey(
  relPath: string,
  source: DiffBaselineSource,
  sessionId?: string | null
): string {
  return `${source}::${sessionId ?? 'none'}::${relPath}`
}

export const useWorkbenchStore = create<WorkbenchStoreState>((set, get) => {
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

  return {
    byProject: {},

    ensureProject(projectId) {
      const existing = get().byProject[projectId]
      if (existing) return existing
      const created = defaultProjectState()
      set((state) => ({ byProject: { ...state.byProject, [projectId]: created } }))
      return created
    },

    setActiveTab(projectId, tabId) {
      updateProjectState(projectId, (prev) => ({ ...prev, activeTabId: tabId }))
    },

    closeTab(projectId, tabId) {
      if (tabId.startsWith('builtin:')) return
      updateProjectState(projectId, (prev) => {
        const tabs = prev.tabs.filter((t) => t.id !== tabId)
        const activeTabId =
          prev.activeTabId === tabId ? tabs[tabs.length - 1]?.id ?? 'builtin:files' : prev.activeTabId
        return { ...prev, tabs, activeTabId }
      })
    },

    async loadDirectory(projectId, relDir = '') {
      const entries = await transport.listDirectory(projectId, relDir)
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
      const content = await transport.readProjectFile(projectId, relPath)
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
        return {
          ...prev,
          tabs,
          activeTabId: tabId,
          fileContentByPath: { ...prev.fileContentByPath, [relPath]: content }
        }
      })
    },

    async openDiffTab(projectId, relPath, opts) {
      const view = await transport.getFileDiff(projectId, relPath, opts)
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
        return {
          ...prev,
          tabs,
          activeTabId: tabId,
          diffViewByKey: { ...prev.diffViewByKey, [key]: view }
        }
      })
    },

    openCommitFileDiffTab(projectId, rev, diff) {
      const tabId = `commit-diff:${rev}:${diff.relPath}`
      const fileName = diff.relPath.split('/').pop() || diff.relPath
      updateProjectState(projectId, (prev) => {
        const exists = prev.tabs.some((t) => t.id === tabId)
        const nextTab: WorkbenchTab = {
          id: tabId,
          kind: 'diff',
          title: `${rev.slice(0, 7)}: ${fileName}`,
          relPath: diff.relPath,
          commitRev: rev,
          commitDiff: diff
        }
        const tabs = exists
          ? prev.tabs.map((t) => (t.id === tabId ? nextTab : t))
          : [...prev.tabs, nextTab]
        return { ...prev, tabs, activeTabId: tabId }
      })
    },

    async refreshDiffTab(projectId, relPath, opts) {
      const view = await transport.getFileDiff(projectId, relPath, opts)
      const key = makeDiffViewKey(relPath, opts.source, opts.sessionId)
      updateProjectState(projectId, (prev) => ({
        ...prev,
        tabs: prev.tabs.map((t) =>
          t.id === `diff:${relPath}`
            ? { ...t, baselineSource: opts.source, baselineSessionId: opts.sessionId ?? null }
            : t
        ),
        diffViewByKey: { ...prev.diffViewByKey, [key]: view }
      }))
    },

    updateDiffView(projectId, key, view) {
      updateProjectState(projectId, (prev) => ({
        ...prev,
        diffViewByKey: { ...prev.diffViewByKey, [key]: view }
      }))
    },

    async refreshVcs(projectId) {
      try {
        const vcsKind = await transport.getVcsKind(projectId)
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
          transport.getVcsStatus(projectId),
          transport.getVcsLog(projectId, { limit: 40 })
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
        transport.getVcsLog(projectId, { limit: 30, filePath: relPath }),
        transport.getVcsBlame(projectId, relPath)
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
      const terminals = await transport.listTerminals(projectId)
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
      const created = await transport.createTerminal(projectId)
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
      await transport.closeTerminal(terminalId)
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
