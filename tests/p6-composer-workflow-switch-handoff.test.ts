import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { readChatPaneSource, readPromptComposerSource } from './helpers/readComponentBundle'
import type { StagedAttachment } from '@shared/types'
import {
  extractClipboardImageFiles,
  extractReferencedFiles,
  isAcceptedImageFile,
  MAX_IMAGE_ATTACHMENT_BYTES,
  mergeRestoredAttachmentsAndPreviews,
  mergeSeededPromptHistory,
  pruneOrphanPreviewUrls,
  removeReferencedFileFromText,
  removeSlashTokenFromText,
  resolveAdjacentHandoffFile,
  resolveHistoryNavigation,
  resolveSwitchModelModeAfterInput,
  validateImageAttachments,
  type ImageFileLike
} from '@renderer/utils/composerHelpers'
import { readRendererStyles } from './helpers/readRendererStyles'

function makeAttachment(id: string, fileName = `${id}.png`, size = 1024): StagedAttachment {
  return {
    id,
    fileName,
    mimeType: 'image/png',
    absPath: `/tmp/${fileName}`,
    size
  }
}

describe('P6.5 PromptComposer, SwitchEngineModal & HandoffDrawer integrity', () => {
  describe('failed-send rollback preserves attachment previewUrls and attachment validation', () => {
    it('protects in-flight submitting previewUrls and restores both attachments and previews on send failure', () => {
      const att1 = makeAttachment('att-1', 'shot.png', 2048)
      const att2 = makeAttachment('att-2', 'diagram.webp', 4096)
      const initialPreviews = {
        'att-1': 'data:image/png;base64,AAA',
        'att-2': 'data:image/webp;base64,BBB'
      }

      // While att-1 is removed from active draft during send, protectedIds prevents premature prune
      const protectedSet = new Set(['att-1'])
      const duringSend = pruneOrphanPreviewUrls(initialPreviews, { s1: [att2] }, protectedSet)
      expect(duringSend).toEqual(initialPreviews)

      // Even if previews had been cleared externally, mergeRestoredAttachmentsAndPreviews restores snapshot
      const restored = mergeRestoredAttachmentsAndPreviews(
        { s1: [att2] },
        { 'att-2': 'data:image/webp;base64,BBB' },
        's1',
        [att1],
        { 'att-1': 'data:image/png;base64,AAA' }
      )
      expect(restored.filesBySession.s1.map((a) => a.id)).toEqual(['att-1', 'att-2'])
      expect(restored.previewUrls['att-1']).toBe('data:image/png;base64,AAA')
      expect(restored.previewUrls['att-2']).toBe('data:image/webp;base64,BBB')
    })

    it('extracts deduplicated Explorer/screenshot clipboard images and enforces raster whitelist & 20MB limit', () => {
      const imgFromItem: ImageFileLike = {
        name: 'clip.png',
        type: 'image/png',
        size: 1024,
        lastModified: 100
      }
      const duplicateInFiles: ImageFileLike = {
        name: 'clip.png',
        type: 'image/png',
        size: 1024,
        lastModified: 100
      }
      const explorerNoMimeWebp: ImageFileLike = {
        name: 'photo.WEBP',
        type: '',
        size: 2048,
        lastModified: 200
      }
      const svgRejected: ImageFileLike = {
        name: 'vector.svg',
        type: 'image/svg+xml',
        size: 512,
        lastModified: 300
      }
      const pdfRejected: ImageFileLike = {
        name: 'spec.pdf',
        type: 'application/pdf',
        size: 512,
        lastModified: 400
      }

      const extracted = extractClipboardImageFiles({
        items: [
          { kind: 'file', type: 'image/png', getAsFile: () => imgFromItem },
          { kind: 'string', type: 'text/plain', getAsFile: () => null }
        ],
        files: [duplicateInFiles, explorerNoMimeWebp, svgRejected, pdfRejected]
      })
      expect(extracted.map((f) => f.name)).toEqual(['clip.png', 'photo.WEBP'])

      expect(isAcceptedImageFile({ name: 'a.jpg', type: '' })).toBe(true)
      expect(isAcceptedImageFile({ name: 'a.svg', type: '' })).toBe(false)
      expect(isAcceptedImageFile({ name: 'a.svg', type: 'image/svg+xml' })).toBe(false)

      const hugeImg: ImageFileLike = {
        name: 'huge.png',
        type: 'image/png',
        size: MAX_IMAGE_ATTACHMENT_BYTES + 1
      }
      const validated = validateImageAttachments([imgFromItem, hugeImg, pdfRejected])
      expect(validated.accepted.map((f) => f.name)).toEqual(['clip.png'])
      expect(validated.oversized.map((f) => f.name)).toEqual(['huge.png'])
      expect(validated.unsupported.map((f) => f.name)).toEqual(['spec.pdf'])
    })
  })

  describe('@file normalization, indentation-safe removal, and slash token preservation', () => {
    it('normalizes Windows backslashes and deduplicates @file references', () => {
      const text = '对比 @src\\renderer\\App.tsx 和 @src/renderer/App.tsx 以及 @docs\\Roadmap.md'
      expect(extractReferencedFiles(text)).toEqual(['src/renderer/App.tsx', 'docs/Roadmap.md'])
    })

    it('removes @file across / and \\ without stripping unrelated multi-line indentation', () => {
      const multiline = [
        '请检查以下缩进代码：',
        '    const x = 1',
        '  参考 @src\\core\\app.ts 与 @src/core/app.ts 的实现',
        '    return x'
      ].join('\n')

      const next = removeReferencedFileFromText(multiline, 'src/core/app.ts')
      expect(next).toContain('\n    const x = 1\n')
      expect(next).toContain('\n    return x')
      expect(next).toContain('\n  参考 与 的实现\n')
      expect(extractReferencedFiles(next)).toEqual([])
    })

    it('removes only the [start, end] slash token without wiping trailing draft text', () => {
      expect(removeSlashTokenFromText('/workflow 请帮我审查改动', 0, 9)).toBe('请帮我审查改动')
      expect(removeSlashTokenFromText('/compact', 0, 8)).toBe('')
      expect(removeSlashTokenFromText('   /readonly 检查这里', 3, 12)).toBe('检查这里')
    })
  })

  describe('prompt history seeding and multi-line ArrowUp/ArrowDown paging', () => {
    it('merges seeded user messages with local history, deduplicating consecutive repeats', () => {
      const merged = mergeSeededPromptHistory(
        ['第一问', '第二问', '第二问'],
        ['第二问', '第三问'],
        50
      )
      expect(merged).toEqual(['第一问', '第二问', '第三问'])
    })

    it('allows smooth consecutive ArrowUp/ArrowDown paging across multi-line entries and restores saved draft', () => {
      const history = ['第一条\n多行内容A', '第二条\n多行内容B\n第三行']

      // Start from empty input -> recall latest multi-line entry
      const step1 = resolveHistoryNavigation({
        direction: 'up',
        value: '',
        caret: 0,
        selectionEnd: 0,
        history,
        historyIdx: -1,
        savedDraft: '',
        browsingUnedited: false
      })
      expect(step1.handled).toBe(true)
      expect(step1.nextHistoryIdx).toBe(1)
      expect(step1.nextValue).toBe(history[1])
      expect(step1.nextBrowsingUnedited).toBe(true)

      // Immediately press ArrowUp again even though caret is at end of line 3 (unedited browse)
      const step2 = resolveHistoryNavigation({
        direction: 'up',
        value: step1.nextValue,
        caret: step1.nextCaret,
        selectionEnd: step1.nextCaret,
        history,
        historyIdx: step1.nextHistoryIdx,
        savedDraft: step1.nextSavedDraft,
        browsingUnedited: step1.nextBrowsingUnedited
      })
      expect(step2.handled).toBe(true)
      expect(step2.nextHistoryIdx).toBe(0)
      expect(step2.nextValue).toBe(history[0])

      // Step down back to index 1, then down again to restore saved draft
      const step3 = resolveHistoryNavigation({
        direction: 'down',
        value: step2.nextValue,
        caret: step2.nextCaret,
        selectionEnd: step2.nextCaret,
        history,
        historyIdx: step2.nextHistoryIdx,
        savedDraft: step2.nextSavedDraft,
        browsingUnedited: step2.nextBrowsingUnedited
      })
      expect(step3.nextHistoryIdx).toBe(1)

      const step4 = resolveHistoryNavigation({
        direction: 'down',
        value: step3.nextValue,
        caret: step3.nextCaret,
        selectionEnd: step3.nextCaret,
        history,
        historyIdx: step3.nextHistoryIdx,
        savedDraft: step3.nextSavedDraft,
        browsingUnedited: step3.nextBrowsingUnedited
      })
      expect(step4.handled).toBe(true)
      expect(step4.nextHistoryIdx).toBe(-1)
      expect(step4.nextValue).toBe('')
    })
  })

  describe('SwitchEngineModal custom model stability & HandoffDrawer navigation helpers', () => {
    it('keeps custom model input mounted when cleared until explicit <select> reset', () => {
      expect(resolveSwitchModelModeAfterInput('custom', '')).toBe('custom')
      expect(resolveSwitchModelModeAfterInput('custom', '   ')).toBe('custom')
      expect(resolveSwitchModelModeAfterInput('custom', 'gpt-5.4')).toBe('custom')
      expect(resolveSwitchModelModeAfterInput('default', 'o3-mini')).toBe('custom')
      expect(resolveSwitchModelModeAfterInput('default', '')).toBe('default')
    })

    it('resolves previous/next handoff documents circularly for HandoffDrawer header navigation', () => {
      const files = [{ fileName: '01-plan.md' }, { fileName: '02-review.md' }, { fileName: '03-fix.md' }]
      expect(resolveAdjacentHandoffFile(files, '01-plan.md', -1)).toEqual({
        currentIndex: 0,
        target: { fileName: '03-fix.md' }
      })
      expect(resolveAdjacentHandoffFile(files, '01-plan.md', 1)).toEqual({
        currentIndex: 0,
        target: { fileName: '02-review.md' }
      })
      expect(resolveAdjacentHandoffFile([files[0]], '01-plan.md', 1)).toEqual({
        currentIndex: 0,
        target: null
      })
    })
  })

  describe('P6.5 component & style structural guards', () => {
    const rendererRoot = path.resolve(__dirname, '../src/renderer')
    const readRenderer = (relPath: string): string =>
      fs.readFileSync(path.join(rendererRoot, relPath), 'utf8').replace(/\r\n/g, '\n')
    const composerSrc = readPromptComposerSource()
    const modelPickerSrc = readRenderer('components/ModelPickerPopover.tsx')
    const switchSrc = readRenderer('components/SwitchEngineModal.tsx')
    const drawerSrc = readRenderer('components/HandoffDrawer.tsx')
    const chatPaneSrc = readChatPaneSource()
    const stylesSrc = readRendererStyles()

    it('wires modalEscapeStack, IME guard, atRequestSeqRef, and viewport max-height in PromptComposer', () => {
      expect(composerSrc).toContain('pushModalEscape')
      expect(composerSrc).toContain('ModelPickerPopover')
      expect(modelPickerSrc).toContain('composingRef')
      expect(modelPickerSrc).toContain('onCompositionStart')
      expect(composerSrc).toContain('atRequestSeqRef')
      expect(composerSrc).toContain('stagingCount')
      expect(composerSrc).toContain('removeSlashTokenFromText')
      expect(composerSrc).toContain('resolveHistoryNavigation')
      expect(stylesSrc).toContain('max-height: min(380px, 52vh);')
    })

    it('wires SwitchEngineModal previewReqIdRef race guard, dirty-close confirm, Ctrl+Enter IME guard, and autoSend fallback', () => {
      expect(switchSrc).toContain('previewReqIdRef')
      expect(switchSrc).toContain('resolveSwitchModelModeAfterInput')
      expect(switchSrc).toContain('handleRequestClose')
      expect(switchSrc).toContain('promptComposingRef')
      expect(chatPaneSrc).toContain('restoreAttachments(sessionId, currentAttachments, previewSnapshot)')
      expect(chatPaneSrc).toContain('if (!ok) {\n        setPromptText(promptToRun, result.newSession.id)')
    })

    it('wires HandoffDrawer backdrop drag guard, focus trap, scroll reset, retry button, and prev/next navigation', () => {
      expect(drawerSrc).toContain('mouseDownOnBackdropRef')
      expect(drawerSrc).toContain('isElementVisibleForFocus')
      expect(drawerSrc).toContain('bodyRef.current.scrollTop = 0')
      expect(drawerSrc).toContain('resolveAdjacentHandoffFile')
      expect(drawerSrc).toContain('wf-drawer-nav')
    })
  })
})
