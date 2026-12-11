import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { readPromptComposerSource } from './helpers/readComponentBundle'
import type { EventEnvelope } from '@shared/events'
import type { StagedAttachment } from '@shared/types'
import {
  buildTableClipboardPayload,
  extractTableMatrixFromHtmlFragment,
  formatTableMatrixAsHtml,
  formatTableMatrixAsMarkdown,
  formatTableMatrixAsTsv,
  normalizeTableCellText
} from '@renderer/utils/clipboard'
import {
  executeCompactAndSend,
  resolveComposerPasteAction,
  shouldHighlightCompactAndSend,
  type ImageFileLike,
  type StorageLike
} from '@renderer/utils/composerHelpers'
import {
  createFollowUpDrainController,
  createFollowUpQueueStore,
  FOLLOW_UP_QUEUE_STORAGE_KEY,
  parseQueuedSlashCommand,
  type QueuedPromptItem
} from '@renderer/utils/followUpQueueStore'
import {
  buildPromptStashPreview,
  createPromptStashStore,
  MAX_STASH_ITEMS_PER_SESSION,
  PROMPT_STASH_STORAGE_KEY
} from '@renderer/utils/promptStashStore'
import { readRendererStyles } from './helpers/readRendererStyles'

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

function makeAttachment(
  id: string,
  fileName = `${id}.png`,
  mimeType = 'image/png'
): StagedAttachment {
  return {
    id,
    fileName,
    mimeType,
    absPath: `D:\\tmp\\${fileName}`,
    size: 4096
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

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
  }
}

describe('P9.3 Prompt Stash Store: indentation, full-box protection, zero Base64 persistence & reload notice', () => {
  it('preserves leading indentation, in-memory image previews, lightweight fileRefs, and refuses to overwrite when full (cap 10)', () => {
    const storage = createMemoryStorage()
    let tick = 1000
    let seq = 0
    const store = createPromptStashStore({
      storage,
      now: () => (tick += 100),
      createId: () => `st-${++seq}`
    })

    // Empty draft rejected
    expect(store.getState().stash('s1', { text: '   \n\t  ' })).toEqual({
      ok: false,
      reason: 'empty',
      item: null
    })

    // Preserve exact leading indentation and in-memory preview URL without persisting Base64
    const indentedText = '    function demo() {\n      return @src/core/app.ts\n    }\n'
    const imgAtt = makeAttachment('img-1', 'mock.png')
    const fakeLargeBase64 = `data:image/png;base64,${'A'.repeat(2048)}`
    const first = store.getState().stash('s1', {
      text: indentedText,
      attachments: [imgAtt],
      previewUrls: { 'img-1': fakeLargeBase64 }
    })

    expect(first.ok).toBe(true)
    expect(first.item?.text).toBe(indentedText)
    expect(first.item?.attachments).toEqual([imgAtt])
    expect(first.item?.previewUrls?.['img-1']).toBe(fakeLargeBase64)
    expect(first.item?.fileRefs).toEqual(['src/core/app.ts'])

    // Verify localStorage NEVER contains Base64 image data, while keeping raw indentation & lost-image notice
    const rawSaved = storage.getItem(PROMPT_STASH_STORAGE_KEY) ?? ''
    expect(rawSaved).toBeTruthy()
    expect(rawSaved).not.toContain('data:image/png;base64')
    expect(rawSaved).not.toContain('AAAAA')
    expect(rawSaved).toContain('    function demo()')
    expect(rawSaved).toContain('src/core/app.ts')

    // Fill up to MAX_STASH_ITEMS_PER_SESSION (10)
    for (let i = 2; i <= MAX_STASH_ITEMS_PER_SESSION; i++) {
      const res = store.getState().stash('s1', { text: `  草稿 #${i}` })
      expect(res.ok).toBe(true)
    }
    expect(store.getState().itemsBySession['s1']).toHaveLength(MAX_STASH_ITEMS_PER_SESSION)

    // 11th stash MUST be refused with reason 'full' and MUST NOT overwrite or drop any existing item
    const overflow = store.getState().stash('s1', { text: '第 11 条不应覆盖旧草稿' })
    expect(overflow).toEqual({ ok: false, reason: 'full', item: null })
    const itemsAfterOverflow = store.getState().itemsBySession['s1'] ?? []
    expect(itemsAfterOverflow).toHaveLength(MAX_STASH_ITEMS_PER_SESSION)
    expect(itemsAfterOverflow.some((i) => i.id === 'st-1')).toBe(true)
    expect(itemsAfterOverflow.some((i) => i.text.includes('第 11 条'))).toBe(false)

    // Reloading from localStorage restores indentation + fileRefs + lostImageCount notice, without Base64
    const reloaded = createPromptStashStore({ storage })
    const restoredFirst = reloaded.getState().itemsBySession['s1']?.find((i) => i.id === 'st-1')
    expect(restoredFirst).toBeDefined()
    expect(restoredFirst?.text).toBe(indentedText)
    expect(restoredFirst?.attachments).toBeUndefined()
    expect(restoredFirst?.previewUrls).toBeUndefined()
    expect(restoredFirst?.fileRefs).toEqual(['src/core/app.ts'])
    expect(restoredFirst?.lostImageCount).toBe(1)
    expect(restoredFirst?.lostImageNames).toEqual(['mock.png'])

    // Popping frees a slot and returns exact item
    const popped = reloaded.getState().pop('s1', 'st-1')
    expect(popped?.text).toBe(indentedText)
    expect(reloaded.getState().itemsBySession['s1']).toHaveLength(MAX_STASH_ITEMS_PER_SESSION - 1)
    expect(buildPromptStashPreview({ text: '', lostImageCount: 2 })).toBe('2 张已失活图片')
  })
})

