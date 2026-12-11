import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RemotePolicyGuard } from '@core/gateway/RemotePolicyGuard'
import { createPatchbayPaths } from '@core/paths'
import { DEFAULT_SETTINGS } from '@core/config/SettingsStore'
import { createWorkspaceStore } from '@renderer/utils/workspaceStoreFactory'
import type { RemoteGatewayConfig } from '@shared/gateway'
import type { Project, Session } from '@shared/types'
import {
  buildWindowLaunchQuery,
  buildWindowLaunchUrl,
  canShowDetachedWindowAction,
  isSecondaryWindowParams,
  parseWindowLaunchParams
} from '@shared/windowParams'
import {
  WindowRegistry,
  type ManagedWebContentsLike,
  type ManagedWindowLike
} from '../src/main/windows/WindowRegistry'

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

interface FakeWindow extends ManagedWindowLike {
  sent: Array<{ channel: string; args: unknown[] }>
  emitClosed(): void
  setFocused(focused: boolean): void
  setVisible(visible: boolean): void
  setMinimized(minimized: boolean): void
  setWebContentsDestroyed(destroyed: boolean): void
  setThrowOnSend(shouldThrow: boolean): void
  destroyCalled: number
}

function createFakeWindow(id: number, opts?: { focused?: boolean; visible?: boolean }): FakeWindow {
  let destroyed = false
  let wcDestroyed = false
  let focused = opts?.focused ?? false
  let visible = opts?.visible ?? true
  let minimized = false
  let throwOnSend = false
  const closedListeners: Array<() => void> = []
  const sent: Array<{ channel: string; args: unknown[] }> = []

  const mainFrame = { frameId: id }
  const webContents: ManagedWebContentsLike = {
    mainFrame,
    isDestroyed: () => wcDestroyed || destroyed,
    send(channel: string, ...args: unknown[]) {
      if (throwOnSend) {
        throw new Error('Object has been destroyed')
      }
      sent.push({ channel, args })
    }
  }

  const fake: FakeWindow = {
    id,
    webContents,
    sent,
    destroyCalled: 0,
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    isMinimized: () => minimized,
    isFocused: () => focused,
    show() {
      visible = true
    },
    restore() {
      minimized = false
    },
    focus() {
      focused = true
    },
    close() {
      if (!destroyed) {
        destroyed = true
        for (const fn of [...closedListeners]) fn()
      }
    },
    destroy() {
      fake.destroyCalled += 1
      if (!destroyed) {
        destroyed = true
        for (const fn of [...closedListeners]) fn()
      }
    },
    on(_event, listener) {
      closedListeners.push(listener)
    },
    emitClosed() {
      destroyed = true
      for (const fn of [...closedListeners]) fn()
    },
    setFocused(val: boolean) {
      focused = val
    },
    setVisible(val: boolean) {
      visible = val
    },
    setMinimized(val: boolean) {
      minimized = val
    },
    setWebContentsDestroyed(val: boolean) {
      wcDestroyed = val
    },
    setThrowOnSend(val: boolean) {
      throwOnSend = val
    }
  }
  return fake
}

const DEFAULT_GATEWAY_CFG: RemoteGatewayConfig = {
  enabled: true,
  host: '127.0.0.1',
  port: 43123,
  publicBaseUrl: null,
  allowRemoteDiscard: true,
  forceApprovalForRemote: false,
  allowRemoteTerminal: true,
  allowRemoteExternalIde: true,
  maxActiveConnections: 4
}

