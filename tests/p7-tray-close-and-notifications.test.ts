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
      activeWorkflowCount: 0,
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

  it('allows immediate close without prompting when closeBehavior=ask and no active tasks exist', () => {
    const ctx = setupGuard({
      desktop: { closeBehavior: 'ask', trayEnabled: true },
      summary: { runningCount: 0, waitingApprovalCount: 0, activeWorkflowCount: 0, totalActiveCount: 0 }
    })
    ctx.guard.syncWithSettings()
    expect(ctx.guard.hasTray()).toBe(true)

    const evt = createCloseEvent()
    ctx.guard.handleWindowClose(evt)

    expect(evt.defaultPrevented).toBe(false)
    expect(ctx.showClosePrompt).not.toHaveBeenCalled()
    expect(ctx.guard.getIsQuitting()).toBe(true)
    expect(ctx.fakeTrays[0]?.isDestroyed()).toBe(true)
  })

  it('prompts when tasks are active under closeBehavior=ask and persists "remember tray" choice', async () => {
    const ctx = setupGuard({
      desktop: { closeBehavior: 'ask', trayEnabled: false },
      summary: { runningCount: 2, waitingApprovalCount: 1, activeWorkflowCount: 1, totalActiveCount: 3 },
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
      summary: { runningCount: 1, waitingApprovalCount: 0, activeWorkflowCount: 0, totalActiveCount: 1 },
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
      summary: { runningCount: 1, waitingApprovalCount: 0, activeWorkflowCount: 0, totalActiveCount: 1 },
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

  it('hides directly to tray when closeBehavior=tray and trayEnabled=true, and quits directly when closeBehavior=quit', () => {
    const trayCtx = setupGuard({
      desktop: { closeBehavior: 'tray', trayEnabled: true },
      summary: { runningCount: 0, waitingApprovalCount: 0, activeWorkflowCount: 0, totalActiveCount: 0 }
    })
    const evt1 = createCloseEvent()
    trayCtx.guard.handleWindowClose(evt1)
    expect(evt1.defaultPrevented).toBe(true)
    expect(trayCtx.hideMainWindow).toHaveBeenCalledTimes(1)
    expect(trayCtx.guard.hasTray()).toBe(true)

    const quitCtx = setupGuard({
      desktop: { closeBehavior: 'quit', trayEnabled: true },
      summary: { runningCount: 2, waitingApprovalCount: 1, activeWorkflowCount: 0, totalActiveCount: 3 }
    })
    quitCtx.guard.syncWithSettings()
    const evt2 = createCloseEvent()
    quitCtx.guard.handleWindowClose(evt2)
    expect(evt2.defaultPrevented).toBe(false)
    expect(quitCtx.showClosePrompt).not.toHaveBeenCalled()
    expect(quitCtx.guard.getIsQuitting()).toBe(true)
    expect(quitCtx.fakeTrays[0]?.isDestroyed()).toBe(true)
  })

  it('builds tray status menu, restores window on click/double-click, toggles DND, and destroys tray on safe quit', async () => {
    const ctx = setupGuard({
      desktop: { closeBehavior: 'ask', trayEnabled: true },
      summary: { runningCount: 2, waitingApprovalCount: 1, activeWorkflowCount: 0, totalActiveCount: 3 }
    })
    ctx.guard.syncWithSettings()

    const fakeTray = ctx.fakeTrays[0]!
    expect(fakeTray.getTooltip()).toContain('运行中 2 · 待审批 1')
    expect(formatTrayStatusSummary({ runningCount: 2, waitingApprovalCount: 1, activeWorkflowCount: 0, totalActiveCount: 3 })).toBe(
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
    supported?: boolean
  }) {
    let settings = createSettingsFixture(opts?.desktop)
    let focused = opts?.focused ?? false
    let nowMs = 10_000

    const shown: Array<{ options: DesktopNotificationOptions; clickHandlers: Array<() => void> }> = []
    const onNotificationClicked = vi.fn()
    const onPlaySound = vi.fn()

    const service = new DesktopNotificationService({
      getSettings: () => settings,
      isAppFocused: () => focused,
      getSessionContext: (sessionId) => ({
        sessionTitle: `会话-${sessionId}`,
        projectId: 'proj-1',
        projectName: 'Patchbay'
      }),
      isNotificationSupported: () => opts?.supported ?? true,
      createNotification: (options): NotificationLike => {
        const entry = { options, clickHandlers: [] as Array<() => void> }
        shown.push(entry)
        return {
          on(_event, listener) {
            entry.clickHandlers.push(listener)
          },
          show: vi.fn()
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
})

describe('P7.1 Web Audio notification chime & UI/Main wiring invariants', () => {
  it('synthesizes gentle Web Audio tones cleanly and degrades safely when AudioContext is unavailable', () => {
    expect(playDesktopNotificationSound('completed', () => null)).toBe(false)

    const oscillatorsStarted: number[] = []
    const mockCtx: AudioContextLike = {
      currentTime: 1.0,
      state: 'suspended',
      destination: {},
      resume: vi.fn(),
      createOscillator: (): OscillatorNodeLike => ({
        type: 'sine',
        frequency: {
          setValueAtTime: vi.fn(),
          exponentialRampToValueAtTime: vi.fn()
        },
        connect: vi.fn(),
        start: vi.fn((when?: number) => {
          oscillatorsStarted.push(when ?? 0)
        }),
        stop: vi.fn()
      }),
      createGain: (): GainNodeLike => ({
        gain: {
          setValueAtTime: vi.fn(),
          exponentialRampToValueAtTime: vi.fn()
        },
        connect: vi.fn()
      })
    }

    expect(playDesktopNotificationSound('approval', () => mockCtx)).toBe(true)
    expect(playDesktopNotificationSound('completed', () => mockCtx)).toBe(true)
    expect(playDesktopNotificationSound('error', () => mockCtx)).toBe(true)
    expect(oscillatorsStarted.length).toBe(6)
    expect(mockCtx.resume).toHaveBeenCalledTimes(3)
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
      path.join(repoRoot, 'src/renderer/components/SettingsModal.tsx'),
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
    expect(mainSrc).toContain("mainWindow.on('close'")
    expect(mainSrc).toContain('trayAndCloseGuard?.markQuitting()')
  })
})
