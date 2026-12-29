import type { EventEnvelope, EventReplayResult, UnifiedEvent } from '@shared/events'

export const DEFAULT_MAX_EVENT_SESSIONS = 64
export const DEFAULT_MAX_EVENT_RING_BYTES = 16 * 1024 * 1024 // 16 MiB

export interface EventRingBufferOptions {
  /** Maximum number of sessions whose event windows are retained concurrently (LRU; Infinity disables). */
  maxSessions?: number
  /** Approximate total memory budget in bytes across all retained session windows (Infinity disables). */
  maxTotalBytes?: number
}

export interface EventRingBufferStats {
  bufferedSessions: number
  trackedSeqSessions: number
  totalEvents: number
  totalEstimatedBytes: number
}

interface StoredEnvelope {
  envelope: EventEnvelope
  bytes: number
}

interface SessionEventBucket {
  entries: StoredEnvelope[]
  bytes: number
}

const ENVELOPE_BASE_BYTES = 160

function estimateEventBytes(event: UnifiedEvent): number {
  if (!event || typeof event !== 'object') return ENVELOPE_BASE_BYTES
  switch (event.type) {
    case 'text.delta':
    case 'thinking.delta':
      return ENVELOPE_BASE_BYTES + (typeof event.text === 'string' ? event.text.length : 0) * 2
    case 'tool.call':
      return (
        ENVELOPE_BASE_BYTES +
        ((typeof event.name === 'string' ? event.name.length : 0) +
          (typeof event.argsPreview === 'string' ? event.argsPreview.length : 0) +
          (typeof event.outputPreview === 'string' ? event.outputPreview.length : 0)) *
          2
      )
    case 'approval.request': {
      let chars =
        (typeof event.summary === 'string' ? event.summary.length : 0) +
        (typeof event.escalationReason === 'string' ? event.escalationReason.length : 0)
      if (Array.isArray(event.diffPreviews)) {
        for (const preview of event.diffPreviews) {
          chars +=
            (typeof preview?.path === 'string' ? preview.path.length : 0) +
            (typeof preview?.diff === 'string' ? preview.diff.length : 0)
        }
      }
      return ENVELOPE_BASE_BYTES + chars * 2
    }
    case 'checkpoint.created':
      return (
        ENVELOPE_BASE_BYTES +
        (typeof event.summaryMarkdown === 'string' ? event.summaryMarkdown.length : 0) * 2
      )
    case 'warning':
    case 'error':
      return ENVELOPE_BASE_BYTES + (typeof event.message === 'string' ? event.message.length : 0) * 2
    case 'turn.started':
    case 'turn.completed':
    case 'usage.updated':
    case 'turn.stalled':
    case 'approval.resolved':
      return ENVELOPE_BASE_BYTES + 128
    default: {
      try {
        return ENVELOPE_BASE_BYTES + JSON.stringify(event).length * 2
      } catch {
        return ENVELOPE_BASE_BYTES + 256
      }
    }
  }
}

export class EventRingBuffer {
  private readonly maxPerSession: number
  private readonly maxSessions: number
  private readonly maxTotalBytes: number
  private readonly seqBySession = new Map<string, number>()
  private readonly bufferBySession = new Map<string, SessionEventBucket>()
  /** Tracks the seq at which `clearAll()` (hot backup restore) emptied buffers so stale clients still force snapshot sync. */
  private readonly clearAllWatermarkBySession = new Map<string, number>()
  private totalEvents = 0
  private totalEstimatedBytes = 0

  constructor(maxPerSession = 500, options: EventRingBufferOptions = {}) {
    this.maxPerSession = Math.max(10, maxPerSession)

    const maxSessionsOpt = options.maxSessions
    this.maxSessions =
      maxSessionsOpt === undefined
        ? DEFAULT_MAX_EVENT_SESSIONS
        : Number.isFinite(maxSessionsOpt) && maxSessionsOpt > 0
          ? Math.max(1, Math.floor(maxSessionsOpt))
          : Infinity

    const maxBytesOpt = options.maxTotalBytes
    this.maxTotalBytes =
      maxBytesOpt === undefined
        ? DEFAULT_MAX_EVENT_RING_BYTES
        : Number.isFinite(maxBytesOpt) && maxBytesOpt > 0
          ? Math.max(1024, Math.floor(maxBytesOpt))
          : Infinity
  }

  push(sessionId: string, event: UnifiedEvent): EventEnvelope {
    const nextSeq = (this.seqBySession.get(sessionId) ?? 0) + 1
    this.seqBySession.set(sessionId, nextSeq)
    const envelope: EventEnvelope = {
      sessionId,
      seq: nextSeq,
      timestamp: Date.now(),
      event
    }
    const bytes = estimateEventBytes(event)

    let bucket = this.bufferBySession.get(sessionId)
    if (bucket) {
      // Refresh MRU position
      this.bufferBySession.delete(sessionId)
      this.bufferBySession.set(sessionId, bucket)
    } else {
      bucket = { entries: [], bytes: 0 }
      this.bufferBySession.set(sessionId, bucket)
    }

    bucket.entries.push({ envelope, bytes })
    bucket.bytes += bytes
    this.totalEvents += 1
    this.totalEstimatedBytes += bytes

    if (bucket.entries.length > this.maxPerSession) {
      const overflow = bucket.entries.length - this.maxPerSession
      const removed = bucket.entries.splice(0, overflow)
      let removedBytes = 0
      for (const item of removed) removedBytes += item.bytes
      bucket.bytes = Math.max(0, bucket.bytes - removedBytes)
      this.totalEvents = Math.max(0, this.totalEvents - removed.length)
      this.totalEstimatedBytes = Math.max(0, this.totalEstimatedBytes - removedBytes)
    }

    this.enforceGlobalBounds(sessionId, bucket)
    return envelope
  }

