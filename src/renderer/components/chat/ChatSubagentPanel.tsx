import React, { memo, useCallback, useEffect, useMemo, useRef } from 'react'
import type { ChatMessage, ChatToolCallItem, Session } from '@shared/types'
import { useVisibleBackgroundTasks } from '../../hooks/useSessionActivity'
import { useWorkbenchStore } from '../../stores/workbenchStore'
import { isBackgroundTaskActive } from '../../utils/backgroundTaskHelpers'
import { useSideChatStore } from '../../utils/sideChatStore'
import {
  collectSubagentToolCalls,
  isSubagentSpawnToolCall,
  useSubagentPanelStore
} from '../../utils/subagentPanelStore'
import { SessionActivityPopover } from '../SessionActivityPopover'

export interface UseChatSubagentActivityParams {
  activeSessionId: string | null
  activeProjectId: string | null
  messages: readonly ChatMessage[]
  streamingToolCalls: readonly ChatToolCallItem[] | undefined
  isSending: boolean
  sideChatOpen: boolean
}

export interface ChatSubagentActivityState {
  subagentPanelOpen: boolean
  subagentSpawnCallCount: number
  activityActiveCount: number
  activityTotalCount: number
  activityHasLiveWork: boolean
  visibleBackgroundTaskCallIds: Set<string>
  closeSubagentPanel: (sessionId: string) => void
  handleInspectSubagent: (callId: string) => void
  handleInspectBackgroundTask: (callId: string) => void
  handleToggleSubagentPanel: () => void
}