describe('P7.8 WindowRegistry: multi-window lifecycle, isolation & safe event broadcast', () => {
  it('registers primary + secondary windows, isolates secondary close, and disposes only that window guard', () => {
    const registry = new WindowRegistry<FakeWindow>()
    const primaryWin = createFakeWindow(1, { focused: false })
    const projectWin = createFakeWindow(2, { focused: true })
    const workbenchWin = createFakeWindow(3, { focused: false })

    const disposePrimaryGuard = vi.fn()
    const disposeProjectGuard = vi.fn()
    const disposeWorkbenchGuard = vi.fn()

    registry.registerPrimary(primaryWin, disposePrimaryGuard)
    registry.registerSecondary(projectWin, {
      role: 'project',
      projectId: 'proj-a',
      sessionId: 'sess-1',
      disposeGuard: disposeProjectGuard
    })
    registry.registerSecondary(workbenchWin, {
      role: 'workbench',
      projectId: 'proj-a',
      sessionId: 'sess-1',
      tab: 'diff',
      relPath: 'src/app.ts',
      disposeGuard: disposeWorkbenchGuard
    })

    expect(registry.getPrimaryWindow()).toBe(primaryWin)
    expect(registry.isPrimaryWindow(primaryWin)).toBe(true)
    expect(registry.isPrimaryWindow(projectWin)).toBe(false)
    expect(registry.listAliveWindows()).toEqual([primaryWin, projectWin, workbenchWin])
    expect(registry.getSecondaryCount()).toBe(2)
    expect(registry.findByWebContents(projectWin.webContents)).toBe(projectWin)
    expect(registry.findByWebContents(workbenchWin.webContents)).toBe(workbenchWin)
    expect(registry.isAnyWindowFocused()).toBe(true)

    // Matching secondary lookup finds exact existing window for reuse
    expect(
      registry.findSecondaryMatch({
        role: 'workbench',
        projectId: 'proj-a',
        sessionId: 'sess-1',
        tab: 'diff',
        relPath: 'src/app.ts'
      })?.id
    ).toBe(3)
    expect(
      registry.findSecondaryMatch({
        role: 'workbench',
        projectId: 'proj-a',
        sessionId: 'sess-1',
        tab: 'diff',
        relPath: 'src/other.ts'
      })
    ).toBeNull()

    // Closing secondary project window ONLY disposes its own guard; primary and workbench stay intact
    projectWin.emitClosed()
    expect(disposeProjectGuard).toHaveBeenCalledTimes(1)
    expect(disposePrimaryGuard).not.toHaveBeenCalled()
    expect(disposeWorkbenchGuard).not.toHaveBeenCalled()
    expect(registry.getPrimaryWindow()).toBe(primaryWin)
    expect(registry.getSecondaryCount()).toBe(1)
    expect(registry.listAliveWindows()).toEqual([primaryWin, workbenchWin])
    expect(registry.isAnyWindowFocused()).toBe(false)

    // Primary exit destroys all remaining secondary windows and cleans up their guards
    const destroyedCount = registry.destroyAllSecondaryWindows()
    expect(destroyedCount).toBe(1)
    expect(workbenchWin.destroyCalled).toBe(1)
    expect(disposeWorkbenchGuard).toHaveBeenCalledTimes(1)
    expect(registry.getSecondaryCount()).toBe(0)
    expect(registry.getPrimaryWindow()).toBe(primaryWin)
  })

  it('safely broadcasts to all alive windows, skips destroyed windows, isolates throw errors, and sends primary-only events once', () => {
    const registry = new WindowRegistry<FakeWindow>()
    const primaryWin = createFakeWindow(10)
    const aliveSecondary = createFakeWindow(11)
    const deadWebContentsWin = createFakeWindow(12)
    const throwingWin = createFakeWindow(13)

    registry.registerPrimary(primaryWin)
    registry.registerSecondary(aliveSecondary, { role: 'project', projectId: 'p1' })
    registry.registerSecondary(deadWebContentsWin, { role: 'workbench', projectId: 'p1' })
    registry.registerSecondary(throwingWin, { role: 'workbench', projectId: 'p2' })

    deadWebContentsWin.setWebContentsDestroyed(true)
    throwingWin.setThrowOnSend(true)

    const delivered = registry.broadcast('patchbay:session-event', { seq: 42 })
    expect(delivered).toBe(2)
    expect(primaryWin.sent).toEqual([{ channel: 'patchbay:session-event', args: [{ seq: 42 }] }])
    expect(aliveSecondary.sent).toEqual([{ channel: 'patchbay:session-event', args: [{ seq: 42 }] }])
    expect(deadWebContentsWin.sent).toEqual([])
    expect(throwingWin.sent).toEqual([])

    // Primary-only events (e.g. notification sound / click) never duplicate onto secondary windows
    expect(registry.sendToPrimary('patchbay:desktop-event', { type: 'notification.sound' })).toBe(true)
    expect(primaryWin.sent).toHaveLength(2)
    expect(aliveSecondary.sent).toHaveLength(1)

    // Destroyed primary returns false gracefully
    primaryWin.emitClosed()
    expect(registry.sendToPrimary('patchbay:desktop-event', { type: 'notification.sound' })).toBe(false)
  })
})