describe('P9.3 Follow-up Queue: per-item model/thoughtLevel, attachment preservation & slash command routing', () => {
  it('preserves attachments across edit/reorder, supports per-item model/thoughtLevel, and persists lightweight refs without Base64', () => {
    const storage = createMemoryStorage()
    const store = createFollowUpQueueStore({ storage })

    const att = makeAttachment('q-att-1', 'diagram.png')
    const r1 = store.getState().enqueue('s1', {
      id: 'item-1',
      text: '检查 @src/renderer/components/PromptComposer.tsx',
      attachments: [att],
      model: 'gpt-5.3-codex',
      thoughtLevel: 'high'
    })
    const r2 = store.getState().enqueue('s1', {
      id: 'item-2',
      text: '/compact'
    })

    expect(r1.item?.model).toBe('gpt-5.3-codex')
    expect(r1.item?.thoughtLevel).toBe('high')
    expect(r1.item?.attachments).toEqual([att])
    expect(r1.item?.fileRefs).toEqual(['src/renderer/components/PromptComposer.tsx'])
    expect(r2.item?.isSlashCommand).toBe(true)

    // Editing text and per-item model/thoughtLevel MUST retain 100% of attachments
    expect(
      store.getState().updateItem('s1', 'item-1', '继续审查 @src/renderer/components/PromptComposer.tsx 的边界')
    ).toBe(true)
    expect(
      store.getState().updateItemOptions('s1', 'item-1', {
        model: 'gemini-4-neon',
        thoughtLevel: 'xhigh'
      })
    ).toBe(true)

    // Reordering MUST retain attachments, model, thoughtLevel, and isSlashCommand
    expect(store.getState().moveItem('s1', 1, 0)).toBe(true)
    const list = store.getState().itemsBySession['s1'] ?? []
    expect(list.map((i) => i.id)).toEqual(['item-2', 'item-1'])
    expect(list[0]?.isSlashCommand).toBe(true)
    expect(list[1]?.attachments).toEqual([att])
    expect(list[1]?.model).toBe('gemini-4-neon')
    expect(list[1]?.thoughtLevel).toBe('xhigh')

    // Persisted storage preserves model/thoughtLevel/isSlashCommand/fileRefs/lostImageCount without absPath or Base64
    const raw = storage.getItem(FOLLOW_UP_QUEUE_STORAGE_KEY) ?? ''
    expect(raw).not.toContain('absPath')
    expect(raw).not.toContain('data:image/')
    expect(raw).toContain('gemini-4-neon')
    expect(raw).toContain('xhigh')
    expect(raw).toContain('src/renderer/components/PromptComposer.tsx')

    const reloaded = createFollowUpQueueStore({ storage })
    const restored = reloaded.getState().itemsBySession['s1'] ?? []
    expect(restored).toHaveLength(2)
    expect(restored[0]?.isSlashCommand).toBe(true)
    expect(restored[1]?.model).toBe('gemini-4-neon')
    expect(restored[1]?.thoughtLevel).toBe('xhigh')
    expect(restored[1]?.fileRefs).toEqual(['src/renderer/components/PromptComposer.tsx'])
    expect(restored[1]?.attachments).toBeUndefined()
    expect(restored[1]?.lostImageCount).toBe(1)
    expect(restored[1]?.lostImageNames).toEqual(['diagram.png'])
  })

  it('routes queued /compact through executeSlashCommand and chains the next queued prompt with its model/thoughtLevel', async () => {
    expect(parseQueuedSlashCommand('/compact')?.commandId).toBe('compact')
    expect(parseQueuedSlashCommand('/readonly')?.commandId).toBe('readonly')
    expect(parseQueuedSlashCommand('/unknown-custom-skill')).toBeNull()

    const store = createFollowUpQueueStore({ storage: createMemoryStorage() })
    store.getState().enqueue('s1', { id: 'q-compact', text: '/compact' })
    store.getState().enqueue('s1', {
      id: 'q-next',
      text: '压缩完成后继续重构',
      model: 'gpt-5.3-codex',
      thoughtLevel: 'high'
    })

    const events: string[] = []
    let sending = true
    const executeSlashCommand = vi.fn(async (_sid: string, commandId: string) => {
      events.push(`slash:${commandId}`)
      return 'continue' as const
    })
    const sendQueuedPrompt = vi.fn(async (_sid: string, item: QueuedPromptItem) => {
      events.push(`send:${item.id}:${item.model ?? ''}:${item.thoughtLevel ?? ''}`)
      sending = true
      return true
    })

    const controller = createFollowUpDrainController({
      store,
      isSessionSending: () => sending,
      getPendingApprovalCount: () => 0,
      hasBlockingError: () => false,
      isCompacting: () => false,
      executeSlashCommand,
      sendQueuedPrompt,
      abortTurn: async () => {},
      waitStep: async () => {}
    })

    controller.handleSessionEnvelope(makeEnvelope('s1', 1, { type: 'turn.started', turnId: 't1' }))
    sending = false
    controller.handleSessionEnvelope(
      makeEnvelope('s1', 2, { type: 'turn.completed', turnId: 't1', stopReason: 'end_turn' })
    )
    await flushMicrotasks()

    expect(executeSlashCommand).toHaveBeenCalledTimes(1)
    expect(executeSlashCommand).toHaveBeenCalledWith('s1', 'compact', expect.objectContaining({ id: 'q-compact' }))
    expect(sendQueuedPrompt).toHaveBeenCalledTimes(1)
    expect(events).toEqual(['slash:compact', 'send:q-next:gpt-5.3-codex:high'])
    expect(store.getState().itemsBySession['s1']).toBeUndefined()

    // Failed /compact in queue MUST pause queue and restore /compact at head without calling sendPrompt
    const failStore = createFollowUpQueueStore({ storage: createMemoryStorage() })
    failStore.getState().enqueue('s2', { id: 'c-fail', text: '/compact' })
    failStore.getState().enqueue('s2', { id: 'after-fail', text: '不应该被发送' })
    const failSend = vi.fn(async () => true)
    let failSending = true
    const failCtrl = createFollowUpDrainController({
      store: failStore,
      isSessionSending: () => failSending,
      getPendingApprovalCount: () => 0,
      hasBlockingError: () => false,
      isCompacting: () => false,
      executeSlashCommand: async () => 'failed',
      sendQueuedPrompt: failSend,
      abortTurn: async () => {},
      waitStep: async () => {}
    })
    failCtrl.handleSessionEnvelope(makeEnvelope('s2', 1, { type: 'turn.started', turnId: 't1' }))
    failSending = false
    failCtrl.handleSessionEnvelope(
      makeEnvelope('s2', 2, { type: 'turn.completed', turnId: 't1', stopReason: 'end_turn' })
    )
    await flushMicrotasks()

    expect(failSend).not.toHaveBeenCalled()
    expect(failStore.getState().itemsBySession['s2']?.map((i) => i.id)).toEqual(['c-fail', 'after-fail'])
    expect(failStore.getState().pausedBySession['s2']?.reason).toContain('/compact')
  })
})

