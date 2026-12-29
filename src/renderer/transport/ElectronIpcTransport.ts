import type { AppCloseGuardRequest, AppCloseGuardResponse } from '@shared/ipc'
import type { WebSocketLike } from './WebSocketTransport'
import type { IPatchbayTransport } from '@shared/transport'
import { registerNativeImageClipboardCopier } from '../utils/clipboard'
import {
  createTransportProxy,
  getActiveTransport,
  getTransportMode,
  setActiveTransport,
  subscribeTransportChange
} from './transportRegistry'

export { getActiveTransport, getTransportMode, setActiveTransport, subscribeTransportChange }

export function hasLocalIpcBridge(): boolean {
  return typeof window !== 'undefined' && typeof window.patchbayApi !== 'undefined'
}

/**
 * Opens an external http(s) URL in the local machine's default OS browser via Electron IPC
 * when the active workspace transport is running in `local-ipc` mode.
 */
export function openLocalExternalUrl(url: string): Promise<void> | null {
  if (
    getTransportMode() !== 'local-ipc' ||
    !hasLocalIpcBridge() ||
    typeof window.patchbayApi?.invoke !== 'function'
  ) {
    return null
  }
  return window.patchbayApi.invoke<void>('openExternalUrl', url)
}

export function getLocalPathForFile(file: File): string | null {
  if (typeof window === 'undefined') return null
  const p = window.patchbayApi?.getPathForFile?.(file)
  return typeof p === 'string' && p.trim() ? p.trim() : null
}

export function reportLocalActiveSession(sessionId: string | null): void {
  if (typeof window === 'undefined') return
  window.patchbayApi?.reportActiveSession?.(sessionId)
}

export function getLocalAppCloseBridge():
  | {
      onAppCloseRequest?: (listener: (request: AppCloseGuardRequest) => void) => () => void
      respondAppCloseRequest?: (response: AppCloseGuardResponse) => void
    }
  | undefined {
  if (typeof window === 'undefined') return undefined
  return window.patchbayApi
}

type UnwrapPromise<T> = T extends Promise<infer U> ? U : T

function invoke<T>(method: string, ...args: unknown[]): Promise<UnwrapPromise<T>> {
  return window.patchbayApi.invoke<UnwrapPromise<T>>(method, ...args)
}

/**
 * Default P0-P3 Renderer transport backed by Electron Preload IPC.
 * All UI stores and components depend only on IPatchbayTransport so P4 can swap in WebSocketTransport.
 */
