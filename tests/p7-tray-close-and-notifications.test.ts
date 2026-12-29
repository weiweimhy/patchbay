import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_DESKTOP_GUARD,
  DEFAULT_SETTINGS,
  SettingsStore
} from '@core/config/SettingsStore'
import { createPatchbayPaths } from '@core/paths'
import {
  playDesktopNotificationSound,
  type AudioContextLike,
  type GainNodeLike,
  type OscillatorNodeLike
} from '@renderer/utils/desktopSound'
import {
  buildSettingsDraftFromSettings,
  getDirtySettingsAreas,
  isSettingsDraftDirty
} from '@renderer/utils/settingsHelpers'
import type { EventEnvelope } from '@shared/events'
import type { DesktopGuardSettings, PatchbaySettings } from '@shared/types'
import {
  DesktopNotificationService,
  type DesktopNotificationOptions,
  type NotificationLike
} from '../src/main/lifecycle/DesktopNotificationService'
import {
  APP_DISPLAY_NAME,
  cleanupStaleElectronStartMenuShortcut,
  ensureWindowsToastIdentity,
  materializeNotificationIcon,
  WINDOWS_APP_USER_MODEL_ID
} from '../src/main/lifecycle/WindowsAppIdentity'
import { WindowRegistry, type ManagedWindowLike } from '../src/main/windows/WindowRegistry'
import {
  formatTrayStatusSummary,
  TrayAndCloseGuard,
  type ActiveTaskSummary,
  type ClosePromptResult,
  type TrayLike,
  type TrayMenuItemSpec
} from '../src/main/lifecycle/TrayAndCloseGuard'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function createSettingsFixture(desktopPatch?: Partial<DesktopGuardSettings>): PatchbaySettings {
  return {
    ...structuredClone(DEFAULT_SETTINGS),
    desktop: {
      ...structuredClone(DEFAULT_DESKTOP_GUARD),
      ...desktopPatch,
      notifications: {
        ...DEFAULT_DESKTOP_GUARD.notifications,
        ...(desktopPatch?.notifications ?? {})
      }
    }
  }
}

function createFakeTray() {
  const listeners = new Map<'click' | 'double-click', Set<() => void>>()
  let destroyed = false
  let lastTooltip = ''
  let lastMenu: unknown = null

  const tray: TrayLike = {
    setToolTip: vi.fn((tip: string) => {
      lastTooltip = tip
    }),
    setContextMenu: vi.fn((menu: unknown) => {
      lastMenu = menu
    }),
    on(event, listener) {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
    },
    removeListener(event, listener) {
      listeners.get(event)?.delete(listener)
    },
    isDestroyed: () => destroyed,
    destroy: vi.fn(() => {
      destroyed = true
      listeners.clear()
    })
  }

  return {
    tray,
    getTooltip: () => lastTooltip,
    getMenu: () => lastMenu,
    isDestroyed: () => destroyed,
    emit(event: 'click' | 'double-click') {
      for (const fn of listeners.get(event) ?? []) fn()
    }
  }
}

function createCloseEvent() {
  const evt = {
    defaultPrevented: false,
    preventDefault: vi.fn(() => {
      evt.defaultPrevented = true
    })
  }
  return evt
}

function makeEnvelope(
  sessionId: string,
  event: EventEnvelope['event'],
  seq = 1
): EventEnvelope {
  return {
    sessionId,
    seq,
    timestamp: Date.now(),
    event
  }
}

describe('P7.1 SettingsStore backward compatibility & validation for desktop guard settings', () => {
  it('hydrates legacy settings.json lacking desktop field with DEFAULT_DESKTOP_GUARD and sanitizes invalid values', () => {
    const dataRoot = makeTempDir('patchbay-p71-settings-')
    const paths = createPatchbayPaths(dataRoot)
    paths.ensureBaseDirs()

    // Legacy settings file without `desktop`
    const legacy = {
      svnPath: null,
      defaultEngine: 'agy',
      defaultMode: 'approve-edits',
      autoCompact: { enabled: true, maxTokens: 512000, contextRatio: 0.7, overrides: {} }
    }
    fs.writeFileSync(paths.settingsPath, JSON.stringify(legacy), 'utf8')

    const store = new SettingsStore(paths)
    const loaded = store.get()
    expect(loaded.desktop).toEqual(DEFAULT_DESKTOP_GUARD)

    // Corrupted/invalid desktop fields fall back cleanly
    fs.writeFileSync(
      paths.settingsPath,
      JSON.stringify({
        ...legacy,
        desktop: {
          closeBehavior: 'invalid-mode',
          trayEnabled: 'yes',
          notifications: {
            enabled: 'nope',
            onApproval: false,
            onCompleted: 123,
            onError: false,
            soundEnabled: true,
            dnd: 'bad'
          }
        }
      }),
      'utf8'
    )
    const sanitized = new SettingsStore(paths).get()
    expect(sanitized.desktop).toEqual({
      closeBehavior: 'ask',
      trayEnabled: true,
      launchAtLogin: false,
      startHiddenToTray: false,
      notifications: {
        enabled: true,
        onApproval: false,
        onCompleted: true,
        onError: false,
        soundEnabled: true,
        dnd: false
      }
    })
  })

  it('deep-merges partial desktop notification updates and persists across reloads', () => {
    const dataRoot = makeTempDir('patchbay-p71-merge-')
    const paths = createPatchbayPaths(dataRoot)
    const store = new SettingsStore(paths)
    store.init()

    const updated = store.update({
      desktop: {
        closeBehavior: 'tray',
        trayEnabled: true,
        notifications: {
          ...DEFAULT_DESKTOP_GUARD.notifications,
          soundEnabled: true,
          dnd: true
        }
      }
    })
    expect(updated.desktop?.closeBehavior).toBe('tray')
    expect(updated.desktop?.notifications.soundEnabled).toBe(true)
    expect(updated.desktop?.notifications.dnd).toBe(true)

    const reloaded = new SettingsStore(paths).get()
    expect(reloaded.desktop?.closeBehavior).toBe('tray')
    expect(reloaded.desktop?.notifications.soundEnabled).toBe(true)
    expect(reloaded.desktop?.notifications.dnd).toBe(true)
    expect(reloaded.desktop?.notifications.onApproval).toBe(true)
  })
})

