import type { AppCloseGuardRequest, AppCloseGuardResponse } from '@shared/ipc'
import type { WriteProjectFileErrorCode, WriteProjectFileResult } from '@shared/types'
import type { ConfirmChoiceOptions, ConfirmChoiceResult } from './uiPrimitiveStores'
import { normalizeWorktreePathForCompare } from './worktreeHelpers'

export type TabCloseMode = 'single' | 'others' | 'right' | 'all'

export type QuickEditGuardActionKind =
  | 'close-tab'
  | 'close-tabs'
  | 'delete-project'
  | 'relocate-project'
  | 'remove-worktree'
  | 'switch-host'
  | 'app-close'

export interface WorkbenchTabLike {
  id: string
  kind?: string
  relPath?: string
  worktreePath?: string | null
  isExternal?: boolean
}

export interface QuickEditDraftLike {
  scopeKey: string
  projectId: string
  worktreePath: string | null
  canonicalWorktreePath: string
  relPath: string
  tabId: string
  dirty: boolean
  status: 'clean' | 'dirty' | 'saving' | 'conflict' | 'error'
  orphanedWorktree: boolean
  errorMessage: string | null
}

export type QuickEditDraftMapLike = Readonly<Record<string, QuickEditDraftLike>>

export interface QuickEditGuardFilter {
  projectId?: string
  worktreePath?: string | null
  tabIds?: ReadonlySet<string>
}

export interface QuickEditGuardFailure {
  draft: QuickEditDraftLike
  code: WriteProjectFileErrorCode
  message: string
}

export type QuickEditGuardDecision =
  | 'no-dirty'
  | 'saved'
  | 'discarded'
  | 'cancelled'
  | 'save-failed'
  | 'busy'

export interface QuickEditGuardOutcome {
  proceed: boolean
  decision: QuickEditGuardDecision
  savedScopeKeys: string[]
  failedDrafts: QuickEditGuardFailure[]
}

export interface ElectronAppCloseBridge {
  onAppCloseRequest?: (listener: (request: AppCloseGuardRequest) => void) => () => void
  respondAppCloseRequest?: (response: AppCloseGuardResponse) => void
}

export interface BeforeUnloadEventLike {
  preventDefault(): void
  returnValue: unknown
}

export interface QuickEditLifecycleDeps {
  getTabsForProject: (projectId: string) => readonly WorkbenchTabLike[]
  getDrafts: () => QuickEditDraftMapLike
  saveDraft: (scopeKey: string) => Promise<WriteProjectFileResult>
  discardDraft: (scopeKey: string) => void
  closeTabNow: (projectId: string, tabId: string) => void
  closeOtherTabsNow: (projectId: string, keepTabId: string) => void
  closeTabsToRightNow: (projectId: string, fromTabId: string) => void
  closeAllClosableTabsNow: (projectId: string) => void
  promptChoice: (options: ConfirmChoiceOptions) => Promise<ConfirmChoiceResult>
  notifyToast?: (input: {
    id?: string
    tone: 'info' | 'success' | 'warn' | 'error'
    message: string
    durationMs?: number
  }) => void
  resolveProjectName?: (projectId: string) => string | undefined
  getDefaultElectronBridge?: () => ElectronAppCloseBridge | undefined
  now?: () => number
  closeBypassTtlMs?: number
}

const MAX_LISTED_DRAFT_DETAILS = 12
const ORPHANED_WORKTREE_FALLBACK_MESSAGE =
  '所属 Worktree 已被外部删除，无法写回原目录；请复制草稿内容后再关闭。'

function filterDirtyDrafts(
  drafts: QuickEditDraftMapLike,
  filter?: QuickEditGuardFilter
): QuickEditDraftLike[] {
  const filterWt =
    filter && filter.worktreePath !== undefined
      ? normalizeWorktreePathForCompare(filter.worktreePath)
      : undefined
  const out: QuickEditDraftLike[] = []
  for (const draft of Object.values(drafts)) {
    if (!draft.dirty) continue
    if (filter?.projectId !== undefined && draft.projectId !== filter.projectId) continue
    if (filterWt !== undefined && draft.canonicalWorktreePath !== filterWt) continue
    if (filter?.tabIds !== undefined && !filter.tabIds.has(draft.tabId)) continue
    out.push(draft)
  }
  return out
}

