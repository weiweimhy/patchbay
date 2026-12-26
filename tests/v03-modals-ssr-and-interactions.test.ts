import React from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('zustand', async (importOriginal) => {
  const actual = await importOriginal<typeof import('zustand')>()
  return {
    ...actual,
    create: <T,>(initializer: import('zustand').StateCreator<T>) => {
      const api = actual.createStore(initializer)
      const useBoundStore = <U = T>(selector: (state: T) => U = (s) => s as unknown as U) =>
        React.useSyncExternalStore(
          api.subscribe,
          () => selector(api.getState()),
          () => selector(api.getState())
        )
      return Object.assign(useBoundStore, api)
    }
  }
})

const { renderToStaticMarkup } = await vi.importActual<{
  renderToStaticMarkup(element: unknown): string
}>('react-dom/server')

const workspaceStoreModPath = '../src/renderer/stores/workspaceStore'
const remoteHostStoreModPath = '../src/renderer/stores/remoteHostStore'
const orchestrationModalModPath = '../src/renderer/components/orchestration/OrchestrationTopologyModal'
const runbookModalModPath = '../src/renderer/components/orchestration/RunbookCenterModal'

interface StoreAccessor {
  getState: () => Record<string, unknown>
  getInitialState: () => Record<string, unknown>
  setState: (partial: Record<string, unknown>) => void
}

let useWorkspaceStore: StoreAccessor
let useRemoteHostStore: StoreAccessor
let OrchestrationTopologyModal: React.FC
let RunbookCenterModal: React.FC

beforeAll(async () => {
  const wsMod = (await import(workspaceStoreModPath)) as { useWorkspaceStore: StoreAccessor }
  const rhMod = (await import(remoteHostStoreModPath)) as { useRemoteHostStore: StoreAccessor }
  const orchMod = (await import(orchestrationModalModPath)) as {
    OrchestrationTopologyModal: React.FC
  }
  const rbMod = (await import(runbookModalModPath)) as { RunbookCenterModal: React.FC }
  useWorkspaceStore = wsMod.useWorkspaceStore
  useRemoteHostStore = rhMod.useRemoteHostStore
  OrchestrationTopologyModal = orchMod.OrchestrationTopologyModal
  RunbookCenterModal = rbMod.RunbookCenterModal
})

beforeEach(() => {
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState())
  useRemoteHostStore.setState(useRemoteHostStore.getInitialState())
})

afterEach(() => {
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState())
  useRemoteHostStore.setState(useRemoteHostStore.getInitialState())
})

describe('v0.3.0 Modals SSR render & store state transitions', () => {
  it('renders OrchestrationTopologyModal cleanly in closed and open states and manages focus session state', () => {
    expect(renderToStaticMarkup(React.createElement(OrchestrationTopologyModal))).toBe('')

    useWorkspaceStore.setState({ activeSessionId: 'sess-active-1' })
    const openFn = useWorkspaceStore.getState().openOrchestrationModal as (
      focusSessionId?: string | null
    ) => void
    openFn()
    expect(useWorkspaceStore.getState().orchestrationModalOpen).toBe(true)
    expect(useWorkspaceStore.getState().orchestrationFocusSessionId).toBe('sess-active-1')

    openFn('sess-explicit-2')
    expect(useWorkspaceStore.getState().orchestrationFocusSessionId).toBe('sess-explicit-2')

    const html = renderToStaticMarkup(React.createElement(OrchestrationTopologyModal))
    expect(html).toContain('role="dialog"')
    expect(html).toContain('aria-modal="true"')
    expect(html).toContain('多会话编排拓扑与聚合审阅台')
    expect(html).toContain('编排树 (0)')
    expect(html).toContain('含已归档')

    const closeFn = useWorkspaceStore.getState().closeOrchestrationModal as () => void
    closeFn()
    expect(useWorkspaceStore.getState().orchestrationModalOpen).toBe(false)
  })

  it('renders RunbookCenterModal cleanly for host and remote-controlled clients', () => {
    expect(renderToStaticMarkup(React.createElement(RunbookCenterModal))).toBe('')

    const setOpen = useWorkspaceStore.getState().setRunbookModalOpen as (open: boolean) => void
    setOpen(true)
    expect(useWorkspaceStore.getState().runbookModalOpen).toBe(true)

    // Desktop local host mode must render host-only "新建模板" button
    useRemoteHostStore.setState({ mode: 'local-ipc', connectionState: null })
    const hostHtml = renderToStaticMarkup(React.createElement(RunbookCenterModal))
    expect(hostHtml).toContain('role="dialog"')
    expect(hostHtml).toContain('aria-modal="true"')
    expect(hostHtml).toContain('本地结构化 Runbook 编排工作台')
    expect(hostHtml).toContain('新建模板')
    expect(hostHtml).toContain('模板库 (0)')
    expect(hostHtml).toContain('运行记录 (0)')

    // Remote client must not render host-only "新建模板" button
    useRemoteHostStore.setState({
      mode: 'remote-ws',
      connectionState: {
        status: 'connected',
        policy: {
          allowRemoteDiscard: false,
          forceApprovalForRemote: true,
          allowRemoteTurbo: false,
          allowRemoteTerminal: false,
          allowRemoteMobileTerminal: false,
          allowRemoteQuickEdit: false,
          allowRemoteWorktree: false,
          allowRemoteExternalIde: false,
          deviceKind: 'remote-desktop'
        }
      }
    })
    const remoteHtml = renderToStaticMarkup(React.createElement(RunbookCenterModal))
    expect(remoteHtml).toContain('本地结构化 Runbook 编排工作台')
    expect(remoteHtml).not.toContain('新建模板')

    setOpen(false)
    expect(useWorkspaceStore.getState().runbookModalOpen).toBe(false)
  })
})
