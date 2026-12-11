import type React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Session, SessionBatchAction, SessionGroup } from '@shared/types'
import { useContextMenuStore } from '../../stores/contextMenuStore'
import { confirmAction } from '../../stores/dialogStore'
import { pushToast } from '../../stores/toastStore'
import type { RemoteCapabilityFlags } from '../../utils/remoteHostHelpers'
import {
  parseSessionTagsInput,
  partitionSelectedByVisibility,
  resolveBatchMoveTargetGroups,
  resolveSessionMultiSelectClick,
  summarizeBatchSelectionState,
  type BatchEntrySource
} from '../../utils/leftSidebarHelpers'

import type { useSidebarTreeState } from './useSidebarTreeState'

export interface UseSidebarBatchActionsParams {
  sessionsCount: number
  sessionGroups: SessionGroup[]
  tree: Pick<
    ReturnType<typeof useSidebarTreeState>,
    | 'filteredSessions'
    | 'visibleFilteredSessionIds'
    | 'visibleFilteredSessionIdSet'
    | 'orderedVisibleTreeSessionIds'
    | 'boardOrderedSessionIds'
    | 'revealSessionInTree'
  >
  activeSessionId: string | null
  batchMode: boolean
  selectedSessionIds: string[]
  caps: RemoteCapabilityFlags
  hasBlockingInlineUi: boolean
  setBatchMode: (enabled: boolean) => void
  setBatchSelection: (ids: string[], enabled: boolean) => void
  runBatchAction: (
    action: Omit<SessionBatchAction, 'sessionIds'>,
    targetIds?: string[]
  ) => Promise<void>
  runBatchTags: (
    action: 'add-tag' | 'remove-tag',
    tags: string[],
    targetIds?: string[]
  ) => Promise<void>
  selectSession: (sessionId: string) => Promise<void>
  focusNavRowByKey: (navKey: string) => void
  clearLocalError: () => void
  reportActionError: (prefix: string, err: unknown) => void
}