function hasAnyDirtyDraft(
  drafts: QuickEditDraftMapLike,
  filter?: QuickEditGuardFilter
): boolean {
  return filterDirtyDrafts(drafts, filter).length > 0
}

/**
 * Computes the exact set of non-builtin tab IDs affected by a close action.
 */
export function collectAffectedTabIdsForClose(
  tabs: readonly WorkbenchTabLike[],
  mode: TabCloseMode,
  targetTabId?: string
): Set<string> {
  const affected = new Set<string>()
  if (tabs.length === 0) return affected

  if (mode === 'single') {
    if (!targetTabId || targetTabId.startsWith('builtin:')) return affected
    if (tabs.some((t) => t.id === targetTabId)) {
      affected.add(targetTabId)
    }
    return affected
  }

  if (mode === 'others') {
    for (const tab of tabs) {
      if (!tab.id.startsWith('builtin:') && tab.id !== targetTabId) {
        affected.add(tab.id)
      }
    }
    return affected
  }

  if (mode === 'right') {
    if (!targetTabId) return affected
    const pivotIdx = tabs.findIndex((t) => t.id === targetTabId)
    if (pivotIdx < 0) return affected
    for (let i = pivotIdx + 1; i < tabs.length; i += 1) {
      const tab = tabs[i]
      if (tab && !tab.id.startsWith('builtin:')) {
        affected.add(tab.id)
      }
    }
    return affected
  }

  for (const tab of tabs) {
    if (!tab.id.startsWith('builtin:')) {
      affected.add(tab.id)
    }
  }
  return affected
}

export function isQuickEditDraftDirectlySaveable(draft: QuickEditDraftLike): boolean {
  return !draft.orphanedWorktree && draft.status !== 'conflict'
}

function formatDraftDetailLine(
  draft: QuickEditDraftLike,
  opts?: {
    includeProjectName?: boolean
    resolveProjectName?: (projectId: string) => string | undefined
  }
): string {
  const prefix =
    opts?.includeProjectName && opts.resolveProjectName
      ? (() => {
          const name = opts.resolveProjectName(draft.projectId)
          return name ? `[${name}] ` : ''
        })()
      : ''
  const wtTag = draft.worktreePath ? '（Worktree）' : ''
  const statusSuffix = draft.orphanedWorktree
    ? ' — 所属 Worktree 已被外部删除，不可写回（建议先取消并复制草稿）'
    : draft.status === 'conflict'
      ? ' — 磁盘文件已冲突，不可直接覆盖（建议先取消并复制草稿或重载）'
      : ''
  return `${prefix}${draft.relPath}${wtTag}${statusSuffix}`
}

