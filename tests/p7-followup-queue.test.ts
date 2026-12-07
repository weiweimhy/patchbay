import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { EventEnvelope } from '@shared/events'
import type { StagedAttachment } from '@shared/types'
import type { StorageLike } from '@renderer/utils/composerHelpers'
import {
  createFollowUpDrainController,
  createFollowUpQueueStore,
  FOLLOW_UP_QUEUE_STORAGE_KEY,
  isAbnormalTurnStopReason,
  MAX_QUEUED_PROMPTS_PER_SESSION,
  readPersistedFollowUpQueues,
  type QueuedPromptItem
} from '@renderer/utils/followUpQueueStore'

function createMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>()
  return {
    store,
    getItem(key) {
      return store.get(key) ?? null
    },
    setItem(key, value) {
      store.set(key, value)
    },
    removeItem(key) {
      store.delete(key)
    }
  }
}

function makeAttachment(id: string, fileName = `${id}.png`): StagedAttachment {
  return {
    id,
    fileName,
    mimeType: 'image/png',
    absPath: `D:\\tmp\\${fileName}`,
    size: 2048
  }
}

function makeEnvelope(
  sessionId: string,
  seq: number,
  event: EventEnvelope['event']
): EventEnvelope {
  return {
    sessionId,
    seq,
    timestamp: seq * 1000,
    event
  }
}