describe('P7.8 Window Launch Params, Detached Action Gating & Multi-Window Bootstrap', () => {
  it('builds and parses URL launch parameters for project & workbench roles including Chinese paths', () => {
    const query = buildWindowLaunchQuery({
      role: 'workbench',
      projectId: 'proj-42',
      sessionId: 'sess-99',
      tab: 'diff',
      relPath: 'src/中文目录/带 空格.ts'
    })
    expect(query).toEqual({
      windowRole: 'workbench',
      projectId: 'proj-42',
      sessionId: 'sess-99',
      tab: 'diff',
      relPath: 'src/中文目录/带 空格.ts'
    })

    const url = buildWindowLaunchUrl('http://127.0.0.1:5173/', {
      role: 'workbench',
      projectId: 'proj-42',
      sessionId: 'sess-99',
      tab: 'diff',
      relPath: 'src/中文目录/带 空格.ts'
    })
    const parsed = parseWindowLaunchParams(new URL(url).search)
    expect(parsed).toEqual({
      windowRole: 'workbench',
      projectId: 'proj-42',
      sessionId: 'sess-99',
      tab: 'diff',
      relPath: 'src/中文目录/带 空格.ts'
    })
    expect(isSecondaryWindowParams(parsed)).toBe(true)

    // Unknown or empty parameters safely degrade to primary window
    const fallback = parseWindowLaunchParams('?windowRole=evil&tab=unknown&projectId=   ')
    expect(fallback).toEqual({
      windowRole: 'primary',
      projectId: null,
      sessionId: null,
      tab: null,
      relPath: null
    })
    expect(isSecondaryWindowParams(fallback)).toBe(false)
  })

  it('enforces detached window action gating across local, remote, and already-detached states', () => {
    expect(
      canShowDetachedWindowAction({
        isLocalElectron: true,
        isRemote: false,
        isDetachedWorkbench: false,
        hasProject: true
      })
    ).toBe(true)

    // Hidden in remote mode, browser mode, inside detached workbench, or without project
    expect(
      canShowDetachedWindowAction({ isLocalElectron: true, isRemote: true, hasProject: true })
    ).toBe(false)
    expect(
      canShowDetachedWindowAction({ isLocalElectron: false, isRemote: false, hasProject: true })
    ).toBe(false)
    expect(
      canShowDetachedWindowAction({
        isLocalElectron: true,
        isRemote: false,
        isDetachedWorkbench: true,
        hasProject: true
      })
    ).toBe(false)
    expect(
      canShowDetachedWindowAction({ isLocalElectron: true, isRemote: false, hasProject: false })
    ).toBe(false)
  })

  it('suppresses onboarding and pre-selects target project/session during secondary window bootstrap', async () => {
    const projA: Project = {
      id: 'proj-a',
      groupId: null,
      name: 'Alpha',
      rootPath: 'D:\\Alpha',
      vcsType: 'git',
      defaultEngine: 'codex',
      defaultModel: null,
      defaultMode: null,
      sortOrder: 0,
      createdAt: 1
    }
    const projB: Project = {
      id: 'proj-b',
      groupId: null,
      name: 'Beta',
      rootPath: 'D:\\Beta',
      vcsType: 'svn',
      defaultEngine: 'agy',
      defaultModel: null,
      defaultMode: null,
      sortOrder: 1,
      createdAt: 2
    }
    const sessB: Session = {
      id: 'sess-b',
      projectId: 'proj-b',
      groupId: null,
      title: 'Beta Session',
      engine: 'agy',
      model: null,
      mode: 'approve-edits',
      status: 'idle',
      externalSessionId: null,
      pinned: false,
      neverExpire: false,
      unread: false,
      tags: [],
      sortOrder: 0,
      parentSessionId: null,
      handoffPath: null,
      lastActiveAt: 3,
      createdAt: 3,
      archivedAt: null
    }

    const baseTransport = {
      getWorkspace: vi.fn(async () => ({
        projectGroups: [],
        projects: [projA, projB],
        sessionGroups: [],
        sessions: [sessB]
      })),
      getSettings: vi.fn(async () => ({ ...DEFAULT_SETTINGS, onboardingCompleted: false })),
      probeEnvironment: vi.fn(async () => ({
        agy: { available: true, version: '1.5.21', path: null, message: '' },
        codex: { available: true, version: '0.172.0', path: null, message: '' },
        git: { available: true, version: '2.49.0', path: null, message: '' },
        svn: { available: false, version: null, path: null, message: '' },
        checkedAt: 1
      })),
      updateSettings: vi.fn(async (patch) => ({ ...DEFAULT_SETTINGS, ...patch })),
      pickDirectory: vi.fn(async () => null),
      createProjectGroup: vi.fn(),
      updateProjectGroup: vi.fn(),
      deleteProjectGroup: vi.fn(),
      reorderProjectGroups: vi.fn(),
      createProject: vi.fn(),
      updateProject: vi.fn(),
      deleteProject: vi.fn(),
      reorderProjects: vi.fn(),
      createSessionGroup: vi.fn(),
      updateSessionGroup: vi.fn(),
      deleteSessionGroup: vi.fn(),
      reorderSessionGroups: vi.fn(),
      createSession: vi.fn(),
      updateSession: vi.fn(),
      reorderSessions: vi.fn(),
      batchSessions: vi.fn(),
      deleteSession: vi.fn()
    }

    // Secondary window pre-selects target project & session and never shows onboarding
    const secondaryStore = createWorkspaceStore({
      transport: baseTransport as never,
      getTransportMode: () => 'local-ipc'
    })
    await secondaryStore.getState().bootstrap({
      suppressOnboarding: true,
      initialProjectId: 'proj-b',
      initialSessionId: 'sess-b'
    })
    expect(secondaryStore.getState().selectedProjectId).toBe('proj-b')
    expect(secondaryStore.getState().activeSessionId).toBe('sess-b')
    expect(secondaryStore.getState().onboardingOpen).toBe(false)

    // Even with zero projects, secondary window keeps onboarding suppressed
    baseTransport.getWorkspace.mockResolvedValueOnce({
      projectGroups: [],
      projects: [],
      sessionGroups: [],
      sessions: []
    })
    await secondaryStore.getState().bootstrap({ suppressOnboarding: true })
    expect(secondaryStore.getState().onboardingOpen).toBe(false)
  })
})

