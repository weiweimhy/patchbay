import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentAdapterCallbacks, AgentPromptParams, IAgentAdapter } from '@core/adapters/types'
import { DEFAULT_REMOTE_GATEWAY, SettingsStore, sanitizePinnedGroupIds } from '@core/config/SettingsStore'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import type { EventEnvelope, UnifiedEvent, UnifiedMode } from '@shared/events'
import { DEFAULT_SHORTCUT_SETTINGS, detectShortcutConflicts } from '@shared/shortcuts'
import type { ProjectGroup, Session, SessionGroup } from '@shared/types'
import { SIDE_CHAT_SESSION_TAG } from '@renderer/utils/chatSelectionHelpers'
import { resolveComposerEnterAction } from '@renderer/utils/composerHelpers'
import {
  computeMoveGroupByOffset,
  computeSnoozeUntil,
  formatSnoozeRemaining,
  isSessionSnoozed,
  readSidebarSnoozedCollapsed,
  selectCrossProjectBoardSessions,
  selectNextActionableSession,
  selectSnoozedSessions,
  sortProjectGroupsByOrder,
  sortSessionGroupsByOrder,
  togglePinnedGroupId,
  writeSidebarSnoozedCollapsed
} from '@renderer/utils/leftSidebarHelpers'

class ControllableAdapter implements IAgentAdapter {
  readonly engine = 'agy' as const
  private readonly callbacksBySession = new Map<string, AgentAdapterCallbacks>()

  async ensureSession(): Promise<string> {
    return 'ext-session'
  }
  async setMode(_sessionId: string, _mode: UnifiedMode): Promise<void> {}
  async sendPrompt(req: AgentPromptParams, callbacks: AgentAdapterCallbacks): Promise<void> {
    this.callbacksBySession.set(req.sessionId, callbacks)
    callbacks.onEvent(req.sessionId, { type: 'turn.started', turnId: `turn-${Date.now()}` })
  }
  async respondApproval(): Promise<void> {}
  async abortTurn(): Promise<void> {}
  async compactSession(): Promise<{ method: string }> {
    return { method: 'noop' }
  }
  async closeSession(sessionId: string): Promise<void> {
    this.callbacksBySession.delete(sessionId)
  }
  async disposeAll(): Promise<void> {
    this.callbacksBySession.clear()
  }

  emit(sessionId: string, event: UnifiedEvent): void {
    const cb = this.callbacksBySession.get(sessionId)
    if (!cb) throw new Error(`No adapter callbacks registered for session ${sessionId}`)
    cb.onEvent(sessionId, event)
  }
}

function makeSession(overrides: Partial<Session> & { id: string }): Session {
  return {
    id: overrides.id,
    projectId: overrides.projectId ?? 'proj-1',
    groupId: overrides.groupId ?? null,
    title: overrides.title ?? overrides.id,
    engine: overrides.engine ?? 'agy',
    externalSessionId: null,
    model: null,
    mode: 'approve-edits',
    status: overrides.status ?? 'idle',
    unread: overrides.unread ?? false,
    pinned: overrides.pinned ?? false,
    neverExpire: false,
    sortOrder: overrides.sortOrder ?? 0,
    tags: overrides.tags ?? [],
    lastActiveAt: overrides.lastActiveAt ?? 1_000,
    archivedAt: overrides.archivedAt ?? null,
    createdAt: overrides.createdAt ?? 1_000,
    parentSessionId: null,
    handoffPath: null,
    snoozedUntil: overrides.snoozedUntil ?? null
  }
}

const tempRoots: string[] = []
const coresToDispose: PatchbayCore[] = []

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

