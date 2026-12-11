import type React from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useChatStore } from '../stores/chatStore'
import { useLayoutStore } from '../stores/layoutStore'
import { useWorkbenchStore } from '../stores/workbenchStore'
import { useWorkspaceStore } from '../stores/workspaceStore'
import { transport } from '../transport/ElectronIpcTransport'
import {
  filterVisibleBackgroundTasks,
  getNextBackgroundTaskRevealMs,
  type SessionBackgroundTask
} from '../utils/backgroundTaskHelpers'
import {
  collectSubagentToolCalls,
  isSubagentSpawnToolCall,
  useSubagentPanelStore
} from '../utils/subagentPanelStore'

const FAST_POLL_INTERVAL_MS = 1200
const BACKGROUND_POLL_INTERVAL_MS = 2500
const SETTLE_FETCH_DELAY_MS = 450

const inFlightBySession = new Map<string, Promise<void>>()
const EMPTY_TASKS: SessionBackgroundTask[] = []

/**
 * Single-flight fetcher for a session's subagent snapshot. Shared by the unified
 * top-level poller and manual refresh buttons in popover / RightWorkbench.
 */
export function refreshSessionSubagents(
  sessionId: string,
  opts?: { showLoading?: boolean }
): Promise<void> {
  if (!sessionId || typeof transport.getSessionSubagents !== 'function') {
    return Promise.resolve()
  }
  const existing = inFlightBySession.get(sessionId)
  if (existing) return existing

  const store = useSubagentPanelStore.getState()
  if (opts?.showLoading) {
    store.setLoading(sessionId, true)
  }

  const task = transport
    .getSessionSubagents(sessionId)
    .then((snap) => {
      if (snap) {
        useSubagentPanelStore.getState().setSnapshot(sessionId, snap)
      } else {
        useSubagentPanelStore.getState().setLoading(sessionId, false)
      }
    })
    .catch((err) => {
      useSubagentPanelStore
        .getState()
        .setError(sessionId, err instanceof Error ? err.message : String(err))
    })
    .finally(() => {
      if (inFlightBySession.get(sessionId) === task) {
        inFlightBySession.delete(sessionId)
      }
    })

  inFlightBySession.set(sessionId, task)
  return task
}

/**
 * Returns visible background tasks for `sessionId`, automatically waking up once
 * when a long-running command crosses its `visibleAfterMs` threshold.
 */
export function useVisibleBackgroundTasks(
  sessionId: string | null | undefined
): SessionBackgroundTask[] {
  const rawTasks = useChatStore((s) =>
    sessionId ? s.backgroundTasksBySession[sessionId] ?? EMPTY_TASKS : EMPTY_TASKS
  )
  const [revealTick, setRevealTick] = useState(0)

  useEffect(() => {
    const waitMs = getNextBackgroundTaskRevealMs(rawTasks)
    if (waitMs === null) return
    const timer = window.setTimeout(() => {
      setRevealTick((t) => t + 1)
    }, Math.max(50, waitMs + 25))
    return () => window.clearTimeout(timer)
  }, [rawTasks, revealTick])

  return useMemo(() => {
    void revealTick
    return filterVisibleBackgroundTasks(rawTasks)
  }, [rawTasks, revealTick])
}

/**
 * Unified top-level subagent snapshot poller (mounted once in primary desktop shell).
 * Eliminates duplicate polling across popover / Hub / RightWorkbench while keeping
 * ChatPane header pills and dynamic RightWorkbench tabs accurate even when both
 * the popover and the Activity tab are closed.
 */
