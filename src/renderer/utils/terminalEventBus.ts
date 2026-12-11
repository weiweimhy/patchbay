import type { TerminalEvent } from '@shared/events'
import {
  TERMINAL_BUFFER_MAX_BYTES,
  TERMINAL_MAX_EXITED_BUFFERS,
  TerminalBufferRegistry
} from './outputTrim'

// Persistent bounded global terminal output buffer & subscribers so output survives tab/project switches without unbounded growth
export const terminalBuffers = new TerminalBufferRegistry({
  maxBytesPerTerminal: TERMINAL_BUFFER_MAX_BYTES,
  maxExitedTerminals: TERMINAL_MAX_EXITED_BUFFERS
})

export const liveTerminalListeners = new Map<string, Set<(evt: TerminalEvent) => void>>()

export function clearGlobalTerminalBuffers(): void {
  terminalBuffers.clear()
  liveTerminalListeners.clear()
}

export function clearTerminalReplayBuffer(terminalId: string): void {
  terminalBuffers.clearContent(terminalId)
}

export function getTerminalReplayBuffer(terminalId: string): string {
  return terminalBuffers.getReplay(terminalId)
}

export function dispatchGlobalTerminalEvent(
  evt: TerminalEvent,
  onTerminalExit?: (projectId: string, terminalId: string, exitCode: number | null) => void
): void {
  if (evt.type === 'data' && evt.data) {
    terminalBuffers.append(evt.terminalId, evt.data)
  } else if (evt.type === 'exit') {
    terminalBuffers.markExited(evt.terminalId, evt.exitCode)
    onTerminalExit?.(evt.projectId, evt.terminalId, evt.exitCode ?? null)
  }
  const subs = liveTerminalListeners.get(evt.terminalId)
  if (subs) {
    for (const fn of [...subs]) {
      try {
        fn(evt)
      } catch {
        // Isolate subscriber exceptions so other terminal hosts continue receiving data/exit
      }
    }
  }
  // If no UI listener is attached when a terminal exits naturally, remove empty listener bucket
  if (evt.type === 'exit' && (!subs || subs.size === 0)) {
    liveTerminalListeners.delete(evt.terminalId)
  }
}