export function useChatSubagentActivity({
  activeSessionId,
  activeProjectId,
  messages,
  streamingToolCalls,
  isSending,
  sideChatOpen
}: UseChatSubagentActivityParams): ChatSubagentActivityState {
  const subagentPanelState = useSubagentPanelStore((s) =>
    activeSessionId ? s.bySession[activeSessionId] : undefined
  )
  const subagentPanelOpen = Boolean(subagentPanelState?.open)
  const closeSubagentPanel = useSubagentPanelStore((s) => s.closePanel)
  const toggleSubagentPanel = useSubagentPanelStore((s) => s.togglePanel)
  const selectSubagentByCallId = useSubagentPanelStore((s) => s.selectSubagentByCallId)
  const selectActivityTarget = useSubagentPanelStore((s) => s.selectActivityTarget)

  const subagentToolCalls = useMemo(
    () => collectSubagentToolCalls(messages, streamingToolCalls),
    [messages, streamingToolCalls]
  )
  const subagentSpawnCallCount = useMemo(
    () => subagentToolCalls.filter((tc) => isSubagentSpawnToolCall(tc)).length,
    [subagentToolCalls]
  )
  const subagentSnapshotItems = useMemo(
    () => subagentPanelState?.snapshot?.subagents ?? [],
    [subagentPanelState?.snapshot?.subagents]
  )
  const subagentRunningCount = useMemo(
    () =>
      subagentSnapshotItems.filter((item) => item.status === 'running' || item.status === 'starting')
        .length,
    [subagentSnapshotItems]
  )
  const subagentTotalCount = Math.max(subagentSnapshotItems.length, subagentSpawnCallCount)
  const subagentHasLiveWork =
    subagentRunningCount > 0 ||
    (isSending && subagentToolCalls.some((tc) => tc.status === 'running'))

  const visibleBackgroundTasks = useVisibleBackgroundTasks(activeSessionId)
  const visibleBackgroundTaskCallIds = useMemo(() => {
    const ids = new Set<string>()
    for (const task of visibleBackgroundTasks) {
      ids.add(task.callId)
      for (const ev of task.events) {
        ids.add(ev.callId)
      }
    }
    return ids
  }, [visibleBackgroundTasks])
  const activeBackgroundTaskCount = useMemo(
    () => visibleBackgroundTasks.filter((t) => isBackgroundTaskActive(t.status)).length,
    [visibleBackgroundTasks]
  )
  const runningProjectTerminalCount = useWorkbenchStore((s) => {
    if (!activeProjectId) return 0
    const proj = s.byProject[activeProjectId]
    if (!proj) return 0
    let count = 0
    for (const term of proj.terminals) {
      const code = proj.terminalExitCodes[term.terminalId]
      if (term.alive && (code === null || code === undefined)) count++
    }
    return count
  })

  const activityActiveCount =
    subagentRunningCount + activeBackgroundTaskCount + runningProjectTerminalCount
  const activityTotalCount =
    subagentTotalCount + visibleBackgroundTasks.length + runningProjectTerminalCount
  const activityHasLiveWork =
    subagentHasLiveWork || activeBackgroundTaskCount > 0 || runningProjectTerminalCount > 0

  // Keep SideChatDrawer and SessionActivityPopover mutually exclusive so main chat stays clean
  useEffect(() => {
    if (activeSessionId && sideChatOpen && subagentPanelOpen) {
      closeSubagentPanel(activeSessionId)
    }
  }, [activeSessionId, sideChatOpen, subagentPanelOpen, closeSubagentPanel])

  // Close unpinned activity popover when switching away from a session so returning later does not pop unexpectedly
  const prevActivitySessionRef = useRef<string | null>(activeSessionId)
  useEffect(() => {
    const prevId = prevActivitySessionRef.current
    prevActivitySessionRef.current = activeSessionId
    if (prevId && prevId !== activeSessionId && !useSubagentPanelStore.getState().popoverPinned) {
      closeSubagentPanel(prevId)
    }
  }, [activeSessionId, closeSubagentPanel])

  const handleInspectSubagent = useCallback(
    (callId: string) => {
      if (!activeSessionId) return
      selectSubagentByCallId(activeSessionId, callId)
      if (activeProjectId) {
        useWorkbenchStore.getState().openActivityTab(activeProjectId)
      }
    },
    [activeSessionId, activeProjectId, selectSubagentByCallId]
  )

  const handleInspectBackgroundTask = useCallback(
    (callId: string) => {
      if (!activeSessionId) return
      const match = visibleBackgroundTasks.find(
        (t) => t.callId === callId || t.events.some((ev) => ev.callId === callId)
      )
      if (match) {
        selectActivityTarget(activeSessionId, { kind: 'task', id: match.id })
      }
      if (activeProjectId) {
        useWorkbenchStore.getState().openActivityTab(activeProjectId)
      }
    },
    [activeSessionId, activeProjectId, visibleBackgroundTasks, selectActivityTarget]
  )

  const handleToggleSubagentPanel = useCallback(() => {
    if (!activeSessionId) return
    const nextOpen = toggleSubagentPanel(activeSessionId, subagentSpawnCallCount)
    if (nextOpen) {
      useSideChatStore.getState().setOpen(activeSessionId, false)
    }
  }, [activeSessionId, toggleSubagentPanel, subagentSpawnCallCount])

  return {
    subagentPanelOpen,
    subagentSpawnCallCount,
    activityActiveCount,
    activityTotalCount,
    activityHasLiveWork,
    visibleBackgroundTaskCallIds,
    closeSubagentPanel,
    handleInspectSubagent,
    handleInspectBackgroundTask,
    handleToggleSubagentPanel
  }
}

export interface ChatSubagentPanelProps {
  session: Session
  projectId: string | null
  anchorButtonRef?: React.RefObject<HTMLButtonElement | null>
  spawnCallCount: number
}

export const ChatSubagentPanel: React.FC<ChatSubagentPanelProps> = memo(
  ({ session, projectId, anchorButtonRef, spawnCallCount }) => {
    return (
      <SessionActivityPopover
        session={session}
        projectId={projectId}
        anchorButtonRef={anchorButtonRef}
        spawnCallCount={spawnCallCount}
      />
    )
  }
)
ChatSubagentPanel.displayName = 'ChatSubagentPanel'
