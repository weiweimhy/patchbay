import type { WorkspaceSnapshot } from '@shared/transport'
import type {
  ChatMessage,
  FileDiffSummary,
  SessionMessageSearchQuery,
  SessionMessageSearchResult
} from '@shared/types'
import type { PatchbayCore } from './PatchbayCore'

export interface CoreAsyncHooks {
  search: (input: SessionMessageSearchQuery) => Promise<SessionMessageSearchResult>
  listDiffs: (sessionId: string) => Promise<FileDiffSummary[]>
  getMessages?: (sessionId: string) => Promise<ChatMessage[]>
  getWorkspace?: () => Promise<WorkspaceSnapshot>
}

const hooksByCore = new WeakMap<object, CoreAsyncHooks>()

/** Register non-blocking IPC/WS dispatch hooks for a `PatchbayCore` instance without widening its public facade. */
export function registerCoreAsyncHooks(core: object, hooks: CoreAsyncHooks): void {
  hooksByCore.set(core, hooks)
}

export function searchSessionMessagesAsync(
  core: PatchbayCore,
  input: SessionMessageSearchQuery
): Promise<SessionMessageSearchResult> {
  return hooksByCore.get(core)?.search(input) ?? Promise.resolve(core.searchSessionMessages(input))
}

export function listSessionDiffsAsync(
  core: PatchbayCore,
  sessionId: string
): Promise<FileDiffSummary[]> {
  return hooksByCore.get(core)?.listDiffs(sessionId) ?? Promise.resolve(core.listSessionDiffs(sessionId))
}

export function getSessionMessagesAsync(
  core: PatchbayCore,
  sessionId: string
): Promise<ChatMessage[]> {
  return (
    hooksByCore.get(core)?.getMessages?.(sessionId) ??
    Promise.resolve(core.getSessionMessages(sessionId))
  )
}

export function getWorkspaceAsync(core: PatchbayCore): Promise<WorkspaceSnapshot> {
  if (Object.prototype.hasOwnProperty.call(core, 'getWorkspace')) {
    return Promise.resolve().then(() => core.getWorkspace())
  }
  return hooksByCore.get(core)?.getWorkspace?.() ?? Promise.resolve(core.getWorkspace())
}