  replayAfter(sessionId: string, afterSeq: number): EventEnvelope[] {
    const bucket = this.bufferBySession.get(sessionId)
    if (!bucket) return []
    const out: EventEnvelope[] = []
    for (const item of bucket.entries) {
      if (item.envelope.seq > afterSeq) {
        out.push(item.envelope)
      }
    }
    return out
  }

  getLastSeq(sessionId: string): number {
    return this.seqBySession.get(sessionId) ?? 0
  }

  replayWithMeta(sessionId: string, afterSeq: number): EventReplayResult {
    const oldestSeq = this.bufferBySession.get(sessionId)?.entries[0]?.envelope.seq ?? null
    const latestSeq = this.getLastSeq(sessionId)
    const restoreWatermark = this.clearAllWatermarkBySession.get(sessionId) ?? 0
    const crossedRestoreBoundary = restoreWatermark > 0 && afterSeq <= restoreWatermark
    return {
      events: this.replayAfter(sessionId, afterSeq),
      oldestSeq,
      latestSeq,
      truncated:
        crossedRestoreBoundary ||
        (oldestSeq === null ? latestSeq > 0 && afterSeq < latestSeq : afterSeq < oldestSeq - 1)
    }
  }

  getStats(): EventRingBufferStats {
    return {
      bufferedSessions: this.bufferBySession.size,
      trackedSeqSessions: this.seqBySession.size,
      totalEvents: this.totalEvents,
      totalEstimatedBytes: this.totalEstimatedBytes
    }
  }

  clearSession(sessionId: string): void {
    this.clearSessionBuffer(sessionId)
    this.seqBySession.delete(sessionId)
    this.clearAllWatermarkBySession.delete(sessionId)
  }

  /**
   * Releases a session's buffered events while preserving seqBySession monotonicity
   * (safe for archived sessions that may later be unarchived under the same hostEpochId).
   */
  clearSessionBuffer(sessionId: string): void {
    const existing = this.bufferBySession.get(sessionId)
    if (existing) {
      this.totalEvents = Math.max(0, this.totalEvents - existing.entries.length)
      this.totalEstimatedBytes = Math.max(0, this.totalEstimatedBytes - existing.bytes)
      this.bufferBySession.delete(sessionId)
    }
  }

  clearAll(): void {
    // Preserve seqBySession monotonicity under the same hostEpochId so reconnecting
    // remote clients never mistake fresh post-restore events for old sequence numbers.
    for (const [sid, seq] of this.seqBySession) {
      if (seq > 0) {
        this.clearAllWatermarkBySession.set(sid, seq)
      }
    }
    this.bufferBySession.clear()
    this.totalEvents = 0
    this.totalEstimatedBytes = 0
  }

  private enforceGlobalBounds(protectedSessionId: string, protectedBucket: SessionEventBucket): void {
    // 1. Evict oldest idle session windows beyond maxSessions (preserving seqBySession).
    if (Number.isFinite(this.maxSessions) && this.bufferBySession.size > this.maxSessions) {
      for (const [sid, bucket] of this.bufferBySession) {
        if (this.bufferBySession.size <= this.maxSessions) break
        if (sid === protectedSessionId) continue
        this.bufferBySession.delete(sid)
        this.totalEvents = Math.max(0, this.totalEvents - bucket.entries.length)
        this.totalEstimatedBytes = Math.max(0, this.totalEstimatedBytes - bucket.bytes)
      }
    }

    // 2. Evict oldest other session windows while total estimated memory exceeds maxTotalBytes.
    if (Number.isFinite(this.maxTotalBytes) && this.totalEstimatedBytes > this.maxTotalBytes) {
      for (const [sid, bucket] of this.bufferBySession) {
        if (this.totalEstimatedBytes <= this.maxTotalBytes) break
        if (sid === protectedSessionId) continue
        this.bufferBySession.delete(sid)
        this.totalEvents = Math.max(0, this.totalEvents - bucket.entries.length)
        this.totalEstimatedBytes = Math.max(0, this.totalEstimatedBytes - bucket.bytes)
      }

      // 3. If the single active session alone exceeds the byte budget, trim its oldest entries
      // while always keeping at least the most recently pushed envelope.
      if (this.totalEstimatedBytes > this.maxTotalBytes && protectedBucket.entries.length > 1) {
        let dropCount = 0
        let droppedBytes = 0
        while (
          protectedBucket.entries.length - dropCount > 1 &&
          this.totalEstimatedBytes - droppedBytes > this.maxTotalBytes
        ) {
          droppedBytes += protectedBucket.entries[dropCount]!.bytes
          dropCount += 1
        }
        if (dropCount > 0) {
          protectedBucket.entries.splice(0, dropCount)
          protectedBucket.bytes = Math.max(0, protectedBucket.bytes - droppedBytes)
          this.totalEvents = Math.max(0, this.totalEvents - dropCount)
          this.totalEstimatedBytes = Math.max(0, this.totalEstimatedBytes - droppedBytes)
        }
      }
    }
  }
}