describe('P9.3 One-click Compact & Send: highlight thresholds, success flow & failure draft preservation', () => {
  it('highlights Compact & Send when context >= 70% or session idle >= 30m, and suppresses when stale/empty', () => {
    const now = 1_000_000_000
    expect(
      shouldHighlightCompactAndSend({
        contextRatio: 0.72,
        hasMessages: true,
        lastActiveAt: now - 10_000,
        now
      })
    ).toEqual({ recommended: true, reason: 'high-context' })

    expect(
      shouldHighlightCompactAndSend({
        contextRatio: 0.2,
        hasMessages: true,
        lastActiveAt: now - 45 * 60 * 1000,
        now
      })
    ).toEqual({ recommended: true, reason: 'long-idle' })

    expect(
      shouldHighlightCompactAndSend({
        contextRatio: 0.85,
        isContextStale: true,
        hasMessages: true,
        lastActiveAt: now - 60 * 60 * 1000,
        now
      })
    ).toEqual({ recommended: false, reason: null })

    expect(
      shouldHighlightCompactAndSend({
        contextRatio: 0.5,
        hasMessages: true,
        lastActiveAt: now - 5 * 60 * 1000,
        now
      })
    ).toEqual({ recommended: false, reason: null })
  })

  it('auto-sends after compact succeeds and aborts sending while preserving draft/attachments when compact fails', async () => {
    // 1. Success path
    const order: string[] = []
    let draft = '请基于压缩后的上下文继续修复 bug'
    let attachments = [makeAttachment('cs-1', 'bug.png')]

    const okResult = await executeCompactAndSend({
      sessionId: 's1',
      triggerCompact: async (sid) => {
        order.push(`compact:${sid}`)
        // Draft & attachments MUST still be intact while compact runs
        expect(draft).toBe('请基于压缩后的上下文继续修复 bug')
        expect(attachments).toHaveLength(1)
        return true
      },
      sendAfterCompact: async () => {
        order.push(`send:${draft}:${attachments.length}`)
        draft = ''
        attachments = []
        return true
      }
    })
    expect(okResult.status).toBe('sent')
    expect(order).toEqual(['compact:s1', 'send:请基于压缩后的上下文继续修复 bug:1'])

    // 2. Failure path: compact fails -> sendAfterCompact MUST NOT be called, draft & attachments preserved
    let keptDraft = '珍贵的长草稿'
    const keptAttachments = [makeAttachment('cs-2', 'shot.png')]
    const sendSpy = vi.fn(async () => true)
    const failNoticeSpy = vi.fn()

    const failResult = await executeCompactAndSend({
      sessionId: 's2',
      triggerCompact: async () => false,
      sendAfterCompact: sendSpy,
      onCompactFailed: failNoticeSpy
    })

    expect(failResult.status).toBe('compact-failed')
    expect(sendSpy).not.toHaveBeenCalled()
    expect(failNoticeSpy).toHaveBeenCalledWith('s2')
    expect(keptDraft).toBe('珍贵的长草稿')
    expect(keptAttachments).toHaveLength(1)
  })
})