export const SessionSubagentPoller: React.FC = () => {
  const activeSessionId = useWorkspaceStore((s) => s.activeSessionId)
  const activeSessionProjectId = useWorkspaceStore((s) => {
    if (!s.activeSessionId) return null
    return s.sessions.find((sess) => sess.id === s.activeSessionId)?.projectId ?? null
  })
  const messages = useChatStore((s) =>
    activeSessionId ? s.messagesBySession[activeSessionId] : undefined
  )
  const streamingToolCalls = useChatStore((s) =>
    activeSessionId ? s.streamingBySession[activeSessionId]?.toolCalls : undefined
  )
  const isSending = useChatStore((s) =>
    activeSessionId ? Boolean(s.sendingBySession[activeSessionId]) : false
  )
  const panelState = useSubagentPanelStore((s) =>
    activeSessionId ? s.bySession[activeSessionId] : undefined
  )
  const rightCollapsed = useLayoutStore((s) => s.rightCollapsed)
  const rightActiveTabId = useWorkbenchStore((s) =>
    activeSessionProjectId ? s.byProject[activeSessionProjectId]?.activeTabId ?? 'builtin:hub' : null
  )

  const subagentToolCalls = useMemo(
    () => collectSubagentToolCalls(messages, streamingToolCalls),
    [messages, streamingToolCalls]
  )
  const spawnCallCount = useMemo(
    () => subagentToolCalls.filter((tc) => isSubagentSpawnToolCall(tc)).length,
    [subagentToolCalls]
  )
  const hasRunningSpawnCall = useMemo(
    () =>
      subagentToolCalls.some(
        (tc) => isSubagentSpawnToolCall(tc) && tc.status === 'running'
      ),
    [subagentToolCalls]
  )
  const callSignature = useMemo(
    () => subagentToolCalls.map((tc) => `${tc.callId}:${tc.status}`).join('|'),
    [subagentToolCalls]
  )

  const snapshot = panelState?.snapshot ?? null
  const hasSnapshotRef = useRef(Boolean(snapshot))
  hasSnapshotRef.current = Boolean(snapshot)
  const snapshotSubagents = useMemo(() => snapshot?.subagents ?? [], [snapshot?.subagents])
  const runningSubagentCount = useMemo(
    () =>
      snapshotSubagents.filter(
        (item) => item.status === 'running' || item.status === 'starting'
      ).length,
    [snapshotSubagents]
  )

  const popoverOpen = Boolean(panelState?.open)
  const activityTabVisible = !rightCollapsed && rightActiveTabId === 'builtin:activity'
  const hubTabVisible = !rightCollapsed && rightActiveTabId === 'builtin:hub'
  const isDetailSurfaceVisible = popoverOpen || activityTabVisible

  // Immediate refresh whenever session, call signature, or detail visibility activates
  const hasAnySpawnCall = spawnCallCount > 0
  const hasRunningSubagent = runningSubagentCount > 0
  useEffect(() => {
    if (!activeSessionId) return
    const needsSync =
      isDetailSurfaceVisible ||
      hubTabVisible ||
      hasAnySpawnCall ||
      hasRunningSubagent
    if (!needsSync) return
    void refreshSessionSubagents(activeSessionId, {
      showLoading: isDetailSurfaceVisible && !hasSnapshotRef.current
    })
  }, [
    activeSessionId,
    callSignature,
    isDetailSurfaceVisible,
    hubTabVisible,
    hasAnySpawnCall,
    hasRunningSubagent
  ])

  // Adaptive polling interval: fast when viewing detail/list, slower in background, 0 when idle
  const pollIntervalMs = useMemo(() => {
    if (!activeSessionId) return null
    const awaitingNewSubagent =
      spawnCallCount > snapshotSubagents.length && (isSending || hasRunningSpawnCall)
    const hasPendingWork =
      runningSubagentCount > 0 ||
      (isSending && spawnCallCount > 0) ||
      awaitingNewSubagent
    if (isDetailSurfaceVisible && (isSending || runningSubagentCount > 0 || awaitingNewSubagent)) {
      return FAST_POLL_INTERVAL_MS
    }
    if (hasPendingWork || (hubTabVisible && isSending)) {
      return BACKGROUND_POLL_INTERVAL_MS
    }
    return null
  }, [
    activeSessionId,
    isDetailSurfaceVisible,
    hubTabVisible,
    isSending,
    hasRunningSpawnCall,
    runningSubagentCount,
    spawnCallCount,
    snapshotSubagents.length
  ])

  useEffect(() => {
    if (!activeSessionId || pollIntervalMs === null) return
    const timer = window.setInterval(() => {
      void refreshSessionSubagents(activeSessionId)
    }, pollIntervalMs)
    return () => window.clearInterval(timer)
  }, [activeSessionId, pollIntervalMs])

  // Final settle fetch right after the SAME active session stops sending
  const prevSendingRef = useRef<{ sessionId: string | null; isSending: boolean }>({
    sessionId: activeSessionId,
    isSending
  })
  useEffect(() => {
    const prev = prevSendingRef.current
    prevSendingRef.current = { sessionId: activeSessionId, isSending }
    if (
      activeSessionId &&
      prev.sessionId === activeSessionId &&
      prev.isSending &&
      !isSending &&
      (spawnCallCount > 0 || runningSubagentCount > 0 || isDetailSurfaceVisible)
    ) {
      const timer = window.setTimeout(() => {
        void refreshSessionSubagents(activeSessionId)
      }, SETTLE_FETCH_DELAY_MS)
      return () => window.clearTimeout(timer)
    }
    return undefined
  }, [activeSessionId, isSending, spawnCallCount, runningSubagentCount, isDetailSurfaceVisible])

  return null
}