export function useSidebarBatchActions(params: UseSidebarBatchActionsParams) {
  const {
    sessionsCount,
    sessionGroups,
    tree,
    activeSessionId,
    batchMode,
    selectedSessionIds,
    caps,
    hasBlockingInlineUi,
    setBatchMode,
    setBatchSelection,
    runBatchAction,
    runBatchTags,
    selectSession,
    focusNavRowByKey,
    clearLocalError,
    reportActionError
  } = params
  const {
    filteredSessions,
    visibleFilteredSessionIds,
    visibleFilteredSessionIdSet,
    orderedVisibleTreeSessionIds,
    boardOrderedSessionIds,
    revealSessionInTree
  } = tree

  const [batchTagInput, setBatchTagInput] = useState('')
  const [activeBatchDrawer, setActiveBatchDrawer] = useState<'tags' | 'move' | null>(null)
  const [batchSplitMenu, setBatchSplitMenu] = useState<'pin' | 'archive' | null>(null)
  const batchDockRef = useRef<HTMLDivElement | null>(null)
  const batchTagInputRef = useRef<HTMLInputElement | null>(null)
  const [batchEntrySource, setBatchEntrySource] = useState<BatchEntrySource>(null)
  const [selectionAnchorId, setSelectionAnchorId] = useState<string | null>(null)

  useEffect(() => {
    if (sessionsCount === 0 && batchMode) {
      setBatchEntrySource(null)
      setBatchMode(false)
    }
  }, [sessionsCount, batchMode, setBatchMode])

  useEffect(() => {
    if (!batchMode) {
      if (batchEntrySource !== null) setBatchEntrySource(null)
      if (activeBatchDrawer !== null) setActiveBatchDrawer(null)
      if (batchSplitMenu !== null) setBatchSplitMenu(null)
    }
  }, [batchMode, batchEntrySource, activeBatchDrawer, batchSplitMenu])

  useEffect(() => {
    if (!batchSplitMenu) return
    const onPointerDown = (e: MouseEvent) => {
      if (batchDockRef.current?.contains(e.target as Node)) return
      setBatchSplitMenu(null)
    }
    window.addEventListener('mousedown', onPointerDown)
    return () => window.removeEventListener('mousedown', onPointerDown)
  }, [batchSplitMenu])

  useEffect(() => {
    if (activeBatchDrawer === 'tags') {
      requestAnimationFrame(() => batchTagInputRef.current?.focus())
    }
  }, [activeBatchDrawer])

  useEffect(() => {
    if (batchMode && batchEntrySource === 'modifier' && selectedSessionIds.length === 0) {
      setBatchEntrySource(null)
      setBatchMode(false)
    }
  }, [batchMode, batchEntrySource, selectedSessionIds.length, setBatchMode])

  useEffect(() => {
    if (!batchMode) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return
      if (hasBlockingInlineUi) return
      if (useContextMenuStore.getState().menu) return
      if (document.querySelector('[role="dialog"], [aria-modal="true"]')) return
      const activeEl = document.activeElement as HTMLElement | null
      const tag = activeEl?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || activeEl?.isContentEditable) {
        return
      }
      e.preventDefault()
      if (batchSplitMenu) {
        setBatchSplitMenu(null)
        return
      }
      if (activeBatchDrawer) {
        setActiveBatchDrawer(null)
        return
      }
      setBatchEntrySource(null)
      setBatchMode(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [batchMode, batchSplitMenu, activeBatchDrawer, hasBlockingInlineUi, setBatchMode])

  const { visibleSelectedIds, hiddenSelectedIds } = useMemo(
    () => partitionSelectedByVisibility(selectedSessionIds, visibleFilteredSessionIdSet),
    [selectedSessionIds, visibleFilteredSessionIdSet]
  )

  const visibleSelectedSet = useMemo(() => new Set(visibleSelectedIds), [visibleSelectedIds])

  const selectedVisibleSessions = useMemo(
    () => filteredSessions.filter((s) => visibleSelectedSet.has(s.id)),
    [filteredSessions, visibleSelectedSet]
  )

  const allVisibleSelected =
    visibleFilteredSessionIds.length > 0 &&
    visibleSelectedIds.length === visibleFilteredSessionIds.length

  const batchMoveTargets = useMemo(
    () => resolveBatchMoveTargetGroups(selectedVisibleSessions, sessionGroups),
    [selectedVisibleSessions, sessionGroups]
  )

  const batchSelectionSummary = useMemo(
    () => summarizeBatchSelectionState(selectedVisibleSessions),
    [selectedVisibleSessions]
  )

  const batchCommonTagSet = useMemo(
    () => new Set(batchSelectionSummary.commonTags),
    [batchSelectionSummary.commonTags]
  )

  const batchPartialTagSet = useMemo(
    () => new Set(batchSelectionSummary.partialTags),
    [batchSelectionSummary.partialTags]
  )

  const batchParsedTags = useMemo(() => parseSessionTagsInput(batchTagInput), [batchTagInput])

  const latestRef = useRef({
    orderedVisibleTreeSessionIds,
    boardOrderedSessionIds,
    visibleFilteredSessionIds,
    selectedSessionIds,
    selectionAnchorId,
    activeSessionId,
    batchMode,
    batchEntrySource,
    visibleSelectedIds,
    hiddenSelectedIds,
    selectedVisibleSessions,
    sessionGroups,
    batchParsedTags,
    canDeleteResources: caps.canDeleteResources,
    revealSessionInTree
  })
  latestRef.current = {
    orderedVisibleTreeSessionIds,
    boardOrderedSessionIds,
    visibleFilteredSessionIds,
    selectedSessionIds,
    selectionAnchorId,
    activeSessionId,
    batchMode,
    batchEntrySource,
    visibleSelectedIds,
    hiddenSelectedIds,
    selectedVisibleSessions,
    sessionGroups,
    batchParsedTags,
    canDeleteResources: caps.canDeleteResources,
    revealSessionInTree
  }

  const exitBatchMode = useCallback(() => {
    setBatchEntrySource(null)
    setBatchMode(false)
  }, [setBatchMode])

  const toggleManualBatchMode = useCallback(() => {
    if (latestRef.current.batchMode) {
      setBatchEntrySource(null)
      setBatchMode(false)
    } else {
      setBatchEntrySource('manual')
      setBatchMode(true)
    }
  }, [setBatchMode])

  const handleSessionInteraction = useCallback(
    (
      session: Session,
      source: 'tree' | 'board',
      options: {
        ctrlOrMeta: boolean
        shift: boolean
        fromCheckbox?: boolean
      }
    ) => {
      const cur = latestRef.current
      const orderedVisibleIds =
        source === 'board' ? cur.boardOrderedSessionIds : cur.orderedVisibleTreeSessionIds
      const result = resolveSessionMultiSelectClick({
        clickedSessionId: session.id,
        orderedVisibleIds,
        selectedSessionIds: cur.selectedSessionIds,
        anchorSessionId: cur.selectionAnchorId,
        activeSessionId: cur.activeSessionId,
        batchMode: cur.batchMode,
        batchEntrySource: cur.batchEntrySource,
        ctrlOrMeta: options.ctrlOrMeta,
        shift: options.shift,
        fromCheckbox: options.fromCheckbox
      })

      if (result.shouldClearBrowserSelection) {
        window.getSelection?.()?.removeAllRanges()
      }

      setSelectionAnchorId(result.nextAnchorSessionId)

      if (result.kind === 'update-selection') {
        setBatchEntrySource(result.nextBatchEntrySource)
        setBatchSelection(result.nextSelectedIds, result.nextBatchMode)
        return
      }

      if (cur.batchMode || cur.selectedSessionIds.length > 0) {
        setBatchEntrySource(null)
        setBatchSelection([], false)
      }
      if (source === 'board') {
        cur.revealSessionInTree(session, { focusRow: false })
      }
      void selectSession(session.id).catch((err) => reportActionError('切换会话失败', err))
    },
    [reportActionError, selectSession, setBatchSelection]
  )

  const handleShiftArrowSession = useCallback(
    (session: Session, source: 'tree' | 'board', delta: 1 | -1) => {
      const cur = latestRef.current
      const orderedVisibleIds =
        source === 'board' ? cur.boardOrderedSessionIds : cur.orderedVisibleTreeSessionIds
      const idx = orderedVisibleIds.indexOf(session.id)
      const nextIdx = idx + delta
      if (idx < 0 || nextIdx < 0 || nextIdx >= orderedVisibleIds.length) return
      const nextId = orderedVisibleIds[nextIdx]
      const anchor =
        cur.selectionAnchorId && orderedVisibleIds.includes(cur.selectionAnchorId)
          ? cur.selectionAnchorId
          : session.id
      const result = resolveSessionMultiSelectClick({
        clickedSessionId: nextId,
        orderedVisibleIds,
        selectedSessionIds: cur.selectedSessionIds,
        anchorSessionId: anchor,
        activeSessionId: cur.activeSessionId,
        batchMode: cur.batchMode,
        batchEntrySource: cur.batchEntrySource,
        ctrlOrMeta: false,
        shift: true
      })
      setSelectionAnchorId(result.nextAnchorSessionId)
      setBatchEntrySource(result.nextBatchEntrySource)
      setBatchSelection(result.nextSelectedIds, result.nextBatchMode)
      focusNavRowByKey(`sess:${source}:${nextId}`)
    },
    [focusNavRowByKey, setBatchSelection]
  )

  const handleConfirmBatchDelete = useCallback(async () => {
    const cur = latestRef.current
    if (!cur.canDeleteResources || cur.visibleSelectedIds.length === 0) return
    const targetIds = [...cur.visibleSelectedIds]
    const count = targetIds.length
    const confirmed = await confirmAction({
      title: '批量删除会话',
      message: `确认批量删除当前可见的 ${count} 个已选会话？`,
      details: [
        '此操作不可撤销，选中会话及其临时基线缓存将被删除',
        ...(cur.hiddenSelectedIds.length > 0
          ? [`另有 ${cur.hiddenSelectedIds.length} 个被当前筛选隐藏的已选会话不会受影响`]
          : []),
        'SQLite 中的 Token 账本记录会永久保留'
      ],
      confirmLabel: `删除 ${count} 个会话`,
      tone: 'danger'
    })
    if (!confirmed) return
    try {
      clearLocalError()
      await runBatchAction({ action: 'delete' }, targetIds)
      pushToast({ tone: 'info', message: `已批量删除 ${count} 个会话` })
    } catch (err) {
      reportActionError('批量删除失败', err)
    }
  }, [clearLocalError, reportActionError, runBatchAction])

  const handleBatchTagsSubmit = useCallback(
    async (action: 'add-tag' | 'remove-tag') => {
      const cur = latestRef.current
      if (cur.visibleSelectedIds.length === 0 || cur.batchParsedTags.length === 0) return
      try {
        clearLocalError()
        await runBatchTags(action, cur.batchParsedTags, cur.visibleSelectedIds)
        setBatchTagInput('')
        pushToast({
          tone: 'success',
          message:
            action === 'add-tag'
              ? `已为 ${cur.visibleSelectedIds.length} 个会话添加 ${cur.batchParsedTags.length} 个标签`
              : `已从 ${cur.visibleSelectedIds.length} 个会话移除 ${cur.batchParsedTags.length} 个标签`
        })
      } catch (err) {
        reportActionError(action === 'add-tag' ? '批量打标签失败' : '批量移除标签失败', err)
      }
    },
    [clearLocalError, reportActionError, runBatchTags]
  )

  const handleBatchToggleAction = useCallback(
    async (action: 'pin' | 'unpin' | 'archive' | 'unarchive') => {
      const cur = latestRef.current
      if (cur.visibleSelectedIds.length === 0) return
      setBatchSplitMenu(null)
      const count = cur.visibleSelectedIds.length
      const errorTitles: Record<typeof action, string> = {
        pin: '批量置顶失败',
        unpin: '批量取消置顶失败',
        archive: '批量归档失败',
        unarchive: '批量恢复归档失败'
      }
      const restoredArchivedGroupCount =
        action === 'unarchive'
          ? new Set(
              cur.selectedVisibleSessions
                .filter((s) => s.archivedAt !== null && s.groupId !== null)
                .map((s) => s.groupId!)
                .filter((gid) =>
                  cur.sessionGroups.some((g) => g.id === gid && g.archivedAt !== null)
                )
            ).size
          : 0
      const successMessages: Record<typeof action, string> = {
        pin: `已置顶 ${count} 个会话`,
        unpin: `已取消置顶 ${count} 个会话`,
        archive: `已归档 ${count} 个会话`,
        unarchive:
          restoredArchivedGroupCount > 0
            ? `已恢复归档 ${count} 个会话，并自动恢复 ${restoredArchivedGroupCount} 个所属分组`
            : `已恢复归档 ${count} 个会话`
      }
      try {
        clearLocalError()
        await runBatchAction({ action }, cur.visibleSelectedIds)
        pushToast({ tone: 'success', message: successMessages[action] })
      } catch (err) {
        reportActionError(errorTitles[action], err)
      }
    },
    [clearLocalError, reportActionError, runBatchAction]
  )

  const handleBatchMoveToGroup = useCallback(
    async (groupId: string | null, groupLabel: string) => {
      const cur = latestRef.current
      if (cur.visibleSelectedIds.length === 0) return
      const count = cur.visibleSelectedIds.length
      try {
        clearLocalError()
        await runBatchAction({ action: 'move-group', groupId }, cur.visibleSelectedIds)
        setActiveBatchDrawer(null)
        pushToast({
          tone: 'success',
          message: `已将 ${count} 个会话移至「${groupLabel}」`
        })
      } catch (err) {
        reportActionError('批量移动分组失败', err)
      }
    },
    [clearLocalError, reportActionError, runBatchAction]
  )

  const handleSidebarSelectAllKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLElement>) => {
      if (e.nativeEvent.isComposing) return
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        e.key.toLowerCase() === 'a'
      ) {
        const target = e.target as HTMLElement | null
        const tag = target?.tagName
        if (
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          target?.isContentEditable
        ) {
          return
        }
        const cur = latestRef.current
        const targetIds =
          cur.orderedVisibleTreeSessionIds.length > 0
            ? cur.orderedVisibleTreeSessionIds
            : cur.visibleFilteredSessionIds
        if (targetIds.length === 0) return
        e.preventDefault()
        setBatchEntrySource(cur.batchMode && cur.batchEntrySource !== 'modifier' ? 'manual' : 'modifier')
        setBatchSelection(targetIds, true)
      }
    },
    [setBatchSelection]
  )

  return {
    batchTagInput,
    setBatchTagInput,
    activeBatchDrawer,
    setActiveBatchDrawer,
    batchSplitMenu,
    setBatchSplitMenu,
    batchDockRef,
    batchTagInputRef,
    batchEntrySource,
    setSelectionAnchorId,
    visibleSelectedIds,
    hiddenSelectedIds,
    visibleSelectedSet,
    selectedVisibleSessions,
    allVisibleSelected,
    batchMoveTargets,
    batchSelectionSummary,
    batchCommonTagSet,
    batchPartialTagSet,
    batchParsedTags,
    exitBatchMode,
    toggleManualBatchMode,
    handleSessionInteraction,
    handleShiftArrowSession,
    handleConfirmBatchDelete,
    handleBatchTagsSubmit,
    handleBatchToggleAction,
    handleBatchMoveToGroup,
    handleSidebarSelectAllKeyDown
  }
}