export function buildQuickEditGuardPrompt(params: {
  actionKind: QuickEditGuardActionKind
  dirtyDrafts: readonly QuickEditDraftLike[]
  contextLabel?: string
  resolveProjectName?: (projectId: string) => string | undefined
}): ConfirmChoiceOptions {
  const { actionKind, dirtyDrafts, contextLabel, resolveProjectName } = params
  const count = dirtyDrafts.length
  const isSingle = count === 1
  const singleDraft = dirtyDrafts[0]
  const hasAnySaveable = dirtyDrafts.some(isQuickEditDraftDirectlySaveable)
  const hasAnyBlocked = dirtyDrafts.some((d) => !isQuickEditDraftDirectlySaveable(d))
  const includeProjectName = actionKind === 'app-close' || actionKind === 'switch-host'

  const details = dirtyDrafts
    .slice(0, MAX_LISTED_DRAFT_DETAILS)
    .map((d) => formatDraftDetailLine(d, { includeProjectName, resolveProjectName }))
  if (count > MAX_LISTED_DRAFT_DETAILS) {
    details.push(`…以及其余 ${count - MAX_LISTED_DRAFT_DETAILS} 个未保存文件`)
  }

  let title: string
  let message: string

  switch (actionKind) {
    case 'close-tab':
      title = '关闭前保存未保存修改？'
      message =
        isSingle && singleDraft
          ? `文件 ${singleDraft.relPath} 存在未保存修改。`
          : `即将关闭的标签页中有 ${count} 个文件存在未保存修改。`
      break
    case 'close-tabs':
      title = '批量关闭前保存未保存修改？'
      message =
        isSingle && singleDraft
          ? `受影响的标签页中，文件 ${singleDraft.relPath} 存在未保存修改。`
          : `即将关闭的标签页中有 ${count} 个文件存在未保存修改。`
      break
    case 'delete-project':
      title = '移除项目前处理未保存修改？'
      message = contextLabel
        ? `项目「${contextLabel}」中仍有 ${count} 个文件存在未保存修改，移除后内存草稿将被清理。`
        : `该项目中仍有 ${count} 个文件存在未保存修改，移除后内存草稿将被清理。`
      break
    case 'relocate-project':
      title = '修改项目路径前处理未保存修改？'
      message = contextLabel
        ? `项目「${contextLabel}」中仍有 ${count} 个文件存在未保存修改，修改路径后当前工作台内存草稿将被清理。`
        : `该项目中仍有 ${count} 个文件存在未保存修改，修改路径后当前工作台内存草稿将被清理。`
      break
    case 'remove-worktree':
      title = '清理 Worktree 前处理未保存修改？'
      message = contextLabel
        ? `Worktree「${contextLabel}」中仍有 ${count} 个文件存在未保存修改，清理前请选择处理方式。`
        : `该 Worktree 中仍有 ${count} 个文件存在未保存修改，清理前请选择处理方式。`
      break
    case 'switch-host':
      title = '切换主机前保存未保存修改？'
      message = contextLabel
        ? `当前共有 ${count} 个文件存在未保存修改，${contextLabel}将重置当前工作台并清空内存草稿。`
        : `当前共有 ${count} 个文件存在未保存修改，切换或断开远程主机将重置工作台并清空内存草稿。`
      break
    case 'app-close':
      title = '退出前保存未保存修改？'
      message =
        isSingle && singleDraft
          ? `文件 ${singleDraft.relPath} 存在未保存修改，退出 Patchbay 将清空内存草稿。`
          : `当前共有 ${count} 个文件存在未保存修改，退出 Patchbay 将清空内存草稿。`
      break
  }

  if (!hasAnySaveable) {
    return {
      title,
      message: `${message}所列草稿当前不可直接写回磁盘，如需保留请先取消并复制草稿内容。`,
      details,
      primaryLabel: isSingle ? '放弃修改并继续' : '全部放弃并继续',
      primaryTone: 'danger',
      cancelLabel: '取消'
    }
  }

  if (hasAnyBlocked) {
    details.push('提示：若选择保存，含冲突或已删除 Worktree 的草稿将保存失败并中止本次操作，以防丢稿。')
  }

  return {
    title,
    message,
    details,
    primaryLabel: isSingle ? '保存' : '全部保存',
    primaryTone: 'primary',
    secondaryLabel: isSingle ? '放弃' : '全部放弃',
    secondaryTone: 'danger',
    cancelLabel: '取消'
  }
}

export interface QuickEditLifecycleCoordinator {
  requestCloseTab(projectId: string, tabId: string): Promise<QuickEditGuardOutcome>
  requestCloseOtherTabs(projectId: string, keepTabId: string): Promise<QuickEditGuardOutcome>
  requestCloseTabsToRight(projectId: string, fromTabId: string): Promise<QuickEditGuardOutcome>
  requestCloseAllClosableTabs(projectId: string): Promise<QuickEditGuardOutcome>
  requestDeleteProjectGuard(projectId: string, projectName?: string): Promise<QuickEditGuardOutcome>
  requestRelocateProjectGuard(projectId: string, projectName?: string): Promise<QuickEditGuardOutcome>
  requestRemoveWorktreeGuard(
    projectId: string,
    worktreePath: string,
    worktreeLabel?: string
  ): Promise<QuickEditGuardOutcome>
  requestSwitchHostGuard(contextLabel?: string): Promise<QuickEditGuardOutcome>
  requestAppCloseGuard(opts?: { onBeforePrompt?: () => void }): Promise<QuickEditGuardOutcome>
  markApprovedAppCloseBypass(): void
  clearApprovedAppCloseBypass(): void
  hasApprovedAppCloseBypass(): boolean
  handleBeforeUnload(event: BeforeUnloadEventLike): boolean
  bindElectronAppCloseGuard(bridge?: ElectronAppCloseBridge | null): () => void
}

