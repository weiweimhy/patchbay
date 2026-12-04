import { create } from 'zustand'
import type { IPatchbayTransport } from '@shared/transport'
import type {
  CreateGlobalPluginInput,
  GlobalPlugin,
  GlobalPluginState,
  PluginDockSettings,
  UpdateGlobalPluginPatch
} from '@shared/types'
import {
  clampPluginDockWidth,
  DEFAULT_PLUGIN_DOCK_SETTINGS,
  findIdlePluginsToHibernate,
  normalizePluginDockSettings,
  resolveActivePluginId
} from './pluginDockHelpers'

export type PluginDockTransport = Pick<
  IPatchbayTransport,
  | 'getSettings'
  | 'updateSettings'
  | 'listGlobalPlugins'
  | 'createGlobalPlugin'
  | 'updateGlobalPlugin'
  | 'deleteGlobalPlugin'
  | 'reorderGlobalPlugins'
  | 'getPluginRuntimeStates'
  | 'setPluginRuntimeStatus'
  | 'pickPluginHtmlFile'
>

export interface PluginDockStoreState {
  plugins: GlobalPlugin[]
  runtimeStates: Record<string, GlobalPluginState>
  dockSettings: PluginDockSettings
  loaded: boolean
  loading: boolean
  manageModalOpen: boolean
  editingPluginId: string | null
  error: string | null

  bootstrap(): Promise<void>
  reset(): void
  refresh(): Promise<void>
  selectPlugin(id: string): Promise<void>
  activatePlugin(id: string): Promise<GlobalPluginState | null>
  hibernatePlugin(id: string): Promise<void>
  hibernateAllPlugins(collapseDock?: boolean): Promise<number>
  setCollapsed(collapsed: boolean): Promise<void>
  setWidth(width: number, persist?: boolean): Promise<void>
  setAutoHibernateMinutes(minutes: number | null): Promise<void>
  createPlugin(input: CreateGlobalPluginInput, activateAfterCreate?: boolean): Promise<GlobalPlugin>
  updatePlugin(id: string, patch: UpdateGlobalPluginPatch): Promise<GlobalPlugin>
  deletePlugin(id: string): Promise<void>
  reorderPlugins(orderedIds: string[]): Promise<void>
  pickHtmlFile(): Promise<string | null>
  openManageModal(editingPluginId?: string | null): void
  closeManageModal(): void
  clearError(): void
  runIdleHibernationCheck(nowTs?: number): Promise<string[]>
}

function toStateMap(states: GlobalPluginState[]): Record<string, GlobalPluginState> {
  const map: Record<string, GlobalPluginState> = {}
  for (const s of states) {
    map[s.pluginId] = s
  }
  return map
}

/**
 * Pure, transport-injectable factory for the isolated GlobalPluginDock Zustand store.
 * Intentionally decoupled from workspace/chat/workbench/workflow stores so switching
 * projects or sessions never unmounts, reloads, or reorders global plugins.
 */