afterEach(async () => {
  while (coresToDispose.length > 0) {
    const core = coresToDispose.pop()!
    await core.dispose()
  }
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('P9.2b Sidebar Group Pin, Session Snooze & Send-and-Move-On', () => {
  describe('1. Single-layer group pinning & settings.json persistence', () => {
    it('places pinned project & session groups first while preserving fixed sortOrder within each section', () => {
      const projectGroups: ProjectGroup[] = [
        { id: 'pg-a', name: 'Alpha', color: '#4f8cff', sortOrder: 0, collapsed: false, createdAt: 1 },
        { id: 'pg-b', name: 'Beta', color: '#34d399', sortOrder: 1, collapsed: false, createdAt: 2 },
        { id: 'pg-c', name: 'Gamma', color: '#fbbf24', sortOrder: 2, collapsed: false, createdAt: 3 },
        { id: 'pg-d', name: 'Delta', color: '#a78bfa', sortOrder: 3, collapsed: false, createdAt: 4 }
      ]

      // Pin Gamma (order 2) and Delta (order 3); pinned section keeps Gamma -> Delta (not insertion order)
      const pinned = new Set(['pg-d', 'pg-c'])
      expect(sortProjectGroupsByOrder(projectGroups, pinned).map((g) => g.id)).toEqual([
        'pg-c',
        'pg-d',
        'pg-a',
        'pg-b'
      ])

      // Move within pinned section works; crossing boundary returns null
      expect(computeMoveGroupByOffset(projectGroups, 'pg-c', -1, pinned)).toBeNull()
      expect(computeMoveGroupByOffset(projectGroups, 'pg-d', 1, pinned)).toBeNull()
      expect(computeMoveGroupByOffset(projectGroups, 'pg-d', -1, pinned)).toEqual([
        'pg-d',
        'pg-c',
        'pg-a',
        'pg-b'
      ])
      expect(computeMoveGroupByOffset(projectGroups, 'pg-a', -1, pinned)).toBeNull()
      expect(computeMoveGroupByOffset(projectGroups, 'pg-a', 1, pinned)).toEqual([
        'pg-c',
        'pg-d',
        'pg-b',
        'pg-a'
      ])

      const sessionGroups: SessionGroup[] = [
        { id: 'sg-1', projectId: 'p1', name: 'S1', sortOrder: 0, collapsed: false, archivedAt: null, createdAt: 1 },
        { id: 'sg-2', projectId: 'p1', name: 'S2', sortOrder: 1, collapsed: false, archivedAt: null, createdAt: 2 },
        { id: 'sg-3', projectId: 'p1', name: 'S3', sortOrder: 2, collapsed: false, archivedAt: null, createdAt: 3 }
      ]
      expect(sortSessionGroupsByOrder(sessionGroups, ['sg-3']).map((g) => g.id)).toEqual([
        'sg-3',
        'sg-1',
        'sg-2'
      ])

      expect(togglePinnedGroupId(['pg-a', 'pg-b'], 'pg-c')).toEqual(['pg-a', 'pg-b', 'pg-c'])
      expect(togglePinnedGroupId(['pg-a', 'pg-b'], 'pg-a')).toEqual(['pg-b'])
      expect(sanitizePinnedGroupIds(['  pg-1 ', '', 'pg-1', 'bad\0id', 123, 'pg-2'])).toEqual([
        'pg-1',
        'pg-2'
      ])
    })

    it('persists pinned group IDs in settings.json and prunes them when a group is deleted', () => {
      const dataRoot = createTempDir('patchbay-p92b-pin-')
      const repoDir = createTempDir('patchbay-p92b-repo-')
      const core = new PatchbayCore({ dataRoot, inMemoryDb: true })
      coresToDispose.push(core)

      const pg1 = core.createProjectGroup({ name: 'Core' })
      const pg2 = core.createProjectGroup({ name: 'Infra' })
      const proj = core.createProject({ name: 'App', rootPath: repoDir, groupId: pg1.id })
      const sg1 = core.createSessionGroup({ projectId: proj.id, name: 'Bugs' })
      const sg2 = core.createSessionGroup({ projectId: proj.id, name: 'Features' })

      core.updateSettings({
        pinnedProjectGroupIds: [pg2.id],
        pinnedSessionGroupIds: [sg2.id, sg1.id]
      })

      // Re-read settings.json from disk via a fresh SettingsStore instance
      const freshStore = new SettingsStore(createPatchbayPaths(dataRoot))
      const reloaded = freshStore.get()
      expect(reloaded.pinnedProjectGroupIds).toEqual([pg2.id])
      expect(reloaded.pinnedSessionGroupIds).toEqual([sg2.id, sg1.id])

      // Deleting pinned groups automatically cleans up settings.json without touching DB schema
      core.deleteProjectGroup(pg2.id)
      core.deleteSessionGroup(sg2.id)
      const afterDelete = freshStore.reload()
      expect(afterDelete.pinnedProjectGroupIds).toEqual([])
      expect(afterDelete.pinnedSessionGroupIds).toEqual([sg1.id])

      // Archiving a pinned session group automatically removes it from pinnedSessionGroupIds
      core.updateSessionGroup(sg1.id, { archivedAt: Date.now() })
      const afterArchive = freshStore.reload()
      expect(afterArchive.pinnedSessionGroupIds).toEqual([])
    })
  })

  describe('2. Session Snooze: meta.json persistence, board hiding & auto-wake', () => {
    it('computes 1h / 4h / tomorrow-09:00 presets, hides snoozed rows from top board, and defaults bottom section collapsed', () => {
      const baseNow = new Date(2026, 11, 9, 14, 30, 0, 0).getTime()
      expect(computeSnoozeUntil('1h', baseNow)).toBe(baseNow + 60 * 60 * 1000)
      expect(computeSnoozeUntil('4h', baseNow)).toBe(baseNow + 4 * 60 * 60 * 1000)
      const tomorrow9 = new Date(computeSnoozeUntil('tomorrow-9am', baseNow))
      expect(tomorrow9.getFullYear()).toBe(2026)
      expect(tomorrow9.getMonth()).toBe(11)
      expect(tomorrow9.getDate()).toBe(10)
      expect(tomorrow9.getHours()).toBe(9)
      expect(tomorrow9.getMinutes()).toBe(0)

      expect(formatSnoozeRemaining(baseNow + 25 * 60_000, baseNow)).toBe('25分钟后')
      expect(formatSnoozeRemaining(computeSnoozeUntil('tomorrow-9am', baseNow), baseNow)).toBe(
        '明天 09:00'
      )

      const s1 = makeSession({
        id: 's1',
        pinned: true,
        status: 'completed-unread',
        unread: true,
        snoozedUntil: baseNow + 3_600_000
      })
      const s2 = makeSession({
        id: 's2',
        status: 'waiting-approval',
        snoozedUntil: null
      })
      const sExpired = makeSession({
        id: 's-exp',
        status: 'completed-unread',
        unread: true,
        snoozedUntil: baseNow - 1000
      })

      expect(isSessionSnoozed(s1, baseNow)).toBe(true)
      expect(isSessionSnoozed(sExpired, baseNow)).toBe(false)
      expect(selectSnoozedSessions([s1, s2, sExpired], baseNow).map((s) => s.id)).toEqual(['s1'])
      expect(selectCrossProjectBoardSessions([s1, s2, sExpired], baseNow).map((s) => s.id)).toEqual(
        ['s2', 's-exp']
      )

      // Storage helper defaults to collapsed = true
      const mem = new Map<string, string>()
      const storage = {
        getItem: (k: string) => mem.get(k) ?? null,
        setItem: (k: string, v: string) => {
          mem.set(k, v)
        }
      }
      expect(readSidebarSnoozedCollapsed(storage)).toBe(true)
      writeSidebarSnoozedCollapsed(false, storage)
      expect(readSidebarSnoozedCollapsed(storage)).toBe(false)
    })

    it('persists snoozedUntil in private meta.json, supports manual wake, auto-wakes on approval/completed/error events and expiry', async () => {
      const dataRoot = createTempDir('patchbay-p92b-snooze-')
      const repoDir = createTempDir('patchbay-p92b-snooze-repo-')
      let clockNow = 1_700_000_000_000
      const adapter = new ControllableAdapter()
      const core = new PatchbayCore({
        dataRoot,
        inMemoryDb: true,
        now: () => clockNow,
        adapters: { agy: adapter }
      })
      coresToDispose.push(core)

      const events: EventEnvelope[] = []
      const unsub = core.subscribeSessionEvents((env) => events.push(env))

      const project = core.createProject({ name: 'Demo', rootPath: repoDir })
      const sManual = core.createSession({ projectId: project.id, title: 'Manual Wake' })
      const sApproval = core.createSession({ projectId: project.id, title: 'Approval Wake' })
      const sCompleted = core.createSession({ projectId: project.id, title: 'Completed Wake' })
      const sError = core.createSession({ projectId: project.id, title: 'Error Wake' })
      const sExpiry = core.createSession({ projectId: project.id, title: 'Expiry Wake' })

      const targetUntil = clockNow + 3_600_000
      const updated = core.updateSession(sManual.id, { snoozedUntil: targetUntil })
      expect(updated.snoozedUntil).toBe(targetUntil)

      // Verify private meta.json persistence (no SQLite schema change)
      const metaPath = createPatchbayPaths(dataRoot).sessionMetaPath(sManual.id)
      const metaRaw = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { snoozedUntil?: number }
      expect(metaRaw.snoozedUntil).toBe(targetUntil)
      expect(core.getWorkspace().sessions.find((s) => s.id === sManual.id)?.snoozedUntil).toBe(
        targetUntil
      )

      // Manual wake clears meta.json and emits session.meta
      const wokenManual = core.updateSession(sManual.id, { snoozedUntil: null })
      expect(wokenManual.snoozedUntil).toBeUndefined()
      const metaAfterWake = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<string, unknown>
      expect(metaAfterWake.snoozedUntil).toBeUndefined()

      // Start turns, then snooze them while running in background, and verify auto-wake on approval / completed / error
      await core.sendPrompt({ sessionId: sApproval.id, text: 'run approval' })
      core.updateSession(sApproval.id, { snoozedUntil: targetUntil })
      adapter.emit(sApproval.id, {
        type: 'approval.request',
        requestId: 'req-1',
        kind: 'command',
        summary: 'npm test',
        rawPayload: {}
      })
      expect(
        core.getWorkspace().sessions.find((s) => s.id === sApproval.id)?.snoozedUntil
      ).toBeUndefined()

      await core.sendPrompt({ sessionId: sCompleted.id, text: 'run complete' })
      core.updateSession(sCompleted.id, { snoozedUntil: targetUntil })
      adapter.emit(sCompleted.id, {
        type: 'turn.completed',
        turnId: 't-complete',
        stopReason: 'end_turn'
      })
      expect(
        core.getWorkspace().sessions.find((s) => s.id === sCompleted.id)?.snoozedUntil
      ).toBeUndefined()

      await core.sendPrompt({ sessionId: sError.id, text: 'run error' })
      core.updateSession(sError.id, { snoozedUntil: targetUntil })
      adapter.emit(sError.id, {
        type: 'error',
        message: 'simulated failure',
        fatal: true,
        code: 'unknown'
      })
      expect(
        core.getWorkspace().sessions.find((s) => s.id === sError.id)?.snoozedUntil
      ).toBeUndefined()

      // Timer / deadline expiry auto-wake
      core.updateSession(sExpiry.id, { snoozedUntil: clockNow + 60_000 })
      expect(core.getWorkspace().sessions.find((s) => s.id === sExpiry.id)?.snoozedUntil).toBe(
        clockNow + 60_000
      )
      clockNow += 60_001
      const wokenIds = core.reconcileExpiredSnoozes(clockNow)
      expect(wokenIds).toEqual([sExpiry.id])
      expect(
        core.getWorkspace().sessions.find((s) => s.id === sExpiry.id)?.snoozedUntil
      ).toBeUndefined()
      expect(
        events.some(
          (env) =>
            env.sessionId === sExpiry.id &&
            env.event.type === 'session.meta' &&
            env.event.snoozedUntil === null
        )
      ).toBe(true)

      // RemotePolicyGuard accepts valid snoozedUntil and rejects malformed values
      const guard = new RemotePolicyGuard(createPatchbayPaths(dataRoot))
      expect(
        guard.evaluateRpc('updateSession', [sManual.id, { snoozedUntil: clockNow + 10_000 }], DEFAULT_REMOTE_GATEWAY, 'remote-desktop').allowed
      ).toBe(true)
      expect(
        guard.evaluateRpc('updateSession', [sManual.id, { snoozedUntil: null }], DEFAULT_REMOTE_GATEWAY, 'remote-desktop').allowed
      ).toBe(true)
      expect(
        guard.evaluateRpc('updateSession', [sManual.id, { snoozedUntil: -5 }], DEFAULT_REMOTE_GATEWAY, 'remote-desktop').allowed
      ).toBe(false)
      expect(
        guard.evaluateRpc('updateSession', [sManual.id, { snoozedUntil: '1h' }], DEFAULT_REMOTE_GATEWAY, 'remote-desktop').allowed
      ).toBe(false)

      unsub()
    })
  })

  describe('3. Send & Move On candidate priority & Ctrl+Shift+Enter shortcut isolation', () => {
    it('selects next actionable session deterministically: waiting-approval -> completed-unread -> error', () => {
      const now = 2_000_000
      const current = makeSession({
        id: 'cur',
        status: 'waiting-approval',
        lastActiveAt: 9_999
      })
      const snoozedApproval = makeSession({
        id: 'snoozed-approval',
        status: 'waiting-approval',
        lastActiveAt: 9_500,
        snoozedUntil: now + 60_000
      })
      const archivedApproval = makeSession({
        id: 'archived-approval',
        status: 'waiting-approval',
        lastActiveAt: 9_400,
        archivedAt: now - 10
      })
      const sideChatApproval = makeSession({
        id: 'side-chat',
        status: 'waiting-approval',
        tags: [SIDE_CHAT_SESSION_TAG],
        lastActiveAt: 9_300
      })
      const running = makeSession({
        id: 'running-1',
        status: 'running',
        lastActiveAt: 9_200
      })
      const approvalOld = makeSession({
        id: 'approval-old',
        status: 'waiting-approval',
        lastActiveAt: 4_000
      })
      const approvalNew = makeSession({
        id: 'approval-new',
        status: 'waiting-approval',
        lastActiveAt: 5_000
      })
      const completedUnread = makeSession({
        id: 'completed-1',
        status: 'completed-unread',
        unread: true,
        lastActiveAt: 8_000
      })
      const errorSess = makeSession({
        id: 'error-1',
        status: 'error',
        lastActiveAt: 8_500
      })
      const idleSess = makeSession({
        id: 'idle-1',
        status: 'idle',
        unread: false,
        lastActiveAt: 9_000
      })

      const baseList = [
        current,
        snoozedApproval,
        archivedApproval,
        sideChatApproval,
        running,
        approvalOld,
        approvalNew,
        completedUnread,
        errorSess,
        idleSess
      ]

      // Priority 1: waiting-approval (newest first)
      const pick1 = selectNextActionableSession(baseList, current.id, { now })
      expect(pick1?.session.id).toBe('approval-new')
      expect(pick1?.reason).toBe('waiting-approval')

      // Priority 2: completed-unread beats error even if error has newer lastActiveAt
      const pick2 = selectNextActionableSession(
        baseList.filter((s) => s.id !== 'approval-new' && s.id !== 'approval-old'),
        current.id,
        { now }
      )
      expect(pick2?.session.id).toBe('completed-1')
      expect(pick2?.reason).toBe('completed-unread')

      // Priority 3: error when no approval or unread remains
      const pick3 = selectNextActionableSession(
        baseList.filter(
          (s) => s.id !== 'approval-new' && s.id !== 'approval-old' && s.id !== 'completed-1'
        ),
        current.id,
        { now }
      )
      expect(pick3?.session.id).toBe('error-1')
      expect(pick3?.reason).toBe('error')

      // Empty when only current / snoozed / archived / side-chat / running / idle remain
      const pickNone = selectNextActionableSession(
        [current, snoozedApproval, archivedApproval, sideChatApproval, running, idleSess],
        current.id,
        { now }
      )
      expect(pickNone).toBeNull()
    })

    it('routes Ctrl+Shift+Enter to send-and-move-on without colliding with Alt+Enter, Ctrl+Enter, Shift+Enter, or default shortcuts', () => {
      // Ctrl+Shift+Enter & Cmd+Shift+Enter -> send-and-move-on
      expect(
        resolveComposerEnterAction({
          key: 'Enter',
          ctrlKey: true,
          metaKey: false,
          shiftKey: true,
          altKey: false,
          sendOnEnter: true
        })
      ).toBe('send-and-move-on')
      expect(
        resolveComposerEnterAction({
          key: 'Enter',
          ctrlKey: false,
          metaKey: true,
          shiftKey: true,
          altKey: false,
          sendOnEnter: false
        })
      ).toBe('send-and-move-on')

      // Alt+Enter remains strictly isolated for follow-up queue / steer / diff accept
      expect(
        resolveComposerEnterAction({
          key: 'Enter',
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          altKey: true,
          sendOnEnter: true
        })
      ).toBe('alt-running-mode')

      // Ctrl+Enter -> modifier-submit; Shift+Enter -> newline ('none'); IME composing -> 'none'
      expect(
        resolveComposerEnterAction({
          key: 'Enter',
          ctrlKey: true,
          metaKey: false,
          shiftKey: false,
          altKey: false,
          sendOnEnter: false
        })
      ).toBe('modifier-submit')
      expect(
        resolveComposerEnterAction({
          key: 'Enter',
          ctrlKey: false,
          metaKey: false,
          shiftKey: true,
          altKey: false,
          sendOnEnter: true
        })
      ).toBe('none')
      expect(
        resolveComposerEnterAction({
          key: 'Enter',
          ctrlKey: true,
          metaKey: false,
          shiftKey: true,
          altKey: false,
          isComposing: true,
          sendOnEnter: true
        })
      ).toBe('none')

      // Default shortcut settings remain 100% conflict-free after registering Ctrl+Shift+Enter
      const defaultConflicts = Object.values(detectShortcutConflicts(DEFAULT_SHORTCUT_SETTINGS)).filter(
        Boolean
      )
      expect(defaultConflicts).toEqual([])
      const customConflict = detectShortcutConflicts({
        ...DEFAULT_SHORTCUT_SETTINGS,
        openSettings: 'Ctrl+Shift+Enter'
      }).openSettings
      expect(customConflict?.kind).toBe('builtin')
    })

    it('wires UI entrypoints in LeftSidebar, PromptComposer, and ChatPane', () => {
      const componentsDir = path.resolve(__dirname, '../src/renderer/components')
      const sidebarDir = path.join(componentsDir, 'sidebar')
      const leftSidebarSrc = [
        path.join(componentsDir, 'LeftSidebar.tsx'),
        ...fs
          .readdirSync(sidebarDir)
          .filter((name) => name.endsWith('.ts') || name.endsWith('.tsx'))
          .sort()
          .map((name) => path.join(sidebarDir, name))
      ]
        .map((file) => fs.readFileSync(file, 'utf8'))
        .join('\n')
      const composerSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/renderer/components/PromptComposer.tsx'),
        'utf8'
      )
      const chatPaneSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/renderer/components/ChatPane.tsx'),
        'utf8'
      )

      expect(leftSidebarSrc).toContain('pinnedProjectGroupIds')
      expect(leftSidebarSrc).toContain('pinnedSessionGroupIds')
      expect(leftSidebarSrc).toContain('稍后提醒（Snooze）')
      expect(leftSidebarSrc).toContain('sidebar-snoozed-section')
      expect(composerSrc).toContain('onSendAndMoveOn')
      expect(composerSrc).toContain('发送并切到下一待处理会话')
      expect(composerSrc).toContain('Ctrl+Shift+↵')
      expect(chatPaneSrc).toContain('selectNextActionableSession')
      expect(chatPaneSrc).toContain('handleSendAndMoveOn')
    })
  })
})