export class ElectronIpcTransport implements IPatchbayTransport {
  probeEnvironment = (options?: Parameters<IPatchbayTransport['probeEnvironment']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['probeEnvironment']>>('probeEnvironment', options)
  runDoctorDiagnostics = () =>
    invoke<ReturnType<IPatchbayTransport['runDoctorDiagnostics']>>('runDoctorDiagnostics')
  exportDiagnosticsZip = (
    options?: Parameters<IPatchbayTransport['exportDiagnosticsZip']>[0]
  ) =>
    invoke<ReturnType<IPatchbayTransport['exportDiagnosticsZip']>>('exportDiagnosticsZip', options)
  getAppUpdateStatus = () =>
    invoke<ReturnType<IPatchbayTransport['getAppUpdateStatus']>>('getAppUpdateStatus')
  checkAppUpdates = (options?: Parameters<IPatchbayTransport['checkAppUpdates']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['checkAppUpdates']>>('checkAppUpdates', options)
  getAppUpdateDownloadState = () =>
    invoke<ReturnType<IPatchbayTransport['getAppUpdateDownloadState']>>('getAppUpdateDownloadState')
  downloadAppUpdate = () =>
    invoke<ReturnType<IPatchbayTransport['downloadAppUpdate']>>('downloadAppUpdate')
  cancelAppUpdateDownload = () =>
    invoke<ReturnType<IPatchbayTransport['cancelAppUpdateDownload']>>('cancelAppUpdateDownload')
  installDownloadedAppUpdate = (
    options?: Parameters<IPatchbayTransport['installDownloadedAppUpdate']>[0]
  ) =>
    invoke<ReturnType<IPatchbayTransport['installDownloadedAppUpdate']>>(
      'installDownloadedAppUpdate',
      options
    )
  checkCliUpdates = () =>
    invoke<ReturnType<IPatchbayTransport['checkCliUpdates']>>('checkCliUpdates')
  listEngineModels = (
    engine: Parameters<IPatchbayTransport['listEngineModels']>[0],
    options?: Parameters<IPatchbayTransport['listEngineModels']>[1]
  ) => invoke<ReturnType<IPatchbayTransport['listEngineModels']>>('listEngineModels', engine, options)
  getComposerCatalog = (
    input: Parameters<NonNullable<IPatchbayTransport['getComposerCatalog']>>[0]
  ) =>
    invoke<ReturnType<NonNullable<IPatchbayTransport['getComposerCatalog']>>>(
      'getComposerCatalog',
      input
    )
  getSettings = () => invoke<ReturnType<IPatchbayTransport['getSettings']>>('getSettings')
  updateSettings = (patch: Parameters<IPatchbayTransport['updateSettings']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['updateSettings']>>('updateSettings', patch)
  pickDirectory = () => invoke<ReturnType<IPatchbayTransport['pickDirectory']>>('pickDirectory')
  pickExecutable = (title?: string) =>
    invoke<ReturnType<IPatchbayTransport['pickExecutable']>>('pickExecutable', title)

  getWorkspace = () => invoke<ReturnType<IPatchbayTransport['getWorkspace']>>('getWorkspace')
  createProjectGroup = (input: Parameters<IPatchbayTransport['createProjectGroup']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['createProjectGroup']>>('createProjectGroup', input)
  updateProjectGroup = (
    id: string,
    patch: Parameters<IPatchbayTransport['updateProjectGroup']>[1]
  ) => invoke<ReturnType<IPatchbayTransport['updateProjectGroup']>>('updateProjectGroup', id, patch)
  deleteProjectGroup = (id: string) => invoke<void>('deleteProjectGroup', id)
  reorderProjectGroups = (orderedIds: string[]) => invoke<void>('reorderProjectGroups', orderedIds)

  createProject = (input: Parameters<IPatchbayTransport['createProject']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['createProject']>>('createProject', input)
  updateProject = (id: string, patch: Parameters<IPatchbayTransport['updateProject']>[1]) =>
    invoke<ReturnType<IPatchbayTransport['updateProject']>>('updateProject', id, patch)
  relocateProject = (
    id: string,
    nextRootPath: string,
    options?: Parameters<IPatchbayTransport['relocateProject']>[2]
  ) =>
    invoke<ReturnType<IPatchbayTransport['relocateProject']>>(
      'relocateProject',
      id,
      nextRootPath,
      options
    )
  deleteProject = (id: string) => invoke<void>('deleteProject', id)
  reorderProjects = (items: Parameters<IPatchbayTransport['reorderProjects']>[0]) =>
    invoke<void>('reorderProjects', items)

  listWorktrees = (
    projectId: string,
    options?: Parameters<IPatchbayTransport['listWorktrees']>[1]
  ) => invoke<ReturnType<IPatchbayTransport['listWorktrees']>>('listWorktrees', projectId, options)
  createWorktree = (
    projectId: string,
    input?: Parameters<IPatchbayTransport['createWorktree']>[1]
  ) => invoke<ReturnType<IPatchbayTransport['createWorktree']>>('createWorktree', projectId, input)
  removeWorktree = (
    projectId: string,
    input: Parameters<IPatchbayTransport['removeWorktree']>[1]
  ) => invoke<ReturnType<IPatchbayTransport['removeWorktree']>>('removeWorktree', projectId, input)
  pruneWorktrees = (projectId: string) =>
    invoke<ReturnType<IPatchbayTransport['pruneWorktrees']>>('pruneWorktrees', projectId)

  createSessionGroup = (input: Parameters<IPatchbayTransport['createSessionGroup']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['createSessionGroup']>>('createSessionGroup', input)
  updateSessionGroup = (
    id: string,
    patch: Parameters<IPatchbayTransport['updateSessionGroup']>[1]
  ) => invoke<ReturnType<IPatchbayTransport['updateSessionGroup']>>('updateSessionGroup', id, patch)
  deleteSessionGroup = (id: string) => invoke<void>('deleteSessionGroup', id)
  reorderSessionGroups = (projectId: string, orderedIds: string[]) =>
    invoke<void>('reorderSessionGroups', projectId, orderedIds)

  createSession = (input: Parameters<IPatchbayTransport['createSession']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['createSession']>>('createSession', input)
  switchEmptySessionEngine = (sessionId: string, targetEngine: Parameters<IPatchbayTransport['switchEmptySessionEngine']>[1]) =>
    invoke<ReturnType<IPatchbayTransport['switchEmptySessionEngine']>>(
      'switchEmptySessionEngine',
      sessionId,
      targetEngine
    )
  updateSession = (id: string, patch: Parameters<IPatchbayTransport['updateSession']>[1]) =>
    invoke<ReturnType<IPatchbayTransport['updateSession']>>('updateSession', id, patch)
  reorderSessions = (items: Parameters<IPatchbayTransport['reorderSessions']>[0]) =>
    invoke<void>('reorderSessions', items)
  batchSessions = (action: Parameters<IPatchbayTransport['batchSessions']>[0]) =>
    invoke<void>('batchSessions', action)
  deleteSession = (id: string) => invoke<void>('deleteSession', id)

  getSessionMessages = (sessionId: string) =>
    invoke<ReturnType<IPatchbayTransport['getSessionMessages']>>('getSessionMessages', sessionId)
  searchSessionMessages = (input: Parameters<IPatchbayTransport['searchSessionMessages']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['searchSessionMessages']>>('searchSessionMessages', input)
  getSearchIndexStatus = () =>
    invoke<ReturnType<IPatchbayTransport['getSearchIndexStatus']>>('getSearchIndexStatus')
  rebuildSearchIndex = () =>
    invoke<ReturnType<IPatchbayTransport['rebuildSearchIndex']>>('rebuildSearchIndex')
  setMessageFeedback = (
    sessionId: string,
    messageId: string,
    feedback: Parameters<IPatchbayTransport['setMessageFeedback']>[2]
  ) =>
    invoke<ReturnType<IPatchbayTransport['setMessageFeedback']>>(
      'setMessageFeedback',
      sessionId,
      messageId,
      feedback
    )
  getSessionRuntime = (sessionId: string) =>
    invoke<ReturnType<IPatchbayTransport['getSessionRuntime']>>('getSessionRuntime', sessionId)
  getSessionUsageSummary = (sessionId: string) =>
    invoke<ReturnType<IPatchbayTransport['getSessionUsageSummary']>>(
      'getSessionUsageSummary',
      sessionId
    )
  listUsageRecords = (sessionId?: string) =>
    invoke<ReturnType<IPatchbayTransport['listUsageRecords']>>('listUsageRecords', sessionId)
  sendPrompt = (input: Parameters<IPatchbayTransport['sendPrompt']>[0]) =>
    invoke<void>('sendPrompt', input)
  steerSession = (input: Parameters<NonNullable<IPatchbayTransport['steerSession']>>[0]) =>
    invoke<Awaited<ReturnType<NonNullable<IPatchbayTransport['steerSession']>>>>(
      'steerSession',
      input
    )
  setSessionMode = (sessionId: string, mode: Parameters<IPatchbayTransport['setSessionMode']>[1]) =>
    invoke<ReturnType<IPatchbayTransport['setSessionMode']>>('setSessionMode', sessionId, mode)
  respondApproval = (input: Parameters<IPatchbayTransport['respondApproval']>[0]) =>
    invoke<void>('respondApproval', input)
  respondUserInput = (input: Parameters<NonNullable<IPatchbayTransport['respondUserInput']>>[0]) =>
    invoke<void>('respondUserInput', input)
  listSessionApprovalRules = (sessionId: string) =>
    invoke<ReturnType<IPatchbayTransport['listSessionApprovalRules']>>(
      'listSessionApprovalRules',
      sessionId
    )
  addApprovalRule = (input: Parameters<IPatchbayTransport['addApprovalRule']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['addApprovalRule']>>('addApprovalRule', input)
  removeApprovalRule = (input: Parameters<IPatchbayTransport['removeApprovalRule']>[0]) =>
    invoke<void>('removeApprovalRule', input)
  abortTurn = (sessionId: string) => invoke<void>('abortTurn', sessionId)
  forceStopSession = (sessionId: string) => invoke<void>('forceStopSession', sessionId)
  resetTurnWatchdog = (sessionId: string) => invoke<void>('resetTurnWatchdog', sessionId)
  resumeSession = (sessionId: string) =>
    invoke<ReturnType<IPatchbayTransport['resumeSession']>>('resumeSession', sessionId)
  triggerCompact = (sessionId: string, reason?: string) =>
    invoke<void>('triggerCompact', sessionId, reason)
  stageImageAttachment = (input: Parameters<IPatchbayTransport['stageImageAttachment']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['stageImageAttachment']>>('stageImageAttachment', input)
  readSessionAttachment = (
    input: Parameters<NonNullable<IPatchbayTransport['readSessionAttachment']>>[0]
  ) =>
    invoke<Awaited<ReturnType<NonNullable<IPatchbayTransport['readSessionAttachment']>>>>(
      'readSessionAttachment',
      input
    )
  copyImageToClipboard = (dataUrl: string) =>
    invoke<boolean>('copyImageToClipboard', dataUrl)
  exportSessionMarkdown = (
    sessionId: string,
    options: Parameters<IPatchbayTransport['exportSessionMarkdown']>[1],
    saveToDisk?: boolean
  ) =>
    invoke<ReturnType<IPatchbayTransport['exportSessionMarkdown']>>(
      'exportSessionMarkdown',
      sessionId,
      options,
      saveToDisk
    )
  replaySessionEvents = (sessionId: string, afterSeq: number) =>
    invoke<ReturnType<IPatchbayTransport['replaySessionEvents']>>(
      'replaySessionEvents',
      sessionId,
      afterSeq
    )
  subscribeSessionEvents = (
    listener: Parameters<IPatchbayTransport['subscribeSessionEvents']>[0]
  ) => (hasLocalIpcBridge() ? window.patchbayApi.onSessionEvent(listener) : () => {})

  listDirectory = (projectId: string, relDir?: string, worktreePath?: string | null) =>
    invoke<ReturnType<IPatchbayTransport['listDirectory']>>(
      'listDirectory',
      projectId,
      relDir,
      worktreePath
    )
  readProjectFile = (projectId: string, relPath: string, worktreePath?: string | null) =>
    invoke<ReturnType<IPatchbayTransport['readProjectFile']>>(
      'readProjectFile',
      projectId,
      relPath,
      worktreePath
    )
  writeProjectFile = (
    input: Parameters<NonNullable<IPatchbayTransport['writeProjectFile']>>[0]
  ) =>
    invoke<Awaited<ReturnType<NonNullable<IPatchbayTransport['writeProjectFile']>>>>(
      'writeProjectFile',
      input
    )
  searchProjectFiles = (
    projectId: string,
    query: string,
    limit?: number,
    options?: { includeDirectories?: boolean; worktreePath?: string | null }
  ) =>
    invoke<ReturnType<IPatchbayTransport['searchProjectFiles']>>(
      'searchProjectFiles',
      projectId,
      query,
      limit,
      options
    )
  resolveWorkspaceLink = (projectId: string, rawHref: string, worktreePath?: string | null) =>
    invoke<ReturnType<IPatchbayTransport['resolveWorkspaceLink']>>(
      'resolveWorkspaceLink',
      projectId,
      rawHref,
      worktreePath
    )
  openExternalUrl = (url: string) => invoke<void>('openExternalUrl', url)
  readExternalFile = (rawHref: string) =>
    invoke<Awaited<ReturnType<NonNullable<IPatchbayTransport['readExternalFile']>>>>(
      'readExternalFile',
      rawHref
    )
  openLocalPath = (
    rawPath: string,
    opts?: { revealInFolder?: boolean; literalPath?: boolean }
  ) =>
    invoke<Awaited<ReturnType<NonNullable<IPatchbayTransport['openLocalPath']>>>>(
      'openLocalPath',
      rawPath,
      opts
    )

  listSessionDiffs = (sessionId: string) =>
    invoke<ReturnType<IPatchbayTransport['listSessionDiffs']>>('listSessionDiffs', sessionId)
  getFileDiff = (
    projectId: string,
    relPath: string,
    opts: Parameters<IPatchbayTransport['getFileDiff']>[2]
  ) => invoke<ReturnType<IPatchbayTransport['getFileDiff']>>('getFileDiff', projectId, relPath, opts)
  captureBaseline = (sessionId: string, relPath: string) =>
    invoke<void>('captureBaseline', sessionId, relPath)
  acceptDiffHunk = (
    sessionId: string,
    relPath: string,
    hunkIndex: number,
    opts?: { expectedProjectId?: string; expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string }
  ) =>
    invoke<ReturnType<IPatchbayTransport['acceptDiffHunk']>>(
      'acceptDiffHunk',
      sessionId,
      relPath,
      hunkIndex,
      opts
    )
  revertDiffHunk = (
    sessionId: string,
    relPath: string,
    hunkIndex: number,
    opts?: { expectedProjectId?: string; expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string }
  ) =>
    invoke<ReturnType<IPatchbayTransport['revertDiffHunk']>>(
      'revertDiffHunk',
      sessionId,
      relPath,
      hunkIndex,
      opts
    )
  acceptAllDiff = (
    sessionId: string,
    relPath: string,
    opts?: { expectedProjectId?: string; expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string }
  ) =>
    invoke<ReturnType<IPatchbayTransport['acceptAllDiff']>>('acceptAllDiff', sessionId, relPath, opts)
  revertAllDiff = (
    sessionId: string,
    relPath: string,
    opts?: { expectedProjectId?: string; expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string }
  ) =>
    invoke<ReturnType<IPatchbayTransport['revertAllDiff']>>('revertAllDiff', sessionId, relPath, opts)
  undoDiffAction = (
    sessionId: string,
    relPath: string,
    opts?: { expectedProjectId?: string; expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedUndoId?: string }
  ) =>
    invoke<ReturnType<IPatchbayTransport['undoDiffAction']>>('undoDiffAction', sessionId, relPath, opts)
  revertVcsDiffHunk = (
    projectId: string,
    relPath: string,
    hunkIndex: number,
    opts?: { expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string; worktreePath?: string | null }
  ) =>
    invoke<ReturnType<IPatchbayTransport['revertVcsDiffHunk']>>(
      'revertVcsDiffHunk',
      projectId,
      relPath,
      hunkIndex,
      opts
    )
  revertAllVcsDiff = (
    projectId: string,
    relPath: string,
    opts?: { expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedHunkId?: string; worktreePath?: string | null }
  ) =>
    invoke<ReturnType<IPatchbayTransport['revertAllVcsDiff']>>(
      'revertAllVcsDiff',
      projectId,
      relPath,
      opts
    )
  undoVcsDiffAction = (
    projectId: string,
    relPath: string,
    opts?: { expectedDiskSha256?: string; expectedBaselineSha256?: string; expectedUndoId?: string; worktreePath?: string | null }
  ) =>
    invoke<ReturnType<IPatchbayTransport['undoVcsDiffAction']>>(
      'undoVcsDiffAction',
      projectId,
      relPath,
      opts
    )

  getVcsKind = (projectId: string) =>
    invoke<ReturnType<IPatchbayTransport['getVcsKind']>>('getVcsKind', projectId)
  getVcsBranch = (projectId: string, worktreePath?: string | null) =>
    invoke<ReturnType<IPatchbayTransport['getVcsBranch']>>('getVcsBranch', projectId, worktreePath)
  getVcsStatus = (projectId: string, worktreePath?: string | null) =>
    invoke<ReturnType<IPatchbayTransport['getVcsStatus']>>('getVcsStatus', projectId, worktreePath)
  getVcsLog = (projectId: string, opts: Parameters<IPatchbayTransport['getVcsLog']>[1]) =>
    invoke<ReturnType<IPatchbayTransport['getVcsLog']>>('getVcsLog', projectId, opts)
  getVcsCommitDiff = (projectId: string, rev: string, worktreePath?: string | null) =>
    invoke<ReturnType<IPatchbayTransport['getVcsCommitDiff']>>(
      'getVcsCommitDiff',
      projectId,
      rev,
      worktreePath
    )
  getVcsBlame = (projectId: string, relPath: string, worktreePath?: string | null) =>
    invoke<ReturnType<IPatchbayTransport['getVcsBlame']>>(
      'getVcsBlame',
      projectId,
      relPath,
      worktreePath
    )
  vcsRevertFiles = (
    projectId: string,
    relPaths: string[],
    sessionId?: string | null,
    worktreePath?: string | null
  ) =>
    invoke<ReturnType<IPatchbayTransport['vcsRevertFiles']>>(
      'vcsRevertFiles',
      projectId,
      relPaths,
      sessionId,
      worktreePath
    )
  vcsRestoreTrash = (
    projectId: string,
    relPath: string,
    trashPath: string,
    worktreePath?: string | null
  ) => invoke<void>('vcsRestoreTrash', projectId, relPath, trashPath, worktreePath)
  vcsCommit = (
    projectId: string,
    relPaths: string[],
    message: string,
    worktreePath?: string | null
  ) =>
    invoke<ReturnType<IPatchbayTransport['vcsCommit']>>(
      'vcsCommit',
      projectId,
      relPaths,
      message,
      worktreePath
    )

  listTerminals = (projectId: string) =>
    invoke<ReturnType<IPatchbayTransport['listTerminals']>>('listTerminals', projectId)
  createTerminal = (projectId: string, title?: string, worktreePath?: string | null) =>
    invoke<ReturnType<IPatchbayTransport['createTerminal']>>(
      'createTerminal',
      projectId,
      title,
      worktreePath
    )
  writeTerminal = (terminalId: string, data: string) =>
    invoke<void>('writeTerminal', terminalId, data)
  resizeTerminal = (terminalId: string, cols: number, rows: number) =>
    invoke<void>('resizeTerminal', terminalId, cols, rows)
  closeTerminal = (terminalId: string) => invoke<void>('closeTerminal', terminalId)
  subscribeTerminalEvents = (
    listener: Parameters<IPatchbayTransport['subscribeTerminalEvents']>[0]
  ) => (hasLocalIpcBridge() ? window.patchbayApi.onTerminalEvent(listener) : () => {})

  getCacheStats = () => invoke<ReturnType<IPatchbayTransport['getCacheStats']>>('getCacheStats')
  runTtlCleanup = (options?: Parameters<IPatchbayTransport['runTtlCleanup']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['runTtlCleanup']>>('runTtlCleanup', options)

  getBackupStatus = () =>
    invoke<ReturnType<IPatchbayTransport['getBackupStatus']>>('getBackupStatus')
  listBackups = () => invoke<ReturnType<IPatchbayTransport['listBackups']>>('listBackups')
  createBackupNow = () =>
    invoke<ReturnType<IPatchbayTransport['createBackupNow']>>('createBackupNow')
  exportBackupArchive = () =>
    invoke<ReturnType<IPatchbayTransport['exportBackupArchive']>>('exportBackupArchive')
  restoreBackupArchive = (source?: Parameters<IPatchbayTransport['restoreBackupArchive']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['restoreBackupArchive']>>('restoreBackupArchive', source)

  pickCliHistoryFile = () =>
    invoke<ReturnType<IPatchbayTransport['pickCliHistoryFile']>>('pickCliHistoryFile')
  scanCliHistory = (input?: Parameters<IPatchbayTransport['scanCliHistory']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['scanCliHistory']>>('scanCliHistory', input)
  importCliHistory = (input: Parameters<IPatchbayTransport['importCliHistory']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['importCliHistory']>>('importCliHistory', input)

  listSessionHandoffs = (sessionId: string) =>
    invoke<ReturnType<IPatchbayTransport['listSessionHandoffs']>>('listSessionHandoffs', sessionId)
  readSessionHandoff = (sessionId: string, fileName: string) =>
    invoke<ReturnType<IPatchbayTransport['readSessionHandoff']>>(
      'readSessionHandoff',
      sessionId,
      fileName
    )

  prepareEngineSwitchHandoff = (
    sessionId: string,
    targetEngine: Parameters<IPatchbayTransport['prepareEngineSwitchHandoff']>[1]
  ) =>
    invoke<ReturnType<IPatchbayTransport['prepareEngineSwitchHandoff']>>(
      'prepareEngineSwitchHandoff',
      sessionId,
      targetEngine
    )
  switchSessionEngine = (input: Parameters<IPatchbayTransport['switchSessionEngine']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['switchSessionEngine']>>('switchSessionEngine', input)
  forkSessionFromMessage = (input: Parameters<IPatchbayTransport['forkSessionFromMessage']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['forkSessionFromMessage']>>(
      'forkSessionFromMessage',
      input
    )
  getSessionLineage = (sessionId: string) =>
    invoke<ReturnType<IPatchbayTransport['getSessionLineage']>>('getSessionLineage', sessionId)
  getSessionSubagents = (sessionId: string) =>
    invoke<ReturnType<IPatchbayTransport['getSessionSubagents']>>('getSessionSubagents', sessionId)
  getOrchestrationTree = (sessionId: string) =>
    invoke<ReturnType<IPatchbayTransport['getOrchestrationTree']>>(
      'getOrchestrationTree',
      sessionId
    )
  listActiveOrchestrationTrees = (
    options?: Parameters<IPatchbayTransport['listActiveOrchestrationTrees']>[0]
  ) =>
    invoke<ReturnType<IPatchbayTransport['listActiveOrchestrationTrees']>>(
      'listActiveOrchestrationTrees',
      options
    )
  abortOrchestrationSubtree = (rootSessionId: string) =>
    invoke<ReturnType<IPatchbayTransport['abortOrchestrationSubtree']>>(
      'abortOrchestrationSubtree',
      rootSessionId
    )
  listRunbooks = () => invoke<ReturnType<IPatchbayTransport['listRunbooks']>>('listRunbooks')
  saveRunbook = (input: Parameters<IPatchbayTransport['saveRunbook']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['saveRunbook']>>('saveRunbook', input)
  deleteRunbook = (id: string) => invoke<void>('deleteRunbook', id)
  listRunbookRuns = (projectId?: string | null) =>
    invoke<ReturnType<IPatchbayTransport['listRunbookRuns']>>('listRunbookRuns', projectId)
  getRunbookRun = (runId: string) =>
    invoke<ReturnType<IPatchbayTransport['getRunbookRun']>>('getRunbookRun', runId)
  startRunbookRun = (input: Parameters<IPatchbayTransport['startRunbookRun']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['startRunbookRun']>>('startRunbookRun', input)
  cancelRunbookRun = (runId: string) =>
    invoke<ReturnType<IPatchbayTransport['cancelRunbookRun']>>('cancelRunbookRun', runId)

  listGlobalPlugins = () =>
    invoke<ReturnType<IPatchbayTransport['listGlobalPlugins']>>('listGlobalPlugins')
  createGlobalPlugin = (input: Parameters<IPatchbayTransport['createGlobalPlugin']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['createGlobalPlugin']>>('createGlobalPlugin', input)
  updateGlobalPlugin = (
    id: string,
    patch: Parameters<IPatchbayTransport['updateGlobalPlugin']>[1]
  ) => invoke<ReturnType<IPatchbayTransport['updateGlobalPlugin']>>('updateGlobalPlugin', id, patch)
  deleteGlobalPlugin = (id: string) => invoke<void>('deleteGlobalPlugin', id)
  reorderGlobalPlugins = (orderedIds: string[]) => invoke<void>('reorderGlobalPlugins', orderedIds)
  getPluginRuntimeStates = () =>
    invoke<ReturnType<IPatchbayTransport['getPluginRuntimeStates']>>('getPluginRuntimeStates')
  setPluginRuntimeStatus = (
    id: string,
    status: Parameters<IPatchbayTransport['setPluginRuntimeStatus']>[1]
  ) =>
    invoke<ReturnType<IPatchbayTransport['setPluginRuntimeStatus']>>(
      'setPluginRuntimeStatus',
      id,
      status
    )
  pickPluginHtmlFile = () =>
    invoke<ReturnType<IPatchbayTransport['pickPluginHtmlFile']>>('pickPluginHtmlFile')

  getUsageReport = (query?: Parameters<IPatchbayTransport['getUsageReport']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['getUsageReport']>>('getUsageReport', query)
  scanLocalGlobalUsage = (
    query?: Parameters<NonNullable<IPatchbayTransport['scanLocalGlobalUsage']>>[0]
  ) =>
    invoke<ReturnType<NonNullable<IPatchbayTransport['scanLocalGlobalUsage']>>>(
      'scanLocalGlobalUsage',
      query
    )
  getEngineQuotas = (options?: Parameters<IPatchbayTransport['getEngineQuotas']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['getEngineQuotas']>>('getEngineQuotas', options)
  getEngineAuthStatus = (options?: Parameters<IPatchbayTransport['getEngineAuthStatus']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['getEngineAuthStatus']>>('getEngineAuthStatus', options)
  startEngineLogin = (input: Parameters<IPatchbayTransport['startEngineLogin']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['startEngineLogin']>>('startEngineLogin', input)
  getEngineLoginAttempt = (attemptId: string) =>
    invoke<ReturnType<IPatchbayTransport['getEngineLoginAttempt']>>(
      'getEngineLoginAttempt',
      attemptId
    )
  submitEngineLoginCode = (attemptId: string, code: string) =>
    invoke<ReturnType<IPatchbayTransport['submitEngineLoginCode']>>(
      'submitEngineLoginCode',
      attemptId,
      code
    )
  cancelEngineLogin = (attemptId: string) =>
    invoke<ReturnType<IPatchbayTransport['cancelEngineLogin']>>('cancelEngineLogin', attemptId)
  logoutEngine = (engine: Parameters<IPatchbayTransport['logoutEngine']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['logoutEngine']>>('logoutEngine', engine)
  reloadEngineRuntime = (input?: Parameters<IPatchbayTransport['reloadEngineRuntime']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['reloadEngineRuntime']>>('reloadEngineRuntime', input)
  exportUsageReport = (
    query: Parameters<IPatchbayTransport['exportUsageReport']>[0],
    format: Parameters<IPatchbayTransport['exportUsageReport']>[1],
    saveToDisk?: boolean
  ) =>
    invoke<ReturnType<IPatchbayTransport['exportUsageReport']>>(
      'exportUsageReport',
      query,
      format,
      saveToDisk
    )

  listExternalIdePresets = () =>
    invoke<ReturnType<IPatchbayTransport['listExternalIdePresets']>>('listExternalIdePresets')
  openInExternalIde = (input: Parameters<IPatchbayTransport['openInExternalIde']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['openInExternalIde']>>('openInExternalIde', input)
  testExternalIde = (config?: Parameters<IPatchbayTransport['testExternalIde']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['testExternalIde']>>('testExternalIde', config)

  getGatewayStatus = () =>
    invoke<ReturnType<IPatchbayTransport['getGatewayStatus']>>('getGatewayStatus')
  startGateway = (options?: Parameters<IPatchbayTransport['startGateway']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['startGateway']>>('startGateway', options)
  stopGateway = () => invoke<ReturnType<IPatchbayTransport['stopGateway']>>('stopGateway')
  createPairingCode = (options?: Parameters<IPatchbayTransport['createPairingCode']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['createPairingCode']>>('createPairingCode', options)
  listPairedDevices = () =>
    invoke<ReturnType<IPatchbayTransport['listPairedDevices']>>('listPairedDevices')
  revokePairedDevice = (deviceId: string) => invoke<void>('revokePairedDevice', deviceId)
  probeTunnels = () => invoke<ReturnType<IPatchbayTransport['probeTunnels']>>('probeTunnels')
  configureTailscaleServe = (
    options?: Parameters<IPatchbayTransport['configureTailscaleServe']>[0]
  ) =>
    invoke<ReturnType<IPatchbayTransport['configureTailscaleServe']>>(
      'configureTailscaleServe',
      options
    )
  removeTailscaleServe = (options?: Parameters<IPatchbayTransport['removeTailscaleServe']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['removeTailscaleServe']>>('removeTailscaleServe', options)
  listLanInterfaces = () =>
    invoke<ReturnType<IPatchbayTransport['listLanInterfaces']>>('listLanInterfaces')
  rotateLanTlsCert = () =>
    invoke<ReturnType<IPatchbayTransport['rotateLanTlsCert']>>('rotateLanTlsCert')
  listRemoteAuditLogs = (limit?: number) =>
    invoke<ReturnType<IPatchbayTransport['listRemoteAuditLogs']>>('listRemoteAuditLogs', limit)
  diagnoseRemoteConnectivity = (
    input: Parameters<IPatchbayTransport['diagnoseRemoteConnectivity']>[0]
  ) =>
    invoke<ReturnType<IPatchbayTransport['diagnoseRemoteConnectivity']>>(
      'diagnoseRemoteConnectivity',
      input
    )

  openDetachedWindow = (input: Parameters<IPatchbayTransport['openDetachedWindow']>[0]) =>
    invoke<ReturnType<IPatchbayTransport['openDetachedWindow']>>('openDetachedWindow', input)
  focusPrimaryWindow = () => invoke<void>('focusPrimaryWindow')
  dispatchDiffReviewAction = (
    input: Parameters<NonNullable<IPatchbayTransport['dispatchDiffReviewAction']>>[0]
  ) =>
    invoke<Awaited<ReturnType<NonNullable<IPatchbayTransport['dispatchDiffReviewAction']>>>>(
      'dispatchDiffReviewAction',
      input
    )

  subscribeDesktopEvents = (
    listener: Parameters<NonNullable<IPatchbayTransport['subscribeDesktopEvents']>>[0]
  ) =>
    hasLocalIpcBridge() && typeof window.patchbayApi.onDesktopEvent === 'function'
      ? window.patchbayApi.onDesktopEvent(listener)
      : () => {}
}

export const defaultLocalTransport: IPatchbayTransport = new ElectronIpcTransport()
setActiveTransport(defaultLocalTransport, hasLocalIpcBridge() ? 'local-ipc' : 'remote-ws')

export const transport: IPatchbayTransport = createTransportProxy()

if (hasLocalIpcBridge()) {
  registerNativeImageClipboardCopier((pngDataUrl) =>
    invoke<boolean>('copyImageToClipboard', pngDataUrl)
  )
}

export function createDesktopGatewaySocket(url: string): WebSocketLike {
  const api = window.patchbayApi
  const id = crypto.randomUUID()
  let readyState = 0
  let closeSent = false
  const socket: WebSocketLike = {
    get readyState() {
      return readyState
    },
    onopen: null,
    onclose: null,
    onmessage: null,
    onerror: null,
    send(data) {
      if (readyState !== 1) return
      void api.invoke('remoteSocketSend', id, data).catch(fail)
    },
    close() {
      if (readyState >= 2) return
      readyState = 2
      closeSent = true
      void api.invoke('remoteSocketClose', id).catch(fail)
    }
  }
  function fail(error: unknown) {
    if (readyState === 3) return
    unsubscribe()
    readyState = 3
    if (!closeSent) {
      closeSent = true
      void api.invoke('remoteSocketClose', id).catch(() => {})
    }
    try {
      socket.onerror?.(error)
    } catch {
      // Ignore user error handler exceptions
    }
    try {
      socket.onclose?.({ code: 1006 })
    } catch {
      // Ignore user close handler exceptions
    }
  }
  const unsubscribe = api.onRemoteSocket((event) => {
    if (event.id !== id) return
    if (event.type === 'open') {
      if (readyState !== 0) return
      readyState = 1
      socket.onopen?.({})
      return
    }
    if (event.type === 'message') {
      if (readyState !== 1) return
      socket.onmessage?.({ data: event.data })
      return
    }
    if (event.type === 'error') {
      if (readyState === 3) return
      socket.onerror?.({})
      return
    }
    if (event.type === 'close') {
      if (readyState === 3) return
      readyState = 3
      closeSent = true
      unsubscribe()
      socket.onclose?.(event)
    }
  })
  void api.invoke('remoteSocketOpen', id, url).catch(fail)
  return socket
}

export async function pairDesktopGateway(baseUrl: string, code: string, deviceName: string): Promise<Response> {
  const result = await invoke<{ status: number; body: unknown }>('remoteHostPair', baseUrl, code, deviceName)
  const rawStatus = typeof result?.status === 'number' ? Math.trunc(result.status) : NaN
  const status = Number.isInteger(rawStatus) && rawStatus >= 200 && rawStatus <= 599 ? rawStatus : 502
  return new Response(JSON.stringify(result?.body ?? {}), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

export async function diagnoseDesktopGateway(
  input: Parameters<IPatchbayTransport['diagnoseRemoteConnectivity']>[0]
): Promise<Awaited<ReturnType<IPatchbayTransport['diagnoseRemoteConnectivity']>>> {
  return invoke<Awaited<ReturnType<IPatchbayTransport['diagnoseRemoteConnectivity']>>>(
    'diagnoseRemoteConnectivity',
    input
  )
}