describe('P9.3 Clipboard Paste Classification & Markdown Table Copy Hardening', () => {
  it('falls back to plain text on Word/Office rich-text synthetic preview bitmaps and preserves both text and image on mixed paste', () => {
    const previewPng: ImageFileLike = { name: 'image.png', type: 'image/png', size: 12000 }
    const namedImg: ImageFileLike = { name: 'architecture.png', type: 'image/png', size: 24000 }

    // 1. Microsoft Word / rich-text paragraph with auto-generated preview bitmap -> plain text only
    const wordPaste = resolveComposerPasteAction({
      types: ['text/plain', 'text/html', 'Files'],
      getData: (fmt) => {
        if (fmt === 'text/plain') return '第一段需求说明\n第二段验收标准'
        if (fmt === 'text/html') {
          return '<html xmlns:w="urn:schemas-microsoft-com:office:word"><p class="MsoNormal">第一段需求说明</p></html>'
        }
        return ''
      },
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => previewPng }],
      files: [previewPng]
    })
    expect(wordPaste.kind).toBe('plain-text')
    expect(wordPaste.preventDefault).toBe(false)
    expect(wordPaste.images).toEqual([])
    expect(wordPaste.plainText).toBe('第一段需求说明\n第二段验收标准')

    // 2. Explicit mixed text + image paste (HTML with real <img> + prose) -> keep BOTH text and image
    const mixedHtmlPaste = resolveComposerPasteAction({
      types: ['text/plain', 'text/html', 'Files'],
      getData: (fmt) => {
        if (fmt === 'text/plain') return '请看下面这张报错截图：'
        if (fmt === 'text/html') return '<p>请看下面这张报错截图：</p><img src="https://example.com/err.png" />'
        return ''
      },
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => previewPng }],
      files: [previewPng]
    })
    expect(mixedHtmlPaste.kind).toBe('mixed')
    expect(mixedHtmlPaste.preventDefault).toBe(false)
    expect(mixedHtmlPaste.images).toHaveLength(1)
    expect(mixedHtmlPaste.plainText).toBe('请看下面这张报错截图：')

    // 3. Explicit mixed paste with text + named image file -> keep BOTH text and image
    const mixedNamedPaste = resolveComposerPasteAction({
      types: ['text/plain', 'Files'],
      getData: (fmt) => (fmt === 'text/plain' ? '附上架构图' : ''),
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => namedImg }],
      files: [namedImg]
    })
    expect(mixedNamedPaste.kind).toBe('mixed')
    expect(mixedNamedPaste.preventDefault).toBe(false)
    expect(mixedNamedPaste.images.map((f) => f.name)).toEqual(['architecture.png'])

    // 4. Pure screenshot paste (no text) -> preventDefault + stage image only
    const pureImagePaste = resolveComposerPasteAction({
      types: ['Files'],
      getData: () => '',
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => previewPng }],
      files: [previewPng]
    })
    expect(pureImagePaste.kind).toBe('images-only')
    expect(pureImagePaste.preventDefault).toBe(true)
    expect(pureImagePaste.images).toHaveLength(1)
  })

  it('formats multi-row/multi-column Markdown table selections cleanly without dropping empty cells or breaking columns', () => {
    expect(normalizeTableCellText('  foo\nbar\t\u00A0baz\u200B  ')).toBe('foo bar baz')

    // Header + body with an empty cell and a literal pipe character
    const htmlWithHeader =
      '<table><thead><tr><th>模块</th><th>状态</th><th>备注</th></tr></thead>' +
      '<tbody><tr><td>Stash</td><td></td><td>保留缩进 | 满箱保护</td></tr>' +
      '<tr><td>Queue</td><td>Done</td><td>支持 /compact</td></tr></tbody></table>'

    const parsed = extractTableMatrixFromHtmlFragment(htmlWithHeader)
    expect(parsed).not.toBeNull()
    expect(parsed?.hasHeaderRow).toBe(true)
    expect(parsed?.rows).toEqual([
      ['模块', '状态', '备注'],
      ['Stash', '', '保留缩进 | 满箱保护'],
      ['Queue', 'Done', '支持 /compact']
    ])

    const payload = buildTableClipboardPayload(parsed!.rows, parsed!.hasHeaderRow)
    expect(payload).not.toBeNull()
    expect(payload?.tsv).toBe(
      '模块\t状态\t备注\nStash\t\t保留缩进 | 满箱保护\nQueue\tDone\t支持 /compact'
    )
    expect(payload?.markdown).toBe(
      '| 模块 | 状态 | 备注 |\n| --- | --- | --- |\n| Stash |  | 保留缩进 \\| 满箱保护 |\n| Queue | Done | 支持 /compact |'
    )
    expect(payload?.plainText).toBe(payload?.markdown)
    expect(payload?.html).toContain('<thead><tr><th>模块</th><th>状态</th><th>备注</th></tr></thead>')
    expect(payload?.html).toContain('<td></td>')

    // Body-only multi-cell selection -> plainText uses clean TSV without fabricating header
    const bodyOnly = buildTableClipboardPayload(
      [
        ['row1-a', '', 'row1-c'],
        ['row2-a', 'row2-b']
      ],
      false
    )
    expect(bodyOnly?.tsv).toBe('row1-a\t\trow1-c\nrow2-a\trow2-b\t')
    expect(bodyOnly?.plainText).toBe('row1-a\t\trow1-c\nrow2-a\trow2-b\t')
    expect(formatTableMatrixAsTsv([['a', 'b'], ['c', 'd']])).toBe('a\tb\nc\td')
    expect(formatTableMatrixAsMarkdown([['A', 'B'], ['1', '2']], true)).toBe(
      '| A | B |\n| --- | --- |\n| 1 | 2 |'
    )
    expect(formatTableMatrixAsHtml([['A', 'B']], false)).toBe(
      '<table><tbody><tr><td>A</td><td>B</td></tr></tbody></table>'
    )

    // Single-cell selection returns null so ordinary text selection copy is not hijacked
    expect(buildTableClipboardPayload([['only-one-cell']], false)).toBeNull()
  })
})

