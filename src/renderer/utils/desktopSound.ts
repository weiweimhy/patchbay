import type { DesktopNotificationKind } from '@shared/ipc'

export interface AudioParamLike {
  setValueAtTime(value: number, startTime: number): void
  exponentialRampToValueAtTime(value: number, endTime: number): void
}

export interface OscillatorNodeLike {
  type: 'sine' | 'square' | 'sawtooth' | 'triangle'
  frequency: AudioParamLike
  connect(destination: unknown): void
  start(when?: number): void
  stop(when?: number): void
}

export interface GainNodeLike {
  gain: AudioParamLike
  connect(destination: unknown): void
}

export interface AudioContextLike {
  readonly currentTime: number
  readonly state?: string
  readonly destination: unknown
  resume?(): Promise<void> | void
  createOscillator(): OscillatorNodeLike
  createGain(): GainNodeLike
  close?(): Promise<void> | void
}

interface ToneNote {
  freqHz: number
  startOffsetSec: number
  durationSec: number
  peakGain: number
}

const SOUND_PATTERNS: Record<DesktopNotificationKind, readonly ToneNote[]> = {
  approval: [
    { freqHz: 587.33, startOffsetSec: 0, durationSec: 0.11, peakGain: 0.055 },
    { freqHz: 880.0, startOffsetSec: 0.11, durationSec: 0.15, peakGain: 0.06 }
  ],
  completed: [
    { freqHz: 523.25, startOffsetSec: 0, durationSec: 0.1, peakGain: 0.05 },
    { freqHz: 659.25, startOffsetSec: 0.1, durationSec: 0.14, peakGain: 0.055 }
  ],
  error: [
    { freqHz: 440.0, startOffsetSec: 0, durationSec: 0.12, peakGain: 0.055 },
    { freqHz: 329.63, startOffsetSec: 0.13, durationSec: 0.16, peakGain: 0.05 }
  ],
  security: [
    { freqHz: 783.99, startOffsetSec: 0, durationSec: 0.09, peakGain: 0.065 },
    { freqHz: 659.25, startOffsetSec: 0.1, durationSec: 0.09, peakGain: 0.065 },
    { freqHz: 987.77, startOffsetSec: 0.2, durationSec: 0.14, peakGain: 0.07 }
  ]
}

let sharedAudioContext: AudioContextLike | null = null

function getBrowserAudioContext(): AudioContextLike | null {
  const g = globalThis as unknown as {
    window?: {
      AudioContext?: new () => AudioContextLike
      webkitAudioContext?: new () => AudioContextLike
    }
  }
  if (typeof g.window === 'undefined') return null
  if (sharedAudioContext && sharedAudioContext.state !== 'closed') {
    return sharedAudioContext
  }
  const ctor = g.window.AudioContext ?? g.window.webkitAudioContext
  if (typeof ctor !== 'function') return null
  try {
    sharedAudioContext = new ctor()
    return sharedAudioContext
  } catch {
    return null
  }
}

/**
 * Plays a gentle, zero-asset Web Audio API notification chime.
 * Gracefully degrades to a no-op returning `false` when Web Audio is unavailable.
 */
export function playDesktopNotificationSound(
  kind: DesktopNotificationKind,
  audioContextFactory?: () => AudioContextLike | null
): boolean {
  const ctx = audioContextFactory ? audioContextFactory() : getBrowserAudioContext()
  if (!ctx) return false

  try {
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      void Promise.resolve(ctx.resume()).catch(() => {})
    }

    const now = ctx.currentTime
    const notes = SOUND_PATTERNS[kind] ?? SOUND_PATTERNS.completed
    for (const note of notes) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      const start = now + note.startOffsetSec
      const end = start + note.durationSec
      osc.frequency.setValueAtTime(note.freqHz, start)
      gain.gain.setValueAtTime(0.0001, start)
      gain.gain.exponentialRampToValueAtTime(note.peakGain, start + 0.015)
      gain.gain.exponentialRampToValueAtTime(0.0001, end)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(start)
      osc.stop(end + 0.01)
    }
    return true
  } catch {
    return false
  }
}
