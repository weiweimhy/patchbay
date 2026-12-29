import { create } from 'zustand'
import type {
  PairExchangeResponse,
  TransportMode,
  WsConnectionState,
  WsSnapshotSyncEvent
} from '@shared/gateway'
import type { IPatchbayTransport } from '@shared/transport'
import {
  completeRemoteHostBaseUrl,
  detectDefaultDesktopDeviceName,
  exchangePairingCode,
  formatSnapshotSyncReason,
  loadRemoteHostProfiles,
  markRemoteHostConnected,
  normalizeGatewayBaseUrl,
  removeRemoteHostProfile,
  renameRemoteHostProfile,
  sanitizeHostAlias,
  saveRemoteHostProfiles,
  upsertRemoteHostProfile,
  type ExchangePairingInput,
  type RemoteStorageLike,
  type RemoteSyncFeedback,
  type SavedRemoteHostProfile
} from './remoteHostHelpers'

export interface ManagedRemoteWsClient extends IPatchbayTransport {
  connect(): Promise<WsConnectionState>
  disconnect(): void
  dispose(): void
  getConnectionState(): WsConnectionState
  subscribeConnectionState(listener: (state: WsConnectionState) => void): () => void
  subscribeSnapshotSync(listener: (payload: WsSnapshotSyncEvent) => void): () => void
}

export interface RemoteHostStoreDeps {
  localTransport: IPatchbayTransport
  hasLocalIpc: () => boolean
  setActiveTransport: (next: IPatchbayTransport, mode: TransportMode) => void
  createWsTransport: (opts: {
    baseUrl: string
    token: string
    clientKind: 'remote-desktop'
    autoConnect: boolean
  }) => ManagedRemoteWsClient
  exchangePairing?: (input: ExchangePairingInput) => Promise<PairExchangeResponse>
  onHostNamespaceChange?: (namespace: string) => void
  resetWorkspaceStores: () => void
  bootstrapWorkspace: () => Promise<void>
  refreshWorkspace: () => Promise<void>
  /** Optional guard invoked before switching host/transport and resetting workspace stores (e.g. Quick Edit dirty drafts). */
  beforeSwitchHostGuard?: (contextLabel?: string) => Promise<boolean>
  storage?: RemoteStorageLike | null
  initialConnectTimeoutMs?: number
  syncBannerAutoHideMs?: number
}

export interface PairAndConnectInput {
  alias?: string
  baseUrl: string
  code: string
  deviceName?: string
  /** Invoked immediately after pairing exchange succeeds & profile is saved (before WS handshake). */
  onPaired?: (profile: SavedRemoteHostProfile) => void
}

export interface RemoteHostStoreState {
  mode: TransportMode
  connectViewOpen: boolean
  profiles: SavedRemoteHostProfile[]
  activeProfileId: string | null
  connectionState: WsConnectionState | null
  syncFeedback: RemoteSyncFeedback | null
  lastNotice: string | null
  busy: boolean
  connectingProfileId: string | null
  error: string | null

  openConnectView(): void
  closeConnectView(): void
  setBrowserConnectionState(state: WsConnectionState | null): void
  pairAndConnect(input: PairAndConnectInput): Promise<SavedRemoteHostProfile | null>
  connectToProfile(profileId: string): Promise<boolean>
  retryReconnectNow(): Promise<void>
  switchToLocal(notice?: string): Promise<void>
  removeProfile(profileId: string): Promise<void>
  renameProfile(profileId: string, alias: string): void
  clearSyncFeedback(): void
  clearNotice(): void
  clearError(): void
}

function isAuthInvalidError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as { code?: string }).code
  if (code === 'REVOKED' || code === 'INVALID_TOKEN' || code === 'AUTH_FAILED') return true
  const msg = err instanceof Error ? err.message : String(err)
  return /REVOKED|INVALID_TOKEN|吊销|鉴权失败/i.test(msg)
}