export function createPluginDockStore(dockTransport: PluginDockTransport) {
  return create<PluginDockStoreState>((set, get) => {
    const persistDockSettings = async (nextDock: PluginDockSettings): Promise<void> => {
      const normalized = normalizePluginDockSettings(nextDock)
      set({ dockSettings: normalized })
      try {
        const updated = await dockTransport.updateSettings({ pluginDock: normalized })
        if (updated?.pluginDock) {
          set({ dockSettings: normalizePluginDockSettings(updated.pluginDock) })
        }
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) })
      }
    }

    return {
      plugins: [],
      runtimeStates: {},
      dockSettings: { ...DEFAULT_PLUGIN_DOCK_SETTINGS },
      loaded: false,
      loading: false,
      manageModalOpen: false,
      editingPluginId: null,
      error: null,

      reset() {
        set({
          plugins: [],
          runtimeStates: {},
          dockSettings: { ...DEFAULT_PLUGIN_DOCK_SETTINGS },
          loaded: false,
          loading: false,
          manageModalOpen: false,
          editingPluginId: null,
          error: null
        })
      },

      async bootstrap() {
        if (get().loading) return
        set({ loading: true, error: null })
        try {
          const [plugins, states, settings] = await Promise.all([
            dockTransport.listGlobalPlugins(),
            dockTransport.getPluginRuntimeStates(),
            dockTransport.getSettings()
          ])
          const normalizedDock = normalizePluginDockSettings(settings?.pluginDock)
          const resolvedActiveId = resolveActivePluginId(plugins, normalizedDock.activePluginId)
          set({
            plugins,
            runtimeStates: toStateMap(states),
            dockSettings: {
              ...normalizedDock,
              activePluginId: resolvedActiveId
            },
            loaded: true,
            loading: false
          })
        } catch (err) {
          set({
            loading: false,
            loaded: true,
            error: err instanceof Error ? err.message : String(err)
          })
        }
      },

      async refresh() {
        try {
          const [plugins, states] = await Promise.all([
            dockTransport.listGlobalPlugins(),
            dockTransport.getPluginRuntimeStates()
          ])
          const currentDock = get().dockSettings
          const resolvedActiveId = resolveActivePluginId(plugins, currentDock.activePluginId)
          set({
            plugins,
            runtimeStates: toStateMap(states),
            dockSettings: {
              ...currentDock,
              activePluginId: resolvedActiveId
            }
          })
        } catch (err) {
          set({ error: err instanceof Error ? err.message : String(err) })
        }
      },

      async selectPlugin(id) {
        const { plugins, runtimeStates, dockSettings } = get()
        const plugin = plugins.find((p) => p.id === id)
        if (!plugin) return
        if (!plugin.enabled) {
          set({ error: `插件「${plugin.name}」已禁用，请先在管理弹窗中启用。` })
          return
        }

        const currentState = runtimeStates[id]
        // Clicking the currently visible & active plugin collapses the dock panel without hibernating it
        if (
          !dockSettings.collapsed &&
          dockSettings.activePluginId === id &&
          currentState?.status === 'active'
        ) {
          await persistDockSettings({ ...dockSettings, collapsed: true })
          return
        }

        set({ error: null })
        if (!currentState || currentState.status !== 'active') {
          try {
            const nextState = await dockTransport.setPluginRuntimeStatus(id, 'active')
            set((s) => ({
              runtimeStates: { ...s.runtimeStates, [id]: nextState }
            }))
          } catch (err) {
            set({ error: err instanceof Error ? err.message : String(err) })
            return
          }
        }

        await persistDockSettings({
          ...get().dockSettings,
          collapsed: false,
          activePluginId: id
        })
      },

      async activatePlugin(id) {
        set({ error: null })
        try {
          const nextState = await dockTransport.setPluginRuntimeStatus(id, 'active')
          set((s) => ({
            runtimeStates: { ...s.runtimeStates, [id]: nextState }
          }))
          await persistDockSettings({
            ...get().dockSettings,
            collapsed: false,
            activePluginId: id
          })
          return nextState
        } catch (err) {
          set({ error: err instanceof Error ? err.message : String(err) })
          return null
        }
      },

      async hibernatePlugin(id) {
        set({ error: null })
        try {
          const nextState = await dockTransport.setPluginRuntimeStatus(id, 'hibernated')
          set((s) => ({
            runtimeStates: { ...s.runtimeStates, [id]: nextState }
          }))
        } catch (err) {
          set({ error: err instanceof Error ? err.message : String(err) })
        }
      },

      async hibernateAllPlugins(collapseDock = true) {
        set({ error: null })
        const activeIds = Object.values(get().runtimeStates)
          .filter((st) => st.status === 'active')
          .map((st) => st.pluginId)

        let count = 0
        for (const id of activeIds) {
          try {
            const nextState = await dockTransport.setPluginRuntimeStatus(id, 'hibernated')
            set((s) => ({
              runtimeStates: { ...s.runtimeStates, [id]: nextState }
            }))
            count += 1
          } catch (err) {
            set({ error: err instanceof Error ? err.message : String(err) })
          }
        }

        if (collapseDock && !get().dockSettings.collapsed) {
          await persistDockSettings({
            ...get().dockSettings,
            collapsed: true
          })
        }

        return count
      },

      async setCollapsed(collapsed) {
        await persistDockSettings({
          ...get().dockSettings,
          collapsed
        })
      },

      async setWidth(width, persist = false) {
        const clamped = clampPluginDockWidth(width)
        const nextDock = { ...get().dockSettings, width: clamped }
        if (persist) {
          await persistDockSettings(nextDock)
        } else {
          set({ dockSettings: nextDock })
        }
      },

      async setAutoHibernateMinutes(minutes) {
        const normalized =
          minutes === null
            ? null
            : Number.isFinite(minutes) && minutes >= 1
              ? Math.floor(minutes)
              : null
        await persistDockSettings({
          ...get().dockSettings,
          autoHibernateMinutes: normalized
        })
      },

      async createPlugin(input, activateAfterCreate = true) {
        set({ error: null })
        const created = await dockTransport.createGlobalPlugin(input)
        await get().refresh()
        if (activateAfterCreate && created.enabled) {
          await get().activatePlugin(created.id)
        }
        return created
      },

      async updatePlugin(id, patch) {
        set({ error: null })
        const updated = await dockTransport.updateGlobalPlugin(id, patch)
        await get().refresh()

        const currentDock = get().dockSettings
        if (!updated.enabled && currentDock.activePluginId === id) {
          await persistDockSettings({ ...currentDock, activePluginId: null })
        }
        return updated
      },

      async deletePlugin(id) {
        set({ error: null })
        await dockTransport.deleteGlobalPlugin(id)
        const currentDock = get().dockSettings
        await get().refresh()
        if (currentDock.activePluginId === id) {
          await persistDockSettings({ ...get().dockSettings, activePluginId: null })
        }
      },

      async reorderPlugins(orderedIds) {
        set({ error: null })
        // Optimistic sortOrder update in memory; runtimeStates & mounted <webview> instances stay untouched
        const current = get().plugins
        const orderIndex = new Map(orderedIds.map((id, idx) => [id, idx]))
        const optimistic = [...current]
          .map((p) => {
            const nextOrder = orderIndex.get(p.id)
            return nextOrder !== undefined ? { ...p, sortOrder: nextOrder } : p
          })
          .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name))
        set({ plugins: optimistic })

        try {
          await dockTransport.reorderGlobalPlugins(orderedIds)
          const [plugins, states] = await Promise.all([
            dockTransport.listGlobalPlugins(),
            dockTransport.getPluginRuntimeStates()
          ])
          set({
            plugins,
            runtimeStates: toStateMap(states)
          })
        } catch (err) {
          set({ error: err instanceof Error ? err.message : String(err) })
          await get().refresh()
        }
      },

      async pickHtmlFile() {
        return dockTransport.pickPluginHtmlFile()
      },

      openManageModal(editingPluginId = null) {
        set({ manageModalOpen: true, editingPluginId, error: null })
      },

      closeManageModal() {
        set({ manageModalOpen: false, editingPluginId: null, error: null })
      },

      clearError() {
        set({ error: null })
      },

      async runIdleHibernationCheck(nowTs = Date.now()) {
        const { runtimeStates, dockSettings } = get()
        const focusedPluginId = dockSettings.collapsed ? null : dockSettings.activePluginId
        const expired = findIdlePluginsToHibernate(
          runtimeStates,
          focusedPluginId,
          dockSettings.autoHibernateMinutes,
          nowTs
        )
        const hibernated: string[] = []
        for (const id of expired) {
          try {
            const nextState = await dockTransport.setPluginRuntimeStatus(id, 'hibernated')
            set((s) => ({
              runtimeStates: { ...s.runtimeStates, [id]: nextState }
            }))
            hibernated.push(id)
          } catch {
            // Ignore transient failures during background idle sweep
          }
        }
        return hibernated
      }
    }
  })
}
