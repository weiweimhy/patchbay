import type { EventEnvelope, TerminalEvent } from '@shared/events'
import type { TransportMode } from '@shared/gateway'
import type { DesktopHostEvent } from '@shared/ipc'
import type { IPatchbayTransport } from '@shared/transport'

export interface TransportChangeInfo {
  transport: IPatchbayTransport
  mode: TransportMode
}

type SessionListener = (envelope: EventEnvelope) => void
type TerminalListener = (event: TerminalEvent) => void
type DesktopListener = (event: DesktopHostEvent) => void
type TransportChangeListener = (info: TransportChangeInfo) => void

let currentTransport: IPatchbayTransport | null = null
let currentMode: TransportMode = 'local-ipc'

const sessionListeners = new Set<SessionListener>()
const terminalListeners = new Set<TerminalListener>()
const desktopListeners = new Set<DesktopListener>()
const changeListeners = new Set<TransportChangeListener>()

let unsubActiveSession: (() => void) | null = null
let unsubActiveTerminal: (() => void) | null = null
let unsubActiveDesktop: (() => void) | null = null

function notifyListeners<T>(
  listeners: ReadonlySet<(payload: T) => void>,
  payload: T
): void {
  for (const listener of [...listeners]) {
    try {
      listener(payload)
    } catch (err) {
      console.error('[Patchbay][transportRegistry] listener error:', err)
    }
  }
}

function bindEventMultiplexers(target: IPatchbayTransport): void {
  unsubActiveSession?.()
  unsubActiveSession = null
  unsubActiveTerminal?.()
  unsubActiveTerminal = null
  unsubActiveDesktop?.()
  unsubActiveDesktop = null

  if (sessionListeners.size > 0) {
    unsubActiveSession = target.subscribeSessionEvents((envelope) => {
      notifyListeners(sessionListeners, envelope)
    })
  }
  if (terminalListeners.size > 0) {
    unsubActiveTerminal = target.subscribeTerminalEvents((event) => {
      notifyListeners(terminalListeners, event)
    })
  }
  if (desktopListeners.size > 0 && target.subscribeDesktopEvents) {
    unsubActiveDesktop = target.subscribeDesktopEvents((event) => {
      notifyListeners(desktopListeners, event)
    })
  }
}

export function getActiveTransport(): IPatchbayTransport {
  if (!currentTransport) {
    throw new Error('Active IPatchbayTransport has not been initialized')
  }
  return currentTransport
}

export function getTransportMode(): TransportMode {
  return currentMode
}

export function setActiveTransport(next: IPatchbayTransport, mode: TransportMode): void {
  currentTransport = next
  currentMode = mode
  bindEventMultiplexers(next)
  const info: TransportChangeInfo = { transport: next, mode }
  notifyListeners(changeListeners, info)
}

export function subscribeTransportChange(listener: TransportChangeListener): () => void {
  changeListeners.add(listener)
  return () => {
    changeListeners.delete(listener)
  }
}

function subscribeSessionEventsProxied(listener: SessionListener): () => void {
  const wasEmpty = sessionListeners.size === 0
  sessionListeners.add(listener)
  if (wasEmpty && currentTransport && !unsubActiveSession) {
    unsubActiveSession = currentTransport.subscribeSessionEvents((envelope) => {
      notifyListeners(sessionListeners, envelope)
    })
  }
  return () => {
    sessionListeners.delete(listener)
    if (sessionListeners.size === 0) {
      unsubActiveSession?.()
      unsubActiveSession = null
    }
  }
}

function subscribeTerminalEventsProxied(listener: TerminalListener): () => void {
  const wasEmpty = terminalListeners.size === 0
  terminalListeners.add(listener)
  if (wasEmpty && currentTransport && !unsubActiveTerminal) {
    unsubActiveTerminal = currentTransport.subscribeTerminalEvents((event) => {
      notifyListeners(terminalListeners, event)
    })
  }
  return () => {
    terminalListeners.delete(listener)
    if (terminalListeners.size === 0) {
      unsubActiveTerminal?.()
      unsubActiveTerminal = null
    }
  }
}

function subscribeDesktopEventsProxied(listener: DesktopListener): () => void {
  const wasEmpty = desktopListeners.size === 0
  desktopListeners.add(listener)
  if (wasEmpty && currentTransport?.subscribeDesktopEvents && !unsubActiveDesktop) {
    unsubActiveDesktop = currentTransport.subscribeDesktopEvents((event) => {
      notifyListeners(desktopListeners, event)
    })
  }
  return () => {
    desktopListeners.delete(listener)
    if (desktopListeners.size === 0) {
      unsubActiveDesktop?.()
      unsubActiveDesktop = null
    }
  }
}

/**
 * Thin dynamic proxy implementing IPatchbayTransport so all 15+ existing renderer modules
 * keep importing `transport` unchanged while supporting hot-swapping between ElectronIpcTransport
 * and WebSocketTransport (preserving live event subscriptions across swaps).
 */
export function createTransportProxy(): IPatchbayTransport {
  const target = {} as IPatchbayTransport
  return new Proxy(target, {
    get(_obj, prop) {
      if (prop === 'subscribeSessionEvents') {
        return subscribeSessionEventsProxied
      }
      if (prop === 'subscribeTerminalEvents') {
        return subscribeTerminalEventsProxied
      }
      if (prop === 'subscribeDesktopEvents') {
        return subscribeDesktopEventsProxied
      }
      const active = getActiveTransport()
      const value = active[prop as keyof IPatchbayTransport]
      if (typeof value === 'function') {
        return (...args: unknown[]) =>
          (value as (...a: unknown[]) => unknown).apply(active, args)
      }
      return value
    }
  })
}