export function createRemoteHostStore(deps: RemoteHostStoreDeps) {
  const initialConnectTimeoutMs = Math.max(200, deps.initialConnectTimeoutMs ?? 12_000)
  const syncBannerAutoHideMs = Math.max(0, deps.syncBannerAutoHideMs ?? 6_000)
  const doExchange = deps.exchangePairing ?? exchangePairingCode

  let activeWs: ManagedRemoteWsClient | null = null
  let unsubWsConn: (() => void) | null = null
  let unsubWsSnap: (() => void) | null = null
  let syncHideTimer: ReturnType<typeof setTimeout> | null = null
  let switchGen = 0

  const clearSyncTimer = () => {
    if (syncHideTimer) {
      clearTimeout(syncHideTimer)
      syncHideTimer = null
    }
  }

  const detachActiveWs = () => {
    clearSyncTimer()
    unsubWsConn?.()
    unsubWsConn = null
    unsubWsSnap?.()
    unsubWsSnap = null
    if (activeWs) {
      activeWs.dispose()
      activeWs = null
    }
  }

  const initialMode: TransportMode = deps.hasLocalIpc() ? 'local-ipc' : 'remote-ws'

  return create<RemoteHostStoreState>((set, get) => {
    const scheduleSyncFeedbackClear = () => {
      clearSyncTimer()
      if (syncBannerAutoHideMs <= 0) return
      syncHideTimer = setTimeout(() => {
        syncHideTimer = null
        set({ syncFeedback: null })
      }, syncBannerAutoHideMs)
    }

    const persistProfiles = (next: SavedRemoteHostProfile[]) => {
      saveRemoteHostProfiles(next, deps.storage)
      set({ profiles: next })
    }

    const waitForInitialConnect = (ws: ManagedRemoteWsClient): Promise<WsConnectionState> => {
      return new Promise<WsConnectionState>((resolve, reject) => {
        let settled = false
        let timer: ReturnType<typeof setTimeout> | null = null
        let unsub: (() => void) | null = null

        const finish = (fn: () => void) => {
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          unsub?.()
          fn()
        }

        timer = setTimeout(() => {
          const st = ws.getConnectionState()
          const detail = st.lastError ? `（${st.lastError}）` : ''
          finish(() =>
            reject(new Error(`连接主机超时，请确认主机网关与隧道处于运行状态${detail}`))
          )
        }, initialConnectTimeoutMs)

        unsub = ws.subscribeConnectionState((st) => {
          if (st.status === 'connected') {
            finish(() => resolve(st))
          } else if (st.status === 'revoked') {
            const err = Object.assign(
              new Error(st.revokedReason || '该副机凭据已被主机吊销，请重新配对'),
              { code: 'REVOKED' }
            )
            finish(() => reject(err))
          } else if (st.status === 'error') {
            const err = Object.assign(
              new Error(st.lastError || '设备鉴权失败，请重新配对主机'),
              { code: 'AUTH_FAILED' }
            )
            finish(() => reject(err))
          }
        })

        void ws.connect().then(
          (st) => finish(() => resolve(st)),
          (err) => finish(() => reject(err))
        )
      })
    }

    return {
      mode: initialMode,
      connectViewOpen: false,
      profiles: loadRemoteHostProfiles(deps.storage),
      activeProfileId: null,
      connectionState: null,
      syncFeedback: null,
      lastNotice: null,
      busy: false,
      connectingProfileId: null,
      error: null,

      openConnectView() {
        set({ connectViewOpen: true, error: null })
      },

      closeConnectView() {
        set({ connectViewOpen: false, error: null })
      },

      setBrowserConnectionState(state) {
        set({
          mode: 'remote-ws',
          connectionState: state
        })
      },

      async pairAndConnect(input) {
        set({ busy: true, error: null, lastNotice: null })
        try {
          const completedUrl = completeRemoteHostBaseUrl(input.baseUrl)
          const normalizedUrl = normalizeGatewayBaseUrl(completedUrl)
          const deviceName = (input.deviceName?.trim() || detectDefaultDesktopDeviceName()).slice(
            0,
            160
          )
          const res = await doExchange({
            baseUrl: normalizedUrl,
            code: input.code,
            deviceName,
            deviceKind: 'remote-desktop'
          })

          const profile: SavedRemoteHostProfile = {
            id: res.deviceId,
            alias: sanitizeHostAlias(input.alias, normalizedUrl),
            baseUrl: normalizedUrl,
            deviceId: res.deviceId,
            deviceName,
            token: res.token,
            pairedAt: Date.now(),
            lastConnectedAt: null
          }
          const nextProfiles = upsertRemoteHostProfile(get().profiles, profile)
          persistProfiles(nextProfiles)
          input.onPaired?.(profile)

          set({ busy: false })
          const connected = await get().connectToProfile(profile.id)
          if (!connected && get().profiles.some((p) => p.id === profile.id)) {
            set({
              lastNotice: `已完成换票并保存远程主机「${profile.alias}」，一次性配对码已核销作废。请直接从上方列表点击「连接主机」重连，无需重新输入配对码。`
            })
          }
          return connected ? profile : null
        } catch (err) {
          set({
            busy: false,
            error: err instanceof Error ? err.message : String(err)
          })
          return null
        }
      },

      async connectToProfile(profileId) {
        const profile = get().profiles.find((p) => p.id === profileId)
        if (!profile) {
          set({ error: '未找到对应的远程主机档案' })
          return false
        }

        if (deps.beforeSwitchHostGuard) {
          const allowed = await deps.beforeSwitchHostGuard(`切换到远程主机「${profile.alias}」`)
          if (!allowed) {
            return false
          }
        }

        const gen = ++switchGen
        set({
          busy: true,
          connectingProfileId: profileId,
          error: null,
          lastNotice: null
        })

        const ws = deps.createWsTransport({
          baseUrl: profile.baseUrl,
          token: profile.token,
          clientKind: 'remote-desktop',
          autoConnect: true
        })

        let switchedToRemote = false
        try {
          const initialState = await waitForInitialConnect(ws)

          // Discard stale handshake if user switched to local or another host while connecting
          if (gen !== switchGen) {
            ws.dispose()
            return false
          }

          // Swap out any previous remote WS connection cleanly
          detachActiveWs()
          activeWs = ws

          let wasOffline = false
          let sawSnapshotOnRecovery = false

          unsubWsSnap = ws.subscribeSnapshotSync((payload) => {
            if (activeWs !== ws || gen !== switchGen) return
            sawSnapshotOnRecovery = true
            set({
              syncFeedback: {
                kind: 'snapshot-aligned',
                message: formatSnapshotSyncReason(payload.reason),
                timestamp: Date.now(),
                reason: payload.reason
              }
            })
            scheduleSyncFeedbackClear()
          })

          unsubWsConn = ws.subscribeConnectionState((nextState) => {
            if (activeWs !== ws || gen !== switchGen) return
            const prevStatus = get().connectionState?.status

            if (
              nextState.status === 'reconnecting' ||
              nextState.status === 'disconnected' ||
              nextState.status === 'error'
            ) {
              wasOffline = true
              sawSnapshotOnRecovery = false
              clearSyncTimer()
              set({ connectionState: nextState, syncFeedback: null })
              return
            }

            if (nextState.status === 'revoked') {
              const reason =
                nextState.revokedReason || '当前副机设备已被主机吊销，已清除本机失效凭据。'
              const remaining = removeRemoteHostProfile(get().profiles, profile.id)
              persistProfiles(remaining)
              set({
                connectionState: nextState,
                syncFeedback: null,
                lastNotice: reason
              })
              return
            }

            if (nextState.status === 'connected') {
              set({ connectionState: nextState })
              if (wasOffline && prevStatus !== 'connected') {
                wasOffline = false
                if (!sawSnapshotOnRecovery) {
                  set({
                    syncFeedback: {
                      kind: 'caught-up',
                      message: '已按 EventEnvelope.seq 自动完成断线增量追帧并同步工作区。',
                      timestamp: Date.now()
                    }
                  })
                  scheduleSyncFeedbackClear()
                }
                void deps.refreshWorkspace().catch(() => {
                  // Ignore transient refresh failure; user can refresh manually
                })
              }
              return
            }

            set({ connectionState: nextState })
          })

          const updatedProfiles = markRemoteHostConnected(get().profiles, profile.id)
          persistProfiles(updatedProfiles)

          deps.setActiveTransport(ws, 'remote-ws')
          deps.onHostNamespaceChange?.(`remote:${profile.id}`)
          deps.resetWorkspaceStores()
          switchedToRemote = true

          set({
            mode: 'remote-ws',
            activeProfileId: profile.id,
            connectionState: initialState,
            syncFeedback: null,
            connectViewOpen: false,
            busy: false,
            connectingProfileId: null,
            error: null
          })

          await deps.bootstrapWorkspace()
          if (gen !== switchGen) {
            return false
          }
          return true
        } catch (err) {
          if (gen !== switchGen) {
            if (activeWs !== ws) {
              ws.dispose()
            }
            return false
          }
          if (activeWs === ws) {
            detachActiveWs()
          } else {
            ws.dispose()
          }

          const message = err instanceof Error ? err.message : String(err)
          const authInvalid = isAuthInvalidError(err)
          if (authInvalid) {
            const remaining = removeRemoteHostProfile(get().profiles, profile.id)
            persistProfiles(remaining)
          }
          const finalError = authInvalid
            ? `${message}（已自动移除本机失效凭据，请重新输入一次性配对码）`
            : message

          if (switchedToRemote && deps.hasLocalIpc()) {
            // Roll back transport and stores cleanly to local IPC so workspace is never stuck on a disposed WS
            deps.setActiveTransport(deps.localTransport, 'local-ipc')
            deps.onHostNamespaceChange?.('')
            deps.resetWorkspaceStores()
            set({
              mode: 'local-ipc',
              activeProfileId: null,
              connectionState: null,
              syncFeedback: null,
              busy: false,
              connectingProfileId: null,
              error: finalError
            })
            try {
              await deps.bootstrapWorkspace()
            } catch {
              // Keep the original remote bootstrap failure message visible
            }
          } else if (switchedToRemote) {
            set({
              activeProfileId: null,
              connectionState: null,
              syncFeedback: null,
              busy: false,
              connectingProfileId: null,
              error: finalError
            })
          } else {
            set({
              busy: false,
              connectingProfileId: null,
              error: finalError
            })
          }
          return false
        }
      },

      async retryReconnectNow() {
        const ws = activeWs
        if (!ws) return
        set({ error: null })
        try {
          await ws.connect()
        } catch (err) {
          set({ error: err instanceof Error ? err.message : String(err) })
        }
      },

      async switchToLocal(notice) {
        if (!deps.hasLocalIpc()) return
        if (deps.beforeSwitchHostGuard) {
          const allowed = await deps.beforeSwitchHostGuard('切回本机桌面工作台')
          if (!allowed) return
        }
        const gen = ++switchGen
        detachActiveWs()
        deps.setActiveTransport(deps.localTransport, 'local-ipc')
        deps.onHostNamespaceChange?.('')
        deps.resetWorkspaceStores()
        set({
          mode: 'local-ipc',
          activeProfileId: null,
          connectionState: null,
          syncFeedback: null,
          connectViewOpen: false,
          busy: false,
          connectingProfileId: null,
          error: null,
          lastNotice: notice ?? null
        })
        try {
          await deps.bootstrapWorkspace()
        } catch (err) {
          if (gen === switchGen) {
            set({ error: err instanceof Error ? err.message : String(err) })
          }
        }
      },

      async removeProfile(profileId) {
        const isCurrent = get().activeProfileId === profileId && get().mode === 'remote-ws'
        const remaining = removeRemoteHostProfile(get().profiles, profileId)
        persistProfiles(remaining)
        if (isCurrent) {
          await get().switchToLocal('已移除当前远程主机凭据并切回本地工作台。')
        }
      },

      renameProfile(profileId, alias) {
        const next = renameRemoteHostProfile(get().profiles, profileId, alias)
        persistProfiles(next)
      },

      clearSyncFeedback() {
        clearSyncTimer()
        set({ syncFeedback: null })
      },

      clearNotice() {
        set({ lastNotice: null })
      },

      clearError() {
        set({ error: null })
      }
    }
  })
}