describe('P7.1 TrayAndCloseGuard: close protection, remember choice & system tray lifecycle', () => {
  function setupGuard(opts?: {
    desktop?: Partial<DesktopGuardSettings>
    summary?: ActiveTaskSummary
    promptResult?: ClosePromptResult
    hiddenInitially?: boolean
  }) {
    let settings = createSettingsFixture(opts?.desktop)
    let summary: ActiveTaskSummary = opts?.summary ?? {
      runningCount: 0,
      waitingApprovalCount: 0,
      totalActiveCount: 0
    }
    let mainHidden = opts?.hiddenInitially ?? false
    const fakeTrays: Array<ReturnType<typeof createFakeTray>> = []

    const showClosePrompt = vi.fn(
      async (): Promise<ClosePromptResult> => opts?.promptResult ?? { action: 'cancel', remember: false }
    )
    const hideMainWindow = vi.fn(() => {
      mainHidden = true
    })
    const showMainWindow = vi.fn(() => {
      mainHidden = false
    })
    const quitApp = vi.fn()
    const onSettingsUpdated = vi.fn()
    const updateSettings = vi.fn((patch: Partial<PatchbaySettings>) => {
      settings = {
        ...settings,
        ...patch,
        desktop: patch.desktop
          ? {
              ...(settings.desktop ?? DEFAULT_DESKTOP_GUARD),
              ...patch.desktop,
              notifications: {
                ...(settings.desktop?.notifications ?? DEFAULT_DESKTOP_GUARD.notifications),
                ...(patch.desktop.notifications ?? {})
              }
            }
          : settings.desktop
      }
      return settings
    })

    const guard = new TrayAndCloseGuard({
      hasActiveTasks: () => summary.totalActiveCount > 0,
      getActiveTaskSummary: () => summary,
      getSettings: () => settings,
      updateSettings,
      showClosePrompt,
      hideMainWindow,
      showMainWindow,
      quitApp,
      isMainWindowHidden: () => mainHidden,
      createTray: () => {
        const created = createFakeTray()
        fakeTrays.push(created)
        return created.tray
      },
      buildContextMenu: (template) => template,
      onSettingsUpdated
    })

    return {
      guard,
      fakeTrays,
      getSettings: () => settings,
      setSummary: (next: ActiveTaskSummary) => {
        summary = next
      },
      showClosePrompt,
      hideMainWindow,
      showMainWindow,
      quitApp,
      updateSettings,
      onSettingsUpdated
    }
  }

  it('allows immediate close without prompting when closeBehavior=ask and no active tasks exist', async () => {
    const ctx = setupGuard({
      desktop: { closeBehavior: 'ask', trayEnabled: true },
      summary: { runningCount: 0, waitingApprovalCount: 0, totalActiveCount: 0 }
    })
    ctx.guard.syncWithSettings()
    expect(ctx.guard.hasTray()).toBe(true)

    const evt = createCloseEvent()
    await ctx.guard.handleWindowClose(evt)

    expect(evt.defaultPrevented).toBe(false)
    expect(ctx.showClosePrompt).not.toHaveBeenCalled()
    expect(ctx.guard.getIsQuitting()).toBe(true)
    expect(ctx.fakeTrays[0]?.isDestroyed()).toBe(true)
  })

  it('prompts when tasks are active under closeBehavior=ask and persists "remember tray" choice', async () => {
    const ctx = setupGuard({
      desktop: { closeBehavior: 'ask', trayEnabled: false },
      summary: { runningCount: 2, waitingApprovalCount: 1, totalActiveCount: 3 },
      promptResult: { action: 'tray', remember: true }
    })

    const evt = createCloseEvent()
    await ctx.guard.handleWindowClose(evt)

    expect(evt.defaultPrevented).toBe(true)
    expect(ctx.showClosePrompt).toHaveBeenCalledTimes(1)
    expect(ctx.updateSettings).toHaveBeenCalledTimes(1)
    expect(ctx.getSettings().desktop?.closeBehavior).toBe('tray')
    expect(ctx.getSettings().desktop?.trayEnabled).toBe(true)
    expect(ctx.onSettingsUpdated).toHaveBeenCalledTimes(1)
    expect(ctx.hideMainWindow).toHaveBeenCalledTimes(1)
    expect(ctx.quitApp).not.toHaveBeenCalled()
    expect(ctx.guard.hasTray()).toBe(true)
  })

  it('persists "remember quit" choice and triggers safe quit with tray teardown', async () => {
    const ctx = setupGuard({
      desktop: { closeBehavior: 'ask', trayEnabled: true },
      summary: { runningCount: 1, waitingApprovalCount: 0, totalActiveCount: 1 },
      promptResult: { action: 'quit', remember: true }
    })
    ctx.guard.syncWithSettings()

    const evt = createCloseEvent()
    await ctx.guard.handleWindowClose(evt)

    expect(evt.defaultPrevented).toBe(true)
    expect(ctx.getSettings().desktop?.closeBehavior).toBe('quit')
    expect(ctx.guard.getIsQuitting()).toBe(true)
    expect(ctx.fakeTrays[0]?.isDestroyed()).toBe(true)
    expect(ctx.quitApp).toHaveBeenCalledTimes(1)
  })

  it('does not persist preference or close when user cancels active-task close prompt', async () => {
    const ctx = setupGuard({
      desktop: { closeBehavior: 'ask', trayEnabled: true },
      summary: { runningCount: 1, waitingApprovalCount: 0, totalActiveCount: 1 },
      promptResult: { action: 'cancel', remember: true }
    })

    const evt = createCloseEvent()
    await ctx.guard.handleWindowClose(evt)

    expect(evt.defaultPrevented).toBe(true)
    expect(ctx.updateSettings).not.toHaveBeenCalled()
    expect(ctx.hideMainWindow).not.toHaveBeenCalled()
    expect(ctx.quitApp).not.toHaveBeenCalled()
    expect(ctx.guard.getIsQuitting()).toBe(false)
  })

  it('hides directly to tray when closeBehavior=tray and trayEnabled=true, and quits directly when closeBehavior=quit', async () => {
    const trayCtx = setupGuard({
      desktop: { closeBehavior: 'tray', trayEnabled: true },
      summary: { runningCount: 0, waitingApprovalCount: 0, totalActiveCount: 0 }
    })
    const evt1 = createCloseEvent()
    await trayCtx.guard.handleWindowClose(evt1)
    expect(evt1.defaultPrevented).toBe(true)
    expect(trayCtx.hideMainWindow).toHaveBeenCalledTimes(1)
    expect(trayCtx.guard.hasTray()).toBe(true)

    const quitCtx = setupGuard({
      desktop: { closeBehavior: 'quit', trayEnabled: true },
      summary: { runningCount: 2, waitingApprovalCount: 1, totalActiveCount: 3 }
    })
    quitCtx.guard.syncWithSettings()
    const evt2 = createCloseEvent()
    await quitCtx.guard.handleWindowClose(evt2)
    expect(evt2.defaultPrevented).toBe(false)
    expect(quitCtx.showClosePrompt).not.toHaveBeenCalled()
    expect(quitCtx.guard.getIsQuitting()).toBe(true)
    expect(quitCtx.fakeTrays[0]?.isDestroyed()).toBe(true)
  })

  it('builds tray status menu, restores window on click/double-click, toggles DND, and destroys tray on safe quit', async () => {
    const ctx = setupGuard({
      desktop: { closeBehavior: 'ask', trayEnabled: true },
      summary: { runningCount: 2, waitingApprovalCount: 1, totalActiveCount: 3 }
    })
    ctx.guard.syncWithSettings()

    const fakeTray = ctx.fakeTrays[0]!
    expect(fakeTray.getTooltip()).toContain('运行中 2 · 待审批 1')
    expect(formatTrayStatusSummary({ runningCount: 2, waitingApprovalCount: 1, totalActiveCount: 3 })).toBe(
      '运行中 2 · 待审批 1'
    )

    const menu = fakeTray.getMenu() as TrayMenuItemSpec[]
    expect(menu.find((m) => m.id === 'status')?.label).toContain('运行中 2 · 待审批 1')
    expect(menu.find((m) => m.id === 'dnd')?.checked).toBe(false)

    // Left click & double-click restore window
    fakeTray.emit('click')
    fakeTray.emit('double-click')
    expect(ctx.showMainWindow).toHaveBeenCalledTimes(2)

    // Toggle DND via tray menu
    const dndItem = menu.find((m) => m.id === 'dnd')!
    dndItem.click?.()
    await Promise.resolve()
    expect(ctx.getSettings().desktop?.notifications.dnd).toBe(true)
    const updatedMenu = fakeTray.getMenu() as TrayMenuItemSpec[]
    expect(updatedMenu.find((m) => m.id === 'dnd')?.checked).toBe(true)

    // Safe quit from tray menu destroys tray & calls quitApp
    const quitItem = updatedMenu.find((m) => m.id === 'quit')!
    quitItem.click?.()
    expect(ctx.guard.getIsQuitting()).toBe(true)
    expect(fakeTray.isDestroyed()).toBe(true)
    expect(ctx.quitApp).toHaveBeenCalledTimes(1)
  })

  it('restores a hidden main window before destroying tray if trayEnabled is turned off', () => {
    const ctx = setupGuard({
      desktop: { closeBehavior: 'tray', trayEnabled: true }
    })
    ctx.guard.syncWithSettings()
    ctx.guard.hideToTray()
    expect(ctx.hideMainWindow).toHaveBeenCalledTimes(1)

    ctx.updateSettings({
      desktop: {
        ...ctx.getSettings().desktop!,
        trayEnabled: false,
        closeBehavior: 'ask'
      }
    })
    ctx.guard.syncWithSettings()

    expect(ctx.showMainWindow).toHaveBeenCalledTimes(1)
    expect(ctx.fakeTrays[0]?.isDestroyed()).toBe(true)
  })
})