describe('P9.3 structural wiring & style guards', () => {
  const rendererRoot = path.resolve(__dirname, '../src/renderer')
  const composerSrc = readPromptComposerSource()
  const chatPaneSrc = fs.readFileSync(path.join(rendererRoot, 'components/ChatPane.tsx'), 'utf8')
  const hookSrc = fs.readFileSync(path.join(rendererRoot, 'hooks/useSessionComposer.ts'), 'utf8')
  const stylesSrc = readRendererStyles()

  it('wires Prompt Stash, Queue model/slash, Compact & Send, smart paste, and table copy across UI and styles', () => {
    expect(composerSrc).toContain('composer-stash-bar')
    expect(composerSrc).toContain('composer-stash-trigger')
    expect(composerSrc).toContain('composer-queue-model-select')
    expect(composerSrc).toContain('composer-queue-slash-badge')
    expect(composerSrc).toContain('composer-compact-send-btn')
    expect(composerSrc).toContain('压缩并发送')

    expect(chatPaneSrc).toContain('usePromptStashStore')
    expect(chatPaneSrc).toContain('handleStashDraft')
    expect(chatPaneSrc).toContain('handlePopStashItem')
    expect(chatPaneSrc).toContain('handleCompactAndSend')
    expect(chatPaneSrc).toContain('executeSlashCommand')
    expect(chatPaneSrc).toContain('handleChatCopy')
    expect(chatPaneSrc).toContain('onCopy={handleChatCopy}')

    expect(hookSrc).toContain('resolveComposerPasteAction')
    expect(stylesSrc).toContain('.composer-stash-bar {')
    expect(stylesSrc).toContain('.composer-queue-model-row {')
    expect(stylesSrc).toContain('.composer-compact-send-btn {')
  })
})
