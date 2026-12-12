import type {
  FileDiffSummary,
  SessionMessageSearchQuery,
  SessionMessageSearchResult
} from '@shared/types'
import type { PatchbayCore } from './PatchbayCore'

export interface CoreAsyncHooks {
  search: (input: SessionMessageSearchQuery) => Promise<SessionMessageSearchResult>
  listDiffs: (sessionId: string) => Promise<FileDiffSummary[]>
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