describe('P7.1 DesktopNotificationService: focus gating, DND, per-event toggles, 3s debounce & click navigation', () => {
  function setupNotifications(opts?: {
    desktop?: Partial<DesktopGuardSettings>
    focused?: boolean
    focusedSessionId?: string | null
    useSessionFocus?: boolean
    supported?: boolean
  }) {
    let settings = createSettingsFixture(opts?.desktop)
    let focused = opts?.focused ?? false
    let focusedSessionId = opts?.focusedSessionId ?? null
    let nowMs = 10_000

    const shown: Array<{
      options: DesktopNotificationOptions
      clickHandlers: Array<() => void>
      closeHandlers: Array<() => void>
      closed: boolean
      close: ReturnType<typeof vi.fn>
    }> = []
    const onNotificationClicked = vi.fn()
    const onPlaySound = vi.fn()

    const service = new DesktopNotificationService({
      getSettings: () => settings,
      isAppFocused: () => focused,
      ...(opts?.useSessionFocus
        ? {
            isSessionFocused: (sessionId: string) => focused && focusedSessionId === sessionId
          }
        : {}),
      getSessionContext: (sessionId) => ({
        sessionTitle: `会话-${sessionId}`,
        projectId: 'proj-1',
        projectName: 'Patchbay'
      }),
      isNotificationSupported: () => opts?.supported ?? true,
      createNotification: (options): NotificationLike => {
        const close = vi.fn(() => {
          entry.closed = true
          for (const cb of entry.closeHandlers) cb()
        })
        const entry = {
          options,
          clickHandlers: [] as Array<() => void>,
          closeHandlers: [] as Array<() => void>,
          closed: false,
          close
        }
        shown.push(entry)
        return {
          on(event, listener) {
            if (event === 'click') entry.clickHandlers.push(listener)
            if (event === 'close') entry.closeHandlers.push(listener)
          },
          show: vi.fn(),
          close
        }
      },
      onNotificationClicked,
      onPlaySound,
      debounceMs: 3000,
      now: () => nowMs
    })

    return {
      service,
      shown,
      onNotificationClicked,
      onPlaySound,
      setFocused: (v: boolean) => {
        focused = v
      },
      setFocusedSessionId: (sid: string | null) => {
        focusedSessionId = sid
      },
      setSettings: (desktopPatch: Partial<DesktopGuardSettings>) => {
        settings = createSettingsFixture(desktopPatch)
      },
      advanceMs: (delta: number) => {
        nowMs += delta
      }
    }
  }

  it('suppresses notifications while focused and dispatches with click-to-session navigation when unfocused', () => {
    const ctx = setupNotifications({ focused: true })
    const approvalEnv = makeEnvelope('sess-a', {
      type: 'approval.request',
      requestId: 'req-1',
      kind: 'command',
      summary: '运行 npm test',
      rawPayload: {}
    })

    expect(ctx.service.handleEnvelope(approvalEnv)).toBe(false)
    expect(ctx.shown).toHaveLength(0)

    ctx.setFocused(false)
    expect(ctx.service.handleEnvelope(approvalEnv)).toBe(true)
    expect(ctx.shown).toHaveLength(1)
    expect(ctx.shown[0]!.options.title).toContain('等待审批')
    expect(ctx.shown[0]!.options.title).toContain('[Patchbay] 会话-sess-a')
    expect(ctx.shown[0]!.options.body).toContain('运行 npm test')

    // Click notification jumps directly to sessionId
    for (const cb of ctx.shown[0]!.clickHandlers) cb()
    expect(ctx.onNotificationClicked).toHaveBeenCalledWith({
      sessionId: 'sess-a',
      projectId: 'proj-1',
      kind: 'approval'
    })
  })

  it('enforces DND, master switch, per-event switches, fatal-only errors, and skips aborted turns', () => {
    const ctx = setupNotifications({ focused: false })

    // Non-fatal error & aborted turn never notify
    expect(
      ctx.service.handleEnvelope(
        makeEnvelope('sess-1', { type: 'error', message: 'minor warning', fatal: false })
      )
    ).toBe(false)
    expect(
      ctx.service.handleEnvelope(
        makeEnvelope('sess-1', { type: 'turn.completed', turnId: 't1', stopReason: 'aborted' })
      )
    ).toBe(false)
    expect(ctx.shown).toHaveLength(0)

    // DND suppresses all
    ctx.setSettings({ notifications: { ...DEFAULT_DESKTOP_GUARD.notifications, dnd: true } })
    expect(
      ctx.service.handleEnvelope(
        makeEnvelope('sess-1', { type: 'turn.completed', turnId: 't2', stopReason: 'end_turn' })
      )
    ).toBe(false)
    expect(ctx.shown).toHaveLength(0)

    // Master switch off suppresses all
    ctx.setSettings({ notifications: { ...DEFAULT_DESKTOP_GUARD.notifications, enabled: false } })
    expect(
      ctx.service.handleEnvelope(
        makeEnvelope('sess-1', { type: 'error', message: 'boom', fatal: true })
      )
    ).toBe(false)
    expect(ctx.shown).toHaveLength(0)

    // Per-event toggles selectively gate each event kind
    ctx.setSettings({
      notifications: {
        enabled: true,
        onApproval: false,
        onCompleted: true,
        onError: false,
        soundEnabled: true,
        dnd: false
      }
    })
    expect(
      ctx.service.handleEnvelope(
        makeEnvelope('sess-1', {
          type: 'approval.request',
          requestId: 'r1',
          kind: 'file',
          summary: 'edit file',
          rawPayload: {}
        })
      )
    ).toBe(false)
    expect(
      ctx.service.handleEnvelope(
        makeEnvelope('sess-1', { type: 'error', message: 'fatal err', fatal: true })
      )
    ).toBe(false)
    expect(
      ctx.service.handleEnvelope(
        makeEnvelope('sess-1', { type: 'turn.completed', turnId: 't3', stopReason: 'end_turn' })
      )
    ).toBe(true)
    expect(ctx.shown).toHaveLength(1)
    expect(ctx.shown[0]!.options.title).toContain('任务已完成')
    expect(ctx.onPlaySound).toHaveBeenCalledWith({ sessionId: 'sess-1', kind: 'completed' })
  })

  it('deduplicates notifications per (sessionId, kind) within 3000ms debounce window', () => {
    const ctx = setupNotifications({ focused: false })
    const errEnvA = makeEnvelope('sess-a', { type: 'error', message: 'crash 1', fatal: true })
    const errEnvB = makeEnvelope('sess-b', { type: 'error', message: 'crash 2', fatal: true })
    const doneEnvA = makeEnvelope('sess-a', { type: 'turn.completed', turnId: 't1', stopReason: 'end_turn' })

    expect(ctx.service.handleEnvelope(errEnvA)).toBe(true)
    // Same session + same kind within 2999ms -> suppressed
    ctx.advanceMs(2999)
    expect(ctx.service.handleEnvelope(errEnvA)).toBe(false)
    // Different session or different kind -> allowed
    expect(ctx.service.handleEnvelope(errEnvB)).toBe(true)
    expect(ctx.service.handleEnvelope(doneEnvA)).toBe(true)

    // Advancing past 3000ms -> allowed again
    ctx.advanceMs(1)
    expect(ctx.service.handleEnvelope(errEnvA)).toBe(true)
    expect(ctx.shown).toHaveLength(4)
  })

  it('notifies every distinct approval requestId even within 3s, deduplicates identical requestId, and dismisses on approval.resolved', () => {
    const ctx = setupNotifications({ focused: false })
    const req1 = makeEnvelope('sess-a', {
      type: 'approval.request',
      requestId: 'req-1',
      kind: 'file',
      summary: '编辑 src/a.ts',
      rawPayload: {}
    })
    const req2 = makeEnvelope('sess-a', {
      type: 'approval.request',
      requestId: 'req-2',
      kind: 'command',
      summary: '运行 npm test',
      rawPayload: {}
    })
    const req3 = makeEnvelope('sess-a', {
      type: 'approval.request',
      requestId: 'req-3',
      kind: 'file',
      summary: '编辑 src/b.ts',
      rawPayload: {}
    })

    // Three back-to-back approvals in the same session within < 500ms must ALL notify
    expect(ctx.service.handleEnvelope(req1)).toBe(true)
    ctx.advanceMs(100)
    expect(ctx.service.handleEnvelope(req2)).toBe(true)
    ctx.advanceMs(100)
    expect(ctx.service.handleEnvelope(req3)).toBe(true)
    // Re-emitting exact same requestId is deduplicated
    expect(ctx.service.handleEnvelope(req2)).toBe(false)

    expect(ctx.shown).toHaveLength(3)
    const ids = ctx.shown.map((item) => item.options.id)
    expect(ids.every((id) => typeof id === 'string' && id.startsWith('pb-apr-') && id.length <= 64)).toBe(true)
    expect(new Set(ids).size).toBe(3)

    // Resolving req-2 closes only req-2's active notification
    expect(
      ctx.service.handleEnvelope(
        makeEnvelope('sess-a', {
          type: 'approval.resolved',
          requestId: 'req-2',
          decision: 'allow',
          resolvedBy: 'local',
          resolvedAt: Date.now()
        })
      )
    ).toBe(false)
    expect(ctx.shown[0]!.close).not.toHaveBeenCalled()
    expect(ctx.shown[1]!.close).toHaveBeenCalledTimes(1)
    expect(ctx.shown[2]!.close).not.toHaveBeenCalled()
  })

  it('notifies background sessions when another session is focused, and suppresses only the actively viewed session', () => {
    const ctx = setupNotifications({
      focused: true,
      focusedSessionId: 'sess-active',
      useSessionFocus: true
    })

    // Same session currently focused -> suppressed
    expect(
      ctx.service.handleEnvelope(
        makeEnvelope('sess-active', {
          type: 'approval.request',
          requestId: 'req-active',
          kind: 'command',
          summary: 'git status',
          rawPayload: {}
        })
      )
    ).toBe(false)

    // Different session running in background -> must still notify!
    expect(
      ctx.service.handleEnvelope(
        makeEnvelope('sess-bg', {
          type: 'approval.request',
          requestId: 'req-bg',
          kind: 'command',
          summary: 'npm run build',
          rawPayload: {}
        })
      )
    ).toBe(true)
    expect(ctx.shown).toHaveLength(1)
    expect(ctx.shown[0]!.options.title).toContain('会话-sess-bg')
  })
})