function createDeferred<T = boolean>() {
  let resolve!: (value: T) => void
  let reject!: (err?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('P7.2 Follow-up Queue Store: isolation, CRUD, reordering, cap trimming & localStorage recovery', () => {
  it('isolates queues per session and supports enqueue, update, reorder, remove, shift, and clear', () => {
    const storage = createMemoryStorage()
    let tick = 1000
    let seqId = 0
    const store = createFollowUpQueueStore({
      storage,
      now: () => (tick += 100),
      createId: () => `q-${++seqId}`
    })

    // Empty input ignored
    expect(store.getState().enqueue('s1', { text: '   ' }).item).toBeNull()

    const a1 = store.getState().enqueue('s1', { text: '  第一步：检查类型  ' })
    const a2 = store.getState().enqueue('s1', {
      text: '第二步：补测',
      attachments: [makeAttachment('att-1', 'shot.png')]
    })
    const a3 = store.getState().enqueue('s1', { text: '第三步：整理文档' })
    const b1 = store.getState().enqueue('s2', { text: '会话2独立追问' })

    expect(a1.item?.text).toBe('第一步：检查类型')
    expect(a2.item?.attachments).toHaveLength(1)
    expect(b1.item?.text).toBe('会话2独立追问')
    expect(store.getState().itemsBySession['s1']?.map((i) => i.id)).toEqual(['q-1', 'q-2', 'q-3'])
    expect(store.getState().itemsBySession['s2']?.map((i) => i.id)).toEqual(['q-4'])

    // Inline edit
    expect(store.getState().updateItem('s1', 'q-1', '第一步：先跑 typecheck')).toBe(true)
    expect(store.getState().updateItem('s1', 'q-1', '   ')).toBe(false)
    expect(store.getState().itemsBySession['s1']?.[0]?.text).toBe('第一步：先跑 typecheck')

    // Reorder (move q-3 to index 0)
    expect(store.getState().moveItem('s1', 2, 0)).toBe(true)
    expect(store.getState().moveItem('s1', -1, 0)).toBe(false)
    expect(store.getState().moveItem('s1', 0, 99)).toBe(false)
    expect(store.getState().itemsBySession['s1']?.map((i) => i.id)).toEqual(['q-3', 'q-1', 'q-2'])

    // Remove middle item
    const removed = store.getState().removeItem('s1', 'q-1')
    expect(removed?.id).toBe('q-1')
    expect(store.getState().itemsBySession['s1']?.map((i) => i.id)).toEqual(['q-3', 'q-2'])

    // Shift FIFO head
    const head = store.getState().shiftNext('s1')
    expect(head?.id).toBe('q-3')
    expect(store.getState().itemsBySession['s1']?.map((i) => i.id)).toEqual(['q-2'])

    // Session 2 remains untouched
    expect(store.getState().itemsBySession['s2']?.map((i) => i.text)).toEqual(['会话2独立追问'])

    // Clear session 1 also clears pause state without touching session 2
    store.getState().pauseSession('s1', '手动暂停')
    store.getState().clearSession('s1')
    expect(store.getState().itemsBySession['s1']).toBeUndefined()
    expect(store.getState().pausedBySession['s1']).toBeUndefined()
    expect(store.getState().itemsBySession['s2']).toHaveLength(1)
  })

  it('enforces per-session cap trimming (max 20) and recovers text-only items from localStorage', () => {
    const storage = createMemoryStorage()
    let tick = 10_000
    const store = createFollowUpQueueStore({
      storage,
      now: () => (tick += 10)
    })

    let totalTrimmed = 0
    for (let i = 1; i <= MAX_QUEUED_PROMPTS_PER_SESSION + 5; i++) {
      const res = store.getState().enqueue('s-cap', {
        text: `追问 #${i}`,
        attachments: i === 25 ? [makeAttachment('att-25')] : undefined
      })
      totalTrimmed += res.trimmedCount
    }

    expect(totalTrimmed).toBe(5)
    const list = store.getState().itemsBySession['s-cap'] ?? []
    expect(list).toHaveLength(MAX_QUEUED_PROMPTS_PER_SESSION)
    expect(list[0]?.text).toBe('追问 #6')
    expect(list[list.length - 1]?.text).toBe('追问 #25')
    expect(list[list.length - 1]?.attachments).toHaveLength(1)

    // Persisted storage keeps lightweight text only (no attachments) and restores cleanly
    const rawSaved = storage.getItem(FOLLOW_UP_QUEUE_STORAGE_KEY)
    expect(rawSaved).toBeTruthy()
    expect(rawSaved).not.toContain('absPath')

    const restoredStore = createFollowUpQueueStore({ storage })
    const restoredList = restoredStore.getState().itemsBySession['s-cap'] ?? []
    expect(restoredList).toHaveLength(MAX_QUEUED_PROMPTS_PER_SESSION)
    expect(restoredList[0]?.text).toBe('追问 #6')
    expect(restoredList[restoredList.length - 1]?.text).toBe('追问 #25')
    expect(restoredList[restoredList.length - 1]?.attachments).toBeUndefined()

    // Deleting session prunes persisted storage synchronously
    restoredStore.getState().pruneSessions(new Set(['other-session']))
    expect(restoredStore.getState().itemsBySession['s-cap']).toBeUndefined()
    expect(readPersistedFollowUpQueues(storage)).toEqual({})
  })

  it('tolerates corrupt JSON and malformed entries in localStorage', () => {
    const storage = createMemoryStorage()
    storage.setItem(FOLLOW_UP_QUEUE_STORAGE_KEY, '{broken json')
    expect(readPersistedFollowUpQueues(storage)).toEqual({})

    storage.setItem(
      FOLLOW_UP_QUEUE_STORAGE_KEY,
      JSON.stringify({
        s1: [
          { id: 'ok-1', text: '有效追问', createdAt: 100 },
          { id: 'empty', text: '   ', createdAt: 101 },
          'not-an-object'
        ],
        badSession: 'not-an-array'
      })
    )
    expect(readPersistedFollowUpQueues(storage)).toEqual({
      s1: [{ id: 'ok-1', text: '有效追问', createdAt: 100 }]
    })
  })
})

describe('P7.2 Follow-up Drain Controller: safe auto-drain, re-entrancy lock, auto-pause & priority cut-in', () => {
  it('auto-drains exactly once on clean running -> turn.completed and prevents double-send via drainingSessionIds', async () => {
    const storage = createMemoryStorage()
    const store = createFollowUpQueueStore({ storage })
    store.getState().enqueue('s1', { id: 'q1', text: '第一条追问' })
    store.getState().enqueue('s1', { id: 'q2', text: '第二条追问' })

    let sending = true
    const sent: string[] = []
    const sendGate = createDeferred<boolean>()

    const sendQueuedPrompt = vi.fn(async (_sid: string, item: QueuedPromptItem) => {
      sent.push(item.text)
      sending = true
      return sendGate.promise
    })

    const controller = createFollowUpDrainController({
      store,
      isSessionSending: () => sending,
      getPendingApprovalCount: () => 0,
      hasBlockingError: () => false,
      isWorkflowRunning: () => false,
      isCompacting: () => false,
      sendQueuedPrompt,
      abortTurn: vi.fn(async () => {
        sending = false
      }),
      waitStep: async () => {}
    })

    controller.handleSessionEnvelope(makeEnvelope('s1', 1, { type: 'turn.started', turnId: 't1' }))

    // Turn settles cleanly
    sending = false
    controller.handleSessionEnvelope(
      makeEnvelope('s1', 2, { type: 'turn.completed', turnId: 't1', stopReason: 'end_turn' })
    )
    // Duplicate seq or concurrent tryAutoDrain while first send is in flight must NOT double-send
    controller.handleSessionEnvelope(
      makeEnvelope('s1', 2, { type: 'turn.completed', turnId: 't1', stopReason: 'end_turn' })
    )
    await flushMicrotasks()

    expect(controller.drainingSessionIds.has('s1')).toBe(true)
    expect(await controller.tryAutoDrain('s1')).toBe(false)
    expect(sendQueuedPrompt).toHaveBeenCalledTimes(1)
    expect(sent).toEqual(['第一条追问'])
    expect(store.getState().itemsBySession['s1']?.map((i) => i.id)).toEqual(['q2'])

    // Resolve first drained send; lock releases while turn is now running
    sendGate.resolve(true)
    await flushMicrotasks()
    expect(controller.drainingSessionIds.has('s1')).toBe(false)

    // Second turn completes cleanly -> drains q2
    const sendMock2 = vi.fn(async (_sid: string, item: QueuedPromptItem) => {
      sent.push(item.text)
      sending = true
      return true
    })
    sendQueuedPrompt.mockImplementationOnce(sendMock2)
    controller.handleSessionEnvelope(makeEnvelope('s1', 3, { type: 'turn.started', turnId: 't2' }))
    sending = false
    controller.handleSessionEnvelope(
      makeEnvelope('s1', 4, { type: 'turn.completed', turnId: 't2', stopReason: 'end_turn' })
    )
    await flushMicrotasks()

    expect(sent).toEqual(['第一条追问', '第二条追问'])
    expect(store.getState().itemsBySession['s1']).toBeUndefined()
  })

  it('auto-pauses on error, approval interruption, or manual/cancelled abort and never misfires queued prompts', async () => {
    expect(isAbnormalTurnStopReason('cancelled')).toBe(true)
    expect(isAbnormalTurnStopReason('aborted')).toBe(true)
    expect(isAbnormalTurnStopReason('end_turn')).toBe(false)

    // 1. Error pauses queue
    const storeErr = createFollowUpQueueStore({ storage: createMemoryStorage() })
    storeErr.getState().enqueue('s1', { id: 'e1', text: '出错后不应自动发' })
    const sendErr = vi.fn(async () => true)
    const onPausedErr = vi.fn()
    let sendingErr = true
    let hasErr = false
    const ctrlErr = createFollowUpDrainController({
      store: storeErr,
      isSessionSending: () => sendingErr,
      getPendingApprovalCount: () => 0,
      hasBlockingError: () => hasErr,
      isWorkflowRunning: () => false,
      isCompacting: () => false,
      sendQueuedPrompt: sendErr,
      abortTurn: async () => {},
      onPaused: onPausedErr,
      waitStep: async () => {}
    })
    ctrlErr.handleSessionEnvelope(makeEnvelope('s1', 1, { type: 'turn.started', turnId: 't1' }))
    hasErr = true
    sendingErr = false
    ctrlErr.handleSessionEnvelope(
      makeEnvelope('s1', 2, { type: 'error', message: 'CLI crashed', fatal: true })
    )
    ctrlErr.handleSessionEnvelope(
      makeEnvelope('s1', 3, { type: 'turn.completed', turnId: 't1', stopReason: 'end_turn' })
    )
    await flushMicrotasks()
    expect(storeErr.getState().pausedBySession['s1']?.reason).toContain('报错')
    expect(onPausedErr).toHaveBeenCalledTimes(1)
    expect(sendErr).not.toHaveBeenCalled()
    expect(storeErr.getState().itemsBySession['s1']).toHaveLength(1)

    // 2. Manual abort + cancelled stopReason pauses queue and suppresses drain
    const storeAbort = createFollowUpQueueStore({ storage: createMemoryStorage() })
    storeAbort.getState().enqueue('s2', { id: 'a1', text: '手动中止后不应自动发' })
    const sendAbort = vi.fn(async () => true)
    let sendingAbort = true
    const ctrlAbort = createFollowUpDrainController({
      store: storeAbort,
      isSessionSending: () => sendingAbort,
      getPendingApprovalCount: () => 0,
      hasBlockingError: () => false,
      isWorkflowRunning: () => false,
      isCompacting: () => false,
      sendQueuedPrompt: sendAbort,
      abortTurn: async () => {
        sendingAbort = false
      },
      waitStep: async () => {}
    })
    ctrlAbort.handleSessionEnvelope(makeEnvelope('s2', 1, { type: 'turn.started', turnId: 't1' }))
    ctrlAbort.markManualAbort('s2')
    sendingAbort = false
    ctrlAbort.handleSessionEnvelope(
      makeEnvelope('s2', 2, { type: 'turn.completed', turnId: 't1', stopReason: 'cancelled' })
    )
    await flushMicrotasks()
    expect(storeAbort.getState().pausedBySession['s2']?.reason).toContain('手动中止')
    expect(sendAbort).not.toHaveBeenCalled()
    expect(storeAbort.getState().itemsBySession['s2']).toHaveLength(1)

    // Resuming while idle & clean immediately drains the paused head item
    const resumeOutcome = await ctrlAbort.resumeAndMaybeDrain('s2')
    expect(resumeOutcome).toBe('drained')
    expect(sendAbort).toHaveBeenCalledTimes(1)
    expect(storeAbort.getState().pausedBySession['s2']).toBeUndefined()
    expect(storeAbort.getState().itemsBySession['s2']).toBeUndefined()

    // 3. Approval request pauses queue even if turn later completes
    const storeAppr = createFollowUpQueueStore({ storage: createMemoryStorage() })
    storeAppr.getState().enqueue('s3', { id: 'p1', text: '审批后需手动恢复' })
    const sendAppr = vi.fn(async () => true)
    let sendingAppr = true
    let approvalsCount = 0
    const ctrlAppr = createFollowUpDrainController({
      store: storeAppr,
      isSessionSending: () => sendingAppr,
      getPendingApprovalCount: () => approvalsCount,
      hasBlockingError: () => false,
      isWorkflowRunning: () => false,
      isCompacting: () => false,
      sendQueuedPrompt: sendAppr,
      abortTurn: async () => {},
      waitStep: async () => {}
    })
    ctrlAppr.handleSessionEnvelope(makeEnvelope('s3', 1, { type: 'turn.started', turnId: 't1' }))
    approvalsCount = 1
    ctrlAppr.handleSessionEnvelope(
      makeEnvelope('s3', 2, {
        type: 'approval.request',
        requestId: 'req-1',
        kind: 'command',
        summary: 'npm test',
        rawPayload: {}
      })
    )
    expect(storeAppr.getState().pausedBySession['s3']?.reason).toContain('待审批')
    approvalsCount = 0
    sendingAppr = false
    ctrlAppr.handleSessionEnvelope(
      makeEnvelope('s3', 3, { type: 'turn.completed', turnId: 't1', stopReason: 'end_turn' })
    )
    await flushMicrotasks()
    expect(sendAppr).not.toHaveBeenCalled()
    expect(storeAppr.getState().itemsBySession['s3']).toHaveLength(1)
  })

  it('executes priority cut-in in strict abort -> settle -> send order, preserves remaining queue, and rolls back on send failure', async () => {
    const store = createFollowUpQueueStore({ storage: createMemoryStorage() })
    store.getState().enqueue('s1', { id: 'first', text: '排第一的常规追问' })
    store.getState().enqueue('s1', { id: 'urgent', text: '紧急插队指令' })
    store.getState().enqueue('s1', { id: 'third', text: '排第三的常规追问' })

    const order: string[] = []
    let sending = true

    const controller = createFollowUpDrainController({
      store,
      isSessionSending: () => sending,
      getPendingApprovalCount: () => 0,
      hasBlockingError: () => false,
      isWorkflowRunning: () => false,
      isCompacting: () => false,
      abortTurn: async (sid) => {
        order.push(`abort:${sid}`)
        sending = false
        // Simulate PatchbayCore emitting turn.completed(stopReason='cancelled') during abortTurn
        controller.handleSessionEnvelope(
          makeEnvelope(sid, 10, { type: 'turn.completed', turnId: 't1', stopReason: 'cancelled' })
        )
      },
      sendQueuedPrompt: async (_sid, item) => {
        order.push(`send:${item.id}`)
        sending = true
        return true
      },
      waitStep: async () => {
        order.push('settle')
      }
    })

    controller.handleSessionEnvelope(makeEnvelope('s1', 1, { type: 'turn.started', turnId: 't1' }))

    const ok = await controller.interruptAndSendItem('s1', 'urgent')
    expect(ok).toBe(true)
    expect(order).toEqual(['abort:s1', 'settle', 'send:urgent'])
    // Remaining items stay intact and NOT paused by our own intentional interrupt
    expect(store.getState().itemsBySession['s1']?.map((i) => i.id)).toEqual(['first', 'third'])
    expect(store.getState().pausedBySession['s1']).toBeUndefined()

    // When the priority turn finishes cleanly, the next item ('first') auto-drains
    sending = false
    controller.handleSessionEnvelope(
      makeEnvelope('s1', 11, { type: 'turn.completed', turnId: 't2', stopReason: 'end_turn' })
    )
    await flushMicrotasks()
    expect(order).toEqual(['abort:s1', 'settle', 'send:urgent', 'send:first'])
    expect(store.getState().itemsBySession['s1']?.map((i) => i.id)).toEqual(['third'])

    // Failed auto-drain restores item to queue head and pauses session
    const failStore = createFollowUpQueueStore({ storage: createMemoryStorage() })
    failStore.getState().enqueue('s-fail', { id: 'f1', text: '会失败的追问' })
    failStore.getState().enqueue('s-fail', { id: 'f2', text: '后续追问' })
    let failSending = true
    const failCtrl = createFollowUpDrainController({
      store: failStore,
      isSessionSending: () => failSending,
      getPendingApprovalCount: () => 0,
      hasBlockingError: () => false,
      isWorkflowRunning: () => false,
      isCompacting: () => false,
      sendQueuedPrompt: async () => false,
      abortTurn: async () => {},
      waitStep: async () => {}
    })
    failCtrl.handleSessionEnvelope(makeEnvelope('s-fail', 1, { type: 'turn.started', turnId: 'tf1' }))
    failSending = false
    failCtrl.handleSessionEnvelope(
      makeEnvelope('s-fail', 2, { type: 'turn.completed', turnId: 'tf1', stopReason: 'end_turn' })
    )
    await flushMicrotasks()
    expect(failStore.getState().itemsBySession['s-fail']?.map((i) => i.id)).toEqual(['f1', 'f2'])
    expect(failStore.getState().pausedBySession['s-fail']?.reason).toContain('自动暂停')
  })
})

describe('P7.2 structural wiring & style guards', () => {
  const rendererRoot = path.resolve(__dirname, '../src/renderer')
  const composerSrc = fs.readFileSync(path.join(rendererRoot, 'components/PromptComposer.tsx'), 'utf8')
  const chatPaneSrc = fs.readFileSync(path.join(rendererRoot, 'components/ChatPane.tsx'), 'utf8')
  const stylesSrc = fs.readFileSync(path.join(rendererRoot, 'styles.css'), 'utf8')

  it('wires collapsible follow-up queue bar, enqueue button, inline edit, reorder, and cut-in controls', () => {
    expect(composerSrc).toContain('composer-queue-bar')
    expect(composerSrc).toContain('待发队列 (')
    expect(composerSrc).toContain('恢复自动发送')
    expect(composerSrc).toContain('composer-enqueue-btn')
    expect(composerSrc).toContain('加入队列')
    expect(composerSrc).toContain('queueEditComposingRef')
    expect(composerSrc).toContain('onInterruptAndSendQueueItem')

    expect(chatPaneSrc).toContain('createFollowUpDrainController')
    expect(chatPaneSrc).toContain('useFollowUpQueueStore')
    expect(chatPaneSrc).toContain('handleEnqueueFollowUp')
    expect(chatPaneSrc).toContain('handleAbortTurn')
    expect(chatPaneSrc).toContain('handleInterruptAndSendQueueItem')
    expect(chatPaneSrc).toContain('pruneSessions(')

    expect(stylesSrc).toContain('.composer-queue-bar {')
    expect(stylesSrc).toContain('.composer-enqueue-btn {')
    expect(stylesSrc).toContain('.composer-queue-pause-banner {')
    expect(stylesSrc).toContain('.composer-frame.has-queue')
    expect(stylesSrc).toContain('.composer-context-cap + .composer-queue-bar')

    // Queue bar must live inside the unified composer-frame: context cap -> queue -> composer card
    const frameIdx = composerSrc.indexOf('className={`composer-frame')
    const capIdx = composerSrc.indexOf('className="composer-context-cap"')
    const queueIdx = composerSrc.indexOf('className={`composer-queue-bar')
    const cardIdx = composerSrc.indexOf('className={`composer-card')
    expect(frameIdx).toBeGreaterThan(-1)
    expect(capIdx).toBeGreaterThan(frameIdx)
    expect(queueIdx).toBeGreaterThan(capIdx)
    expect(cardIdx).toBeGreaterThan(queueIdx)
  })
})