export function createQuickEditLifecycleCoordinator(
  deps: QuickEditLifecycleDeps
): QuickEditLifecycleCoordinator {
  const nowFn = deps.now ?? (() => Date.now())
  const closeBypassTtlMs = deps.closeBypassTtlMs ?? 10_000
  let approvedCloseBypassUntil = 0
  let inFlightGuard = false

  const markApprovedAppCloseBypass = () => {
    approvedCloseBypassUntil = nowFn() + closeBypassTtlMs
  }

  const clearApprovedAppCloseBypass = () => {
    approvedCloseBypassUntil = 0
  }

  const hasApprovedAppCloseBypass = (): boolean => {
    return approvedCloseBypassUntil > 0 && nowFn() <= approvedCloseBypassUntil
  }

  const resolveDirtyGuard = async (params: {
    actionKind: QuickEditGuardActionKind
    filter?: QuickEditGuardFilter
    contextLabel?: string
    discardDraftsOnDiscard: boolean
    onBeforePrompt?: () => void
  }): Promise<QuickEditGuardOutcome> => {
    const dirtyDrafts = filterDirtyDrafts(deps.getDrafts(), params.filter)
    if (dirtyDrafts.length === 0) {
      return {
        proceed: true,
        decision: 'no-dirty',
        savedScopeKeys: [],
        failedDrafts: []
      }
    }

    if (dirtyDrafts.some((d) => d.status === 'saving')) {
      deps.notifyToast?.({
        id: 'quick-edit-guard-saving',
        tone: 'warn',
        message: '存在正在保存中的文件，请稍候保存完成后再试',
        durationMs: 2800
      })
      return {
        proceed: false,
        decision: 'busy',
        savedScopeKeys: [],
        failedDrafts: []
      }
    }

    if (inFlightGuard) {
      return {
        proceed: false,
        decision: 'busy',
        savedScopeKeys: [],
        failedDrafts: []
      }
    }

    inFlightGuard = true
    try {
      params.onBeforePrompt?.()

      const hasAnySaveable = dirtyDrafts.some(isQuickEditDraftDirectlySaveable)
      const promptOpts = buildQuickEditGuardPrompt({
        actionKind: params.actionKind,
        dirtyDrafts,
        contextLabel: params.contextLabel,
        resolveProjectName: deps.resolveProjectName
      })
      const choice = await deps.promptChoice(promptOpts)

      if (choice === 'cancel') {
        return {
          proceed: false,
          decision: 'cancelled',
          savedScopeKeys: [],
          failedDrafts: []
        }
      }

      // When no draft is directly saveable, the primary button is "放弃修改并继续"
      const shouldDiscard = choice === 'secondary' || (!hasAnySaveable && choice === 'primary')
      if (shouldDiscard) {
        if (params.discardDraftsOnDiscard) {
          for (const draft of dirtyDrafts) {
            deps.discardDraft(draft.scopeKey)
          }
        }
        return {
          proceed: true,
          decision: 'discarded',
          savedScopeKeys: [],
          failedDrafts: []
        }
      }

      // Save / Save All sequentially so shared file locks & UI state remain deterministic.
      // Partial failures: succeeded items stay clean; failed items stay dirty & abort original action.
      const savedScopeKeys: string[] = []
      const failedDrafts: QuickEditGuardFailure[] = []

      for (const draft of dirtyDrafts) {
        const latestBefore = deps.getDrafts()[draft.scopeKey]
        if (!latestBefore || !latestBefore.dirty) {
          savedScopeKeys.push(draft.scopeKey)
          continue
        }
        if (latestBefore.orphanedWorktree) {
          failedDrafts.push({
            draft: latestBefore,
            code: 'WORKTREE_UNAVAILABLE',
            message: latestBefore.errorMessage ?? ORPHANED_WORKTREE_FALLBACK_MESSAGE
          })
          continue
        }
        if (latestBefore.status === 'conflict') {
          failedDrafts.push({
            draft: latestBefore,
            code: 'CONFLICT',
            message:
              latestBefore.errorMessage ?? '磁盘文件已冲突，请先复制草稿并重新加载磁盘版本'
          })
          continue
        }

        let res: WriteProjectFileResult
        try {
          res = await deps.saveDraft(draft.scopeKey)
        } catch (err) {
          failedDrafts.push({
            draft: latestBefore,
            code: 'WRITE_FAILED',
            message: err instanceof Error ? err.message : String(err)
          })
          continue
        }

        if (!res.ok) {
          const latestAfterFail = deps.getDrafts()[draft.scopeKey] ?? latestBefore
          failedDrafts.push({
            draft: latestAfterFail,
            code: res.code,
            message: res.message
          })
          continue
        }

        // Guard against user typing again while save was in flight
        const latestAfter = deps.getDrafts()[draft.scopeKey]
        if (latestAfter && latestAfter.dirty) {
          failedDrafts.push({
            draft: latestAfter,
            code: 'FILE_BUSY',
            message: '保存过程中检测到新的编辑输入，请再次保存后重试'
          })
          continue
        }

        savedScopeKeys.push(draft.scopeKey)
      }

      if (failedDrafts.length > 0) {
        const first = failedDrafts[0]!
        const summaryMsg =
          savedScopeKeys.length > 0
            ? `已保存 ${savedScopeKeys.length} 个文件，仍有 ${failedDrafts.length} 个保存失败（如 ${first.draft.relPath}：${first.message}），已保留失败草稿并中止操作`
            : `保存失败（${first.draft.relPath}：${first.message}），已保留草稿并中止操作`
        deps.notifyToast?.({
          id: 'quick-edit-guard-save-failed',
          tone: first.code === 'CONFLICT' ? 'warn' : 'error',
          message: summaryMsg,
          durationMs: 5000
        })
        return {
          proceed: false,
          decision: 'save-failed',
          savedScopeKeys,
          failedDrafts
        }
      }

      return {
        proceed: true,
        decision: 'saved',
        savedScopeKeys,
        failedDrafts: []
      }
    } finally {
      inFlightGuard = false
    }
  }

  const executeTabClose = async (
    projectId: string,
    mode: TabCloseMode,
    targetTabId?: string
  ): Promise<QuickEditGuardOutcome> => {
    const tabs = deps.getTabsForProject(projectId)
    const affectedTabIds = collectAffectedTabIdsForClose(tabs, mode, targetTabId)
    const performClose = () => {
      if (mode === 'single' && targetTabId) {
        deps.closeTabNow(projectId, targetTabId)
      } else if (mode === 'others' && targetTabId) {
        deps.closeOtherTabsNow(projectId, targetTabId)
      } else if (mode === 'right' && targetTabId) {
        deps.closeTabsToRightNow(projectId, targetTabId)
      } else if (mode === 'all') {
        deps.closeAllClosableTabsNow(projectId)
      }
    }

    if (affectedTabIds.size === 0) {
      return {
        proceed: true,
        decision: 'no-dirty',
        savedScopeKeys: [],
        failedDrafts: []
      }
    }

    // Fast synchronous path when no affected tab has a dirty draft (zero-frame latency)
    const hasDirty = hasAnyDirtyDraft(deps.getDrafts(), {
      projectId,
      tabIds: affectedTabIds
    })
    if (!hasDirty) {
      performClose()
      return {
        proceed: true,
        decision: 'no-dirty',
        savedScopeKeys: [],
        failedDrafts: []
      }
    }

    const outcome = await resolveDirtyGuard({
      actionKind: mode === 'single' ? 'close-tab' : 'close-tabs',
      filter: { projectId, tabIds: affectedTabIds },
      discardDraftsOnDiscard: false
    })
    if (outcome.proceed) {
      performClose()
    }
    return outcome
  }

  return {
    requestCloseTab(projectId, tabId) {
      return executeTabClose(projectId, 'single', tabId)
    },

    requestCloseOtherTabs(projectId, keepTabId) {
      return executeTabClose(projectId, 'others', keepTabId)
    },

    requestCloseTabsToRight(projectId, fromTabId) {
      return executeTabClose(projectId, 'right', fromTabId)
    },

    requestCloseAllClosableTabs(projectId) {
      return executeTabClose(projectId, 'all')
    },

    requestDeleteProjectGuard(projectId, projectName) {
      return resolveDirtyGuard({
        actionKind: 'delete-project',
        filter: { projectId },
        contextLabel: projectName ?? deps.resolveProjectName?.(projectId),
        discardDraftsOnDiscard: true
      })
    },

    requestRelocateProjectGuard(projectId, projectName) {
      return resolveDirtyGuard({
        actionKind: 'relocate-project',
        filter: { projectId },
        contextLabel: projectName ?? deps.resolveProjectName?.(projectId),
        discardDraftsOnDiscard: true
      })
    },

    requestRemoveWorktreeGuard(projectId, worktreePath, worktreeLabel) {
      return resolveDirtyGuard({
        actionKind: 'remove-worktree',
        filter: { projectId, worktreePath },
        contextLabel: worktreeLabel ?? worktreePath,
        discardDraftsOnDiscard: true
      })
    },

    requestSwitchHostGuard(contextLabel) {
      return resolveDirtyGuard({
        actionKind: 'switch-host',
        contextLabel,
        discardDraftsOnDiscard: true
      })
    },

    async requestAppCloseGuard(opts) {
      if (!hasAnyDirtyDraft(deps.getDrafts())) {
        markApprovedAppCloseBypass()
        return {
          proceed: true,
          decision: 'no-dirty',
          savedScopeKeys: [],
          failedDrafts: []
        }
      }

      const outcome = await resolveDirtyGuard({
        actionKind: 'app-close',
        discardDraftsOnDiscard: true,
        onBeforePrompt: opts?.onBeforePrompt
      })
      if (outcome.proceed) {
        markApprovedAppCloseBypass()
      } else {
        clearApprovedAppCloseBypass()
      }
      return outcome
    },

    markApprovedAppCloseBypass,
    clearApprovedAppCloseBypass,
    hasApprovedAppCloseBypass,

    handleBeforeUnload(event) {
      if (hasApprovedAppCloseBypass()) {
        return false
      }
      if (!hasAnyDirtyDraft(deps.getDrafts())) {
        return false
      }
      event.preventDefault()
      event.returnValue = ''
      return true
    },

    bindElectronAppCloseGuard(bridge) {
      const targetBridge = bridge ?? deps.getDefaultElectronBridge?.()
      if (
        !targetBridge ||
        typeof targetBridge.onAppCloseRequest !== 'function' ||
        typeof targetBridge.respondAppCloseRequest !== 'function'
      ) {
        return () => {}
      }

      const respond = targetBridge.respondAppCloseRequest.bind(targetBridge)
      const unsubscribe = targetBridge.onAppCloseRequest((request) => {
        const requestId = request?.requestId
        if (!requestId) return

        // Fast path: no dirty drafts -> reply allow immediately without flashing hidden window
        if (!hasAnyDirtyDraft(deps.getDrafts())) {
          markApprovedAppCloseBypass()
          respond({ requestId, action: 'allow' })
          return
        }

        void (async () => {
          try {
            const outcome = await resolveDirtyGuard({
              actionKind: 'app-close',
              discardDraftsOnDiscard: true,
              onBeforePrompt: () => {
                respond({ requestId, action: 'reveal' })
              }
            })
            if (outcome.proceed) {
              markApprovedAppCloseBypass()
              respond({ requestId, action: 'allow' })
            } else {
              clearApprovedAppCloseBypass()
              respond({ requestId, action: 'cancel' })
            }
          } catch {
            clearApprovedAppCloseBypass()
            respond({ requestId, action: 'cancel' })
          }
        })()
      })

      return () => {
        unsubscribe()
      }
    }
  }
}