describe('Windows toast identity & session-level focus tracking', () => {
  it('materializes icon idempotently and registers HKCU AppUserModelId DisplayName & IconUri on win32', async () => {
    const tmpDir = makeTempDir('patchbay-win-identity-')
    const srcIcon = path.join(tmpDir, 'resources', 'icon.png')
    const targetIcon = path.join(tmpDir, 'appdata', 'app-icon.png')
    fs.mkdirSync(path.dirname(srcIcon), { recursive: true })
    fs.writeFileSync(srcIcon, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]))

    expect(materializeNotificationIcon(srcIcon, targetIcon)).toBe(targetIcon)
    expect(fs.readFileSync(targetIcon).equals(fs.readFileSync(srcIcon))).toBe(true)

    const regCalls: string[][] = []
    let stored = ''
    const runReg = vi.fn((args: string[]) => {
      regCalls.push(args)
      if (args[0] === 'query') {
        if (!stored) throw new Error('ERROR: The system was unable to find the specified registry key')
        return stored
      }
      if (args[0] === 'add') {
        const vIdx = args.indexOf('/v')
        const dIdx = args.indexOf('/d')
        stored += `    ${args[vIdx + 1]}    REG_SZ    ${args[dIdx + 1]}\r\n`
      }
      return ''
    })

    const first = await ensureWindowsToastIdentity({
      platform: 'win32',
      sourceIconPath: srcIcon,
      targetIconPath: targetIcon,
      runReg
    })
    expect(first.appUserModelId).toBe(WINDOWS_APP_USER_MODEL_ID)
    expect(first.displayName).toBe(APP_DISPLAY_NAME)
    expect(first.iconPath).toBe(targetIcon)
    expect(first.registryUpdated).toBe(true)
    expect(regCalls.some((c) => c.includes('DisplayName') && c.includes(APP_DISPLAY_NAME))).toBe(true)
    expect(regCalls.some((c) => c.includes('IconUri') && c.includes(targetIcon))).toBe(true)

    // Second run with matching registry values performs zero reg add writes
    regCalls.length = 0
    const second = await ensureWindowsToastIdentity({
      platform: 'win32',
      sourceIconPath: srcIcon,
      targetIconPath: targetIcon,
      runReg
    })
    expect(second.registryUpdated).toBe(false)
    expect(regCalls.filter((c) => c[0] === 'add')).toHaveLength(0)

    // Non-win32 platforms never invoke reg.exe
    regCalls.length = 0
    const darwin = await ensureWindowsToastIdentity({
      platform: 'darwin',
      sourceIconPath: srcIcon,
      targetIconPath: targetIcon,
      runReg
    })
    expect(darwin.registryUpdated).toBe(false)
    expect(regCalls).toHaveLength(0)
  })

  it('removes stale Start Menu Electron.lnk only when it claims Patchbay AUMID and targets electron.exe', () => {
    const tmpDir = makeTempDir('patchbay-win-shortcut-')
    const programsDir = path.join(tmpDir, 'Microsoft', 'Windows', 'Start Menu', 'Programs')
    const shortcutPath = path.join(programsDir, 'Electron.lnk')
    fs.mkdirSync(programsDir, { recursive: true })

    // Missing shortcut -> no-op
    expect(
      cleanupStaleElectronStartMenuShortcut({
        platform: 'win32',
        appDataDir: tmpDir,
        readShortcutLink: () => ({
          target: 'D:\\repos\\patchbay\\node_modules\\electron\\dist\\electron.exe',
          appUserModelId: WINDOWS_APP_USER_MODEL_ID
        })
      })
    ).toMatchObject({ removed: false, reason: 'missing' })

    // Foreign Electron shortcut -> must be preserved
    fs.writeFileSync(shortcutPath, 'dummy')
    expect(
      cleanupStaleElectronStartMenuShortcut({
        platform: 'win32',
        appDataDir: tmpDir,
        readShortcutLink: () => ({
          target: 'C:\\other\\electron.exe',
          appUserModelId: 'com.other.app'
        })
      })
    ).toMatchObject({ removed: false, reason: 'foreign-shortcut' })
    expect(fs.existsSync(shortcutPath)).toBe(true)

    // Non-electron target with Patchbay AUMID -> must be preserved
    expect(
      cleanupStaleElectronStartMenuShortcut({
        platform: 'win32',
        appDataDir: tmpDir,
        readShortcutLink: () => ({
          target: 'C:\\Program Files\\Patchbay\\Patchbay.exe',
          appUserModelId: WINDOWS_APP_USER_MODEL_ID
        })
      })
    ).toMatchObject({ removed: false, reason: 'foreign-shortcut' })
    expect(fs.existsSync(shortcutPath)).toBe(true)

    // Owned unbranded Electron.lnk -> removed cleanly
    expect(
      cleanupStaleElectronStartMenuShortcut({
        platform: 'win32',
        appDataDir: tmpDir,
        readShortcutLink: () => ({
          target: 'D:\\repos\\patchbay\\node_modules\\electron\\dist\\electron.exe',
          appUserModelId: WINDOWS_APP_USER_MODEL_ID
        })
      })
    ).toMatchObject({ removed: true, reason: 'removed', shortcutPath })
    expect(fs.existsSync(shortcutPath)).toBe(false)

    // Non-win32 -> no-op
    expect(
      cleanupStaleElectronStartMenuShortcut({
        platform: 'darwin',
        appDataDir: tmpDir
      })
    ).toMatchObject({ removed: false, reason: 'non-win32' })
  })

  it('ships a standard Windows multi-resolution resources/icon.ico (DIB32 for 16-128px, PNG for 256px)', () => {
    const icoBuf = fs.readFileSync(path.resolve(__dirname, '..', 'resources', 'icon.ico'))
    expect(icoBuf.readUInt16LE(0)).toBe(0)
    expect(icoBuf.readUInt16LE(2)).toBe(1)
    const count = icoBuf.readUInt16LE(4)
    expect(count).toBeGreaterThanOrEqual(6)

    const sizes: number[] = []
    for (let i = 0; i < count; i++) {
      const off = 6 + i * 16
      const w = icoBuf[off] || 256
      const h = icoBuf[off + 1] || 256
      const imgSize = icoBuf.readUInt32LE(off + 8)
      const imgOff = icoBuf.readUInt32LE(off + 12)
      expect(w).toBe(h)
      sizes.push(w)

      if (w >= 256) {
        // 256x256 PNG signature
        expect(icoBuf.subarray(imgOff, imgOff + 4).toString('hex')).toBe('89504e47')
      } else {
        // Standard 32-bit BITMAPINFOHEADER (header size = 40)
        expect(icoBuf.readUInt32LE(imgOff)).toBe(40)
        expect(icoBuf.readInt32LE(imgOff + 4)).toBe(w)
        expect(icoBuf.readInt32LE(imgOff + 8)).toBe(h * 2)
        expect(icoBuf.readUInt16LE(imgOff + 14)).toBe(32)
        expect(imgSize).toBeGreaterThan(40)
      }
    }
    expect(sizes).toEqual(expect.arrayContaining([16, 24, 32, 48, 64, 128, 256]))
  })

  it('tracks activeSessionId per window in WindowRegistry and ignores detached workbench windows for session focus', () => {
    const makeWin = (id: number, focused: boolean): ManagedWindowLike => ({
      id,
      webContents: { mainFrame: {}, isDestroyed: () => false, send: vi.fn() },
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      isFocused: () => focused,
      on: vi.fn()
    })

    const registry = new WindowRegistry<ManagedWindowLike>()
    const primary = makeWin(1, true)
    const workbench = makeWin(2, true)
    registry.registerPrimary(primary)
    registry.registerSecondary(workbench, {
      role: 'workbench',
      projectId: 'proj-1',
      sessionId: 'sess-wb'
    })

    expect(registry.isSessionFocused('sess-1')).toBe(false)
    expect(registry.isSessionFocused('sess-wb')).toBe(false)

    expect(registry.setWindowActiveSession(primary, 'sess-1')).toBe(true)
    expect(registry.setWindowActiveSession(workbench, 'sess-wb')).toBe(false)
    expect(registry.isSessionFocused('sess-1')).toBe(true)
    expect(registry.isSessionFocused('sess-2')).toBe(false)
    expect(registry.isSessionFocused('sess-wb')).toBe(false)
  })
})