describe('P7.8 RemotePolicyGuard & Full Multi-Window Wiring Regressions', () => {
  it('blocks openDetachedWindow and focusPrimaryWindow remotely at L3 in RemotePolicyGuard', () => {
    const paths = createPatchbayPaths(makeTempDir('patchbay-p78-policy-'))
    const guard = new RemotePolicyGuard(paths)

    for (const method of ['openDetachedWindow', 'focusPrimaryWindow']) {
      for (const deviceKind of ['mobile-pwa', 'remote-desktop'] as const) {
        const verdict = guard.evaluateRpc(method, [{ role: 'workbench', projectId: 'p1' }], DEFAULT_GATEWAY_CFG, deviceKind)
        expect(verdict.allowed, `${method} (${deviceKind}) must be denied`).toBe(false)
        expect(verdict.level).toBe('L3')
        expect(verdict.code).toBe('REMOTE_POLICY_DENIED')
      }
    }
  })

  it('wires WindowRegistry, per-window security, dialog sender binding, and renderer multi-window entry points', () => {
    const repoRoot = path.resolve(__dirname, '..')
    const mainSrc = fs.readFileSync(path.join(repoRoot, 'src/main/index.ts'), 'utf8')
    const registerIpcSrc = fs.readFileSync(path.join(repoRoot, 'src/main/ipc/registerIpc.ts'), 'utf8')
    const appSrc = fs.readFileSync(path.join(repoRoot, 'src/renderer/App.tsx'), 'utf8')
    const leftSrc = fs.readFileSync(path.join(repoRoot, 'src/renderer/components/LeftSidebar.tsx'), 'utf8')
    const leftMenuSrc = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/components/sidebar/useSidebarContextMenu.ts'),
      'utf8'
    )
    const rightSrc = fs.readFileSync(path.join(repoRoot, 'src/renderer/components/RightWorkbench.tsx'), 'utf8')
    const tabBarSrc = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/components/workbench/WorkbenchTabBar.tsx'),
      'utf8'
    )
    const syncSrc = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/components/workbench/useWorkbenchSync.ts'),
      'utf8'
    )
    const detachedSrc = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/components/DetachedWorkbenchShell.tsx'),
      'utf8'
    )
    const titleBarSrc = fs.readFileSync(path.join(repoRoot, 'src/renderer/components/TitleBar.tsx'), 'utf8')

    // Main process multi-window architecture & security
    expect(mainSrc).toContain('new WindowRegistry<BrowserWindow>()')
    expect(mainSrc).toContain('attachWindowSecurity(')
    expect(mainSrc).toContain('windowRegistry.registerPrimary(')
    expect(mainSrc).toContain('windowRegistry.registerSecondary(')
    expect(mainSrc).toContain('windowRegistry.destroyAllSecondaryWindows()')
    expect(mainSrc).toContain('windowRegistry.isAnyWindowFocused()')
    expect(mainSrc).toContain('openDetachedWindow')

    // IPC multi-window safe broadcast, strict sender validation & per-window dialog host
    expect(registerIpcSrc).toContain('listAliveWindows()')
    expect(registerIpcSrc).toContain('BrowserWindow.fromWebContents(evt.sender)')
    expect(registerIpcSrc).toContain("method === 'openDetachedWindow'")
    expect(registerIpcSrc).toContain("method === 'focusPrimaryWindow'")
    expect(registerIpcSrc).toContain('evt.sender !== win.webContents')
    expect(registerIpcSrc).toContain('evt.senderFrame !== win.webContents.mainFrame')

    // Renderer entry points & detached review shell
    expect(appSrc).toContain('parseWindowLaunchParams(')
    expect(appSrc).toContain('<DetachedWorkbenchShell')
    expect(appSrc).toContain('suppressOnboarding: isSecondaryWindow')
    expect(leftSrc).toContain('useSidebarContextMenu')
    expect(leftMenuSrc).toContain('在新窗口打开项目')
    expect(leftMenuSrc).toContain("role: 'project'")
    expect(rightSrc).toContain('isDetachedWindow')
    expect(tabBarSrc).toContain('在独立窗口弹出审阅')
    expect(syncSrc).toContain("role: 'workbench'")
    expect(detachedSrc).toContain('独立审阅窗')
    expect(detachedSrc).toContain('返回主窗')
    expect(detachedSrc).toContain('<RightWorkbench isDetachedWindow />')
    expect(titleBarSrc).toContain('项目副窗')
    expect(titleBarSrc).toContain('返回主窗')
  })
})
