import type { EventEnvelope, EventReplayResult, UnifiedEvent } from '@shared/events'

export class EventRingBuffer {
  private readonly maxPerSession: number
  private readonly seqBySession = new Map<string, number>()
  private readonly bufferBySession = new Map<string, EventEnvelope[]>()

  constructor(maxPerSession = 500) {
    this.maxPerSession = Math.max(10, maxPerSession)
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
    let list = this.bufferBySession.get(sessionId)
    if (!list) {
      list = []
      this.bufferBySession.set(sessionId, list)
    }
    list.push(envelope)
    if (list.length > this.maxPerSession) {
      list.splice(0, list.length - this.maxPerSession)
    }
    return envelope
  }

  replayAfter(sessionId: string, afterSeq: number): EventEnvelope[] {
    const list = this.bufferBySession.get(sessionId) ?? []
    return list.filter((env) => env.seq > afterSeq)
  }

  getLastSeq(sessionId: string): number {
    return this.seqBySession.get(sessionId) ?? 0
  }

  replayWithMeta(sessionId: string, afterSeq: number): EventReplayResult {
    const oldestSeq = this.bufferBySession.get(sessionId)?.[0]?.seq ?? null
    const latestSeq = this.getLastSeq(sessionId)
    return {
      events: this.replayAfter(sessionId, afterSeq),
      oldestSeq, latestSeq,
      truncated: oldestSeq === null ? latestSeq > 0 : afterSeq < oldestSeq - 1
    }
  }

  clearSession(sessionId: string): void {
    this.bufferBySession.delete(sessionId)
    this.seqBySession.delete(sessionId)
  }

  clearAll(): void {
    this.bufferBySession.clear()
    this.seqBySession.clear()
  }
}