describe('P7.1 Web Audio notification chime & UI/Main wiring invariants', () => {
  it('synthesizes crisp additive Web Audio chimes and degrades safely when AudioContext is unavailable', () => {
    expect(playDesktopNotificationSound('completed', () => null)).toBe(false)

    const scheduled: Array<{ freqHz: number; start: number; stop: number }> = []
    const mockCtx: AudioContextLike = {
      currentTime: 1.0,
      state: 'suspended',
      destination: {},
      resume: vi.fn(),
      createOscillator: (): OscillatorNodeLike => {
        const entry = { freqHz: 0, start: 0, stop: 0 }
        scheduled.push(entry)
        return {
          type: 'sine',
          frequency: {
            setValueAtTime: vi.fn((val: number) => {
              entry.freqHz = val
            }),
            exponentialRampToValueAtTime: vi.fn()
          },
          connect: vi.fn(),
          start: vi.fn((when?: number) => {
            entry.start = when ?? 0
          }),
          stop: vi.fn((when?: number) => {
            entry.stop = when ?? 0
          })
        }
      },
      createGain: (): GainNodeLike => ({
        gain: {
          setValueAtTime: vi.fn(),
          linearRampToValueAtTime: vi.fn(),
          exponentialRampToValueAtTime: vi.fn()
        },
        connect: vi.fn()
      })
    }

    // Completed uses 3 rising notes x 4 crystal-bell partials = 12 oscillators
    expect(playDesktopNotificationSound('completed', () => mockCtx)).toBe(true)
    const completedOscs = scheduled.splice(0, scheduled.length)
    expect(completedOscs.length).toBe(12)
    expect(Math.max(...completedOscs.map((o) => o.freqHz))).toBeGreaterThan(2000)
    expect(Math.max(...completedOscs.map((o) => o.stop - o.start))).toBeGreaterThan(0.5)

    // Approval (2 x 3 = 6), Error (2 x 2 = 4), Security (3 x 3 = 9)
    expect(playDesktopNotificationSound('approval', () => mockCtx)).toBe(true)
    expect(scheduled.splice(0, scheduled.length).length).toBe(6)

    expect(playDesktopNotificationSound('error', () => mockCtx)).toBe(true)
    expect(scheduled.splice(0, scheduled.length).length).toBe(4)

    expect(playDesktopNotificationSound('security', () => mockCtx)).toBe(true)
    expect(scheduled.splice(0, scheduled.length).length).toBe(9)

    expect(mockCtx.resume).toHaveBeenCalledTimes(4)
  })

  it('tracks desktop guard & notification settings in SettingsModal dirty checks without triggering CLI/IDE probes', () => {
    const base = buildSettingsDraftFromSettings(DEFAULT_SETTINGS)
    expect(isSettingsDraftDirty(base, { ...base })).toBe(false)

    const changed = { ...base, closeBehavior: 'tray' as const, notifSoundEnabled: true }
    expect(isSettingsDraftDirty(base, changed)).toBe(true)
    expect(getDirtySettingsAreas(base, changed)).toEqual({
      defaultsChanged: true,
      svnChanged: false,
      ideChanged: false,
      contextChanged: false
    })
  })

  it('wires StatusBar DND toggle, SettingsModal desktop section inside remote-protected fieldset, App desktop event handler & main lifecycle', () => {
    const repoRoot = path.resolve(__dirname, '..')
    const statusBarSrc = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/components/StatusBar.tsx'),
      'utf8'
    )
    const settingsSrc = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/components/settings/GeneralSettingsTab.tsx'),
      'utf8'
    )
    const appSrc = fs.readFileSync(path.join(repoRoot, 'src/renderer/App.tsx'), 'utf8')
    const mainSrc = fs.readFileSync(path.join(repoRoot, 'src/main/index.ts'), 'utf8')

    expect(statusBarSrc).toContain('statusbar-dnd-btn')
    expect(statusBarSrc).toContain('BellOff')
    expect(statusBarSrc).toContain('isDesktopLocalMode')
    expect(appSrc).toContain('<StatusBar />')

    const fieldsetStart = settingsSrc.indexOf('<fieldset className="settings-fieldset" disabled={isReadOnlyRemote}>')
    const fieldsetEnd = settingsSrc.indexOf('</fieldset>', fieldsetStart)
    const desktopSectionIdx = settingsSrc.indexOf('关闭行为、系统托盘与桌面通知')
    expect(fieldsetStart).toBeGreaterThan(-1)
    expect(desktopSectionIdx).toBeGreaterThan(fieldsetStart)
    expect(desktopSectionIdx).toBeLessThan(fieldsetEnd)

    expect(appSrc).toContain('subscribeDesktopEvents')
    expect(appSrc).toContain("evt.type === 'notification.clicked'")
    expect(appSrc).toContain('playDesktopNotificationSound')

    expect(mainSrc).toContain('new TrayAndCloseGuard')
    expect(mainSrc).toContain('new DesktopNotificationService')
    expect(mainSrc).toContain('app.setName(APP_DISPLAY_NAME)')
    expect(mainSrc).toContain('app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID)')
    expect(mainSrc).toContain('cleanupOwnedElectronShortcut()')
    expect(mainSrc).toContain('ensureWindowsToastIdentity')
    expect(mainSrc).toContain("resolveResourceAssetPath('icon.ico')")
    expect(mainSrc).toContain("resolveResourceAssetPath('icon.png')")
    expect(mainSrc).toContain('isSessionFocused')
    expect(mainSrc).toContain("mainWindow.on('close'")
    expect(mainSrc).toContain('trayAndCloseGuard?.markQuitting()')
  })
})
