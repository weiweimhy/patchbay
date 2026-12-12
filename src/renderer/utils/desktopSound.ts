import type { DesktopNotificationKind } from '@shared/ipc'

export interface AudioParamLike {
  setValueAtTime(value: number, startTime: number): void
  linearRampToValueAtTime?(value: number, endTime: number): void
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

interface PartialSpec {
  /** Multiplier relative to the note's fundamental frequency. */
  ratio: number
  /** Peak gain relative to the note's peakGain. */
  gainRatio: number
  /** Decay duration relative to the note's durationSec. */
  decayRatio: number
  /** Oscillator waveform; defaults to 'sine'. */
  type?: OscillatorNodeLike['type']
}

interface ChimeNote {
  freqHz: number
  startOffsetSec: number
  durationSec: number
  peakGain: number
  attackSec: number
  partials: readonly PartialSpec[]
}

const SILENCE_FLOOR = 0.0001
const SCHEDULE_LEAD_SEC = 0.008

/**
 * Bright, airy crystal-bell partials: warm sine fundamental + crisp octave
 * brightness + brief upper shimmer transient that fades quickly without harshness.
 */
const CRYSTAL_CHIME_PARTIALS: readonly PartialSpec[] = [
  { ratio: 1.0, gainRatio: 1.0, decayRatio: 1.0, type: 'sine' },
  { ratio: 2.0, gainRatio: 0.34, decayRatio: 0.52, type: 'sine' },
  { ratio: 3.0, gainRatio: 0.13, decayRatio: 0.24, type: 'sine' },
  { ratio: 4.0, gainRatio: 0.04, decayRatio: 0.12, type: 'sine' }
]

const BELL_DUO_PARTIALS: readonly PartialSpec[] = [
  { ratio: 1.0, gainRatio: 1.0, decayRatio: 1.0, type: 'sine' },
  { ratio: 2.0, gainRatio: 0.3, decayRatio: 0.48, type: 'sine' },
  { ratio: 3.0, gainRatio: 0.1, decayRatio: 0.2, type: 'sine' }
]

const WARM_ALERT_PARTIALS: readonly PartialSpec[] = [
  { ratio: 1.0, gainRatio: 0.85, decayRatio: 1.0, type: 'triangle' },
  { ratio: 2.0, gainRatio: 0.18, decayRatio: 0.45, type: 'sine' }
]

const SECURITY_CHIME_PARTIALS: readonly PartialSpec[] = [
  { ratio: 1.0, gainRatio: 1.0, decayRatio: 1.0, type: 'sine' },
  { ratio: 2.0, gainRatio: 0.32, decayRatio: 0.45, type: 'sine' },
  { ratio: 2.76, gainRatio: 0.12, decayRatio: 0.22, type: 'sine' }
]

const SOUND_PATTERNS: Record<DesktopNotificationKind, readonly ChimeNote[]> = {
  // Crisp upward G-major crystal chime (G5 -> B5 -> D6) with natural chord bloom
  completed: [
    {
      freqHz: 783.99,
      startOffsetSec: 0,
      durationSec: 0.38,
      peakGain: 0.09,
      attackSec: 0.005,
      partials: CRYSTAL_CHIME_PARTIALS
    },
    {
      freqHz: 987.77,
      startOffsetSec: 0.072,
      durationSec: 0.42,
      peakGain: 0.1,
      attackSec: 0.005,
      partials: CRYSTAL_CHIME_PARTIALS
    },
    {
      freqHz: 1174.66,
      startOffsetSec: 0.148,
      durationSec: 0.56,
      peakGain: 0.115,
      attackSec: 0.005,
      partials: CRYSTAL_CHIME_PARTIALS
    }
  ],
  // Polite rising bell fourth (A5 -> D6) for approval prompts
  approval: [
    {
      freqHz: 880.0,
      startOffsetSec: 0,
      durationSec: 0.3,
      peakGain: 0.095,
      attackSec: 0.006,
      partials: BELL_DUO_PARTIALS
    },
    {
      freqHz: 1174.66,
      startOffsetSec: 0.105,
      durationSec: 0.44,
      peakGain: 0.105,
      attackSec: 0.006,
      partials: BELL_DUO_PARTIALS
    }
  ],
  // Clear, gentle descending major third (E5 -> C5) for errors
  error: [
    {
      freqHz: 659.25,
      startOffsetSec: 0,
      durationSec: 0.22,
      peakGain: 0.09,
      attackSec: 0.008,
      partials: WARM_ALERT_PARTIALS
    },
    {
      freqHz: 523.25,
      startOffsetSec: 0.135,
      durationSec: 0.34,
      peakGain: 0.085,
      attackSec: 0.008,
      partials: WARM_ALERT_PARTIALS
    }
  ],
  // Distinct metallic three-tone alert (A5 -> F#5 -> C6) for security blocks
  security: [
    {
      freqHz: 880.0,
      startOffsetSec: 0,
      durationSec: 0.18,
      peakGain: 0.095,
      attackSec: 0.005,
      partials: SECURITY_CHIME_PARTIALS
    },
    {
      freqHz: 739.99,
      startOffsetSec: 0.095,
      durationSec: 0.18,
      peakGain: 0.095,
      attackSec: 0.005,
      partials: SECURITY_CHIME_PARTIALS
    },
    {
      freqHz: 1046.5,
      startOffsetSec: 0.195,
      durationSec: 0.34,
      peakGain: 0.105,
      attackSec: 0.005,
      partials: SECURITY_CHIME_PARTIALS
    }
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
 * Plays a crisp, zero-asset Web Audio API additive chime.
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

    const baseTime = ctx.currentTime + SCHEDULE_LEAD_SEC
    const notes = SOUND_PATTERNS[kind] ?? SOUND_PATTERNS.completed
    for (const note of notes) {
      const start = baseTime + note.startOffsetSec
      const attackEnd = start + note.attackSec

      for (const partial of note.partials) {
        const partialPeak = note.peakGain * partial.gainRatio
        if (partialPeak <= SILENCE_FLOOR) continue

        const partialDuration = Math.max(note.attackSec + 0.03, note.durationSec * partial.decayRatio)
        const end = start + partialDuration

        const osc = ctx.createOscillator()
        const gain = ctx.createGain()
        osc.type = partial.type ?? 'sine'
        osc.frequency.setValueAtTime(note.freqHz * partial.ratio, start)

        gain.gain.setValueAtTime(SILENCE_FLOOR, start)
        if (typeof gain.gain.linearRampToValueAtTime === 'function') {
          gain.gain.linearRampToValueAtTime(partialPeak, attackEnd)
        } else {
          gain.gain.exponentialRampToValueAtTime(partialPeak, attackEnd)
        }
        gain.gain.exponentialRampToValueAtTime(SILENCE_FLOOR, end)

        osc.connect(gain)
        gain.connect(ctx.destination)
        osc.start(start)
        osc.stop(end + 0.02)
      }
    }
    return true
  } catch {
    return false
  }
}
