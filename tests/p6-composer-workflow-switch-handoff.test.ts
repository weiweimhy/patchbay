import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { WorkflowRunState, WorkflowStepRunState } from '@shared/events'
import type { HandoffFileContent, StagedAttachment } from '@shared/types'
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
import {
  computeRetryResetImpact,
  truncateWorkflowTaskSummary
} from '@renderer/utils/workflowEventReducer'
import { createWorkflowStore } from '@renderer/utils/workflowStoreFactory'

function makeAttachment(id: string, fileName = `${id}.png`, size = 1024): StagedAttachment {
  return {
    id,
    fileName,
    mimeType: 'image/png',
    absPath: `/tmp/${fileName}`,
    size
  }
}

function makeStep(
  stepId: string,
  status: WorkflowStepRunState['status']
): WorkflowStepRunState {
  return {
    stepId,
    name: `Step ${stepId}`,
    engine: 'agy',
    executor: 'adapter',
    mode: 'approve-edits',
    parallelGroup: null,
    status,
    startedAt: status === 'pending' ? null : 1000,
    completedAt: status === 'completed' ? 2000 : null,
    durationMs: status === 'completed' ? 1000 : null,
    outputFileName: null,
    warnings: []
  }
}

function makeRun(runId: string, sessionId = 'sess-1'): WorkflowRunState {
  return {
    runId,
    sessionId,
    projectId: 'proj-1',
    templateId: 'tpl-1',
    templateName: 'Plan & Review',
    taskPrompt: 'Implement P6.5 workflow isolation',
    status: 'completed',
    startedAt: 1000,
    completedAt: 3000,
    steps: [makeStep('s1', 'completed'), makeStep('s2', 'completed')]
  }
}

describe('P6.5 PromptComposer, WorkflowCanvas, SwitchEngineModal & HandoffDrawer integrity', () => {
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

  describe('workflowStoreFactory session isolation, error surfacing & HandoffDrawer stale-clear', () => {
    it('isolates launcher form per session, defaults launcherCollapsed when runs exist, and surfaces template/load errors', async () => {
      const listTemplatesMock = vi.fn().mockRejectedValueOnce(new Error('yaml/json syntax broken'))
      const listRunsMock = vi
        .fn()
        .mockResolvedValueOnce([makeRun('run-1', 'sess-1')])
        .mockRejectedValueOnce(new Error('db read timeout'))
      const listHandoffsMock = vi.fn().mockResolvedValue([])

      const store = createWorkflowStore({
        transport: {
          listWorkflowTemplates: listTemplatesMock,
          reloadWorkflowTemplates: vi.fn().mockResolvedValue([]),
          listWorkflowRuns: listRunsMock,
          listSessionHandoffs: listHandoffsMock,
          readSessionHandoff: vi.fn().mockRejectedValue(new Error('unused')),
          startWorkflow: vi.fn().mockResolvedValue(makeRun('run-2', 'sess-1')),
          retryWorkflowStep: vi.fn().mockResolvedValue(makeRun('run-1', 'sess-1')),
          abortWorkflow: vi.fn().mockResolvedValue(makeRun('run-1', 'sess-1'))
        },
        refreshWorkspace: vi.fn().mockResolvedValue(undefined),
        loadChatSession: vi.fn().mockResolvedValue(undefined)
      })

      // Session form isolation
      store.getState().setSessionTaskPrompt('sess-1', 'Task A')
      store.getState().setSessionTaskPrompt('sess-2', 'Task B')
      store.getState().setSessionSelectedTemplateId('sess-1', 'tpl-a')
      store.getState().setSessionSelectedTemplateId('sess-2', 'tpl-b')
      expect(store.getState().taskPromptBySession['sess-1']).toBe('Task A')
      expect(store.getState().taskPromptBySession['sess-2']).toBe('Task B')
      expect(store.getState().selectedTemplateIdBySession['sess-1']).toBe('tpl-a')
      expect(store.getState().selectedTemplateIdBySession['sess-2']).toBe('tpl-b')

      // Template load error is captured and clearable
      await store.getState().loadTemplates(false)
      expect(store.getState().templatesError).toContain('yaml/json syntax broken')
      store.getState().clearTemplatesError()
      expect(store.getState().templatesError).toBeNull()

      // Existing historical runs default launcherCollapsedBySession[sess-1] to true
      await store.getState().loadSessionWorkflows('sess-1')
      expect(store.getState().launcherCollapsedBySession['sess-1']).toBe(true)

      // Session workflow load failure records actionErrorBySession instead of throwing unhandled
      await store.getState().loadSessionWorkflows('sess-2')
      expect(store.getState().actionErrorBySession['sess-2']).toContain('db read timeout')
    })

    it('clears previous drawerHandoff immediately on switch, ignores stale responses, and retains drawerTarget for retry on error', async () => {
      let resolveDocA!: (v: HandoffFileContent) => void
      let resolveDocB!: (v: HandoffFileContent) => void
      let rejectDocC!: (err: Error) => void

      const readMock = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<HandoffFileContent>((resolve) => {
              resolveDocA = resolve
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise<HandoffFileContent>((resolve) => {
              resolveDocB = resolve
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise<HandoffFileContent>((_resolve, reject) => {
              rejectDocC = reject
            })
        )

      const store = createWorkflowStore({
        transport: {
          listWorkflowTemplates: vi.fn().mockResolvedValue([]),
          reloadWorkflowTemplates: vi.fn().mockResolvedValue([]),
          listWorkflowRuns: vi.fn().mockResolvedValue([]),
          listSessionHandoffs: vi.fn().mockResolvedValue([]),
          readSessionHandoff: readMock,
          startWorkflow: vi.fn().mockResolvedValue(makeRun('run-1')),
          retryWorkflowStep: vi.fn().mockResolvedValue(makeRun('run-1')),
          abortWorkflow: vi.fn().mockResolvedValue(makeRun('run-1'))
        },
        refreshWorkspace: vi.fn().mockResolvedValue(undefined),
        loadChatSession: vi.fn().mockResolvedValue(undefined)
      })

      const pA = store.getState().openHandoffDrawer('sess-1', 'doc-a.md')
      resolveDocA({
        sessionId: 'sess-1',
        fileName: 'doc-a.md',
        filePath: '/tmp/doc-a.md',
        size: 10,
        updatedAt: 1000,
        content: '# Doc A'
      })
      await pA
      expect(store.getState().drawerHandoff?.fileName).toBe('doc-a.md')

      // Switching to doc-b must immediately clear doc-a so user never copies stale content
      const pB = store.getState().openHandoffDrawer('sess-1', 'doc-b.md')
      expect(store.getState().drawerHandoff).toBeNull()
      expect(store.getState().drawerTarget).toEqual({ sessionId: 'sess-1', fileName: 'doc-b.md' })
      expect(store.getState().drawerLoading).toBe(true)

      // Switching again to doc-c before doc-b resolves makes doc-b stale
      const pC = store.getState().openHandoffDrawer('sess-1', 'doc-c.md')
      resolveDocB({
        sessionId: 'sess-1',
        fileName: 'doc-b.md',
        filePath: '/tmp/doc-b.md',
        size: 20,
        updatedAt: 2000,
        content: '# Doc B'
      })
      await pB
      expect(store.getState().drawerHandoff).toBeNull()
      expect(store.getState().drawerTarget).toEqual({ sessionId: 'sess-1', fileName: 'doc-c.md' })

      // Failure keeps drawerHandoff null and retains drawerTarget for retry button
      rejectDocC(new Error('ENOENT missing handoff'))
      await pC
      expect(store.getState().drawerHandoff).toBeNull()
      expect(store.getState().drawerError).toContain('ENOENT')
      expect(store.getState().drawerTarget).toEqual({ sessionId: 'sess-1', fileName: 'doc-c.md' })
    })

    it('computes retry reset impact accurately and truncates workflow run task prompt summaries', () => {
      const steps: WorkflowStepRunState[] = [
        makeStep('s1', 'completed'),
        makeStep('s2', 'completed'),
        makeStep('s3', 'failed'),
        makeStep('s4', 'pending')
      ]
      expect(computeRetryResetImpact(steps, 's1')).toEqual({
        needsConfirm: true,
        targetCompleted: true,
        downstreamResetCount: 2
      })
      expect(computeRetryResetImpact(steps, 's3')).toEqual({
        needsConfirm: false,
        targetCompleted: false,
        downstreamResetCount: 0
      })

      expect(truncateWorkflowTaskSummary('  修复   多行\n任务标题超长测试字符串一二三四五六七八九十  ', 12)).toBe(
        '修复 多行 任务标题超…'
      )
    })
  })

  describe('P6.5 component & style structural guards', () => {
    const rendererRoot = path.resolve(__dirname, '../src/renderer')
    const composerSrc = fs.readFileSync(path.join(rendererRoot, 'components/PromptComposer.tsx'), 'utf8')
    const modelPickerSrc = fs.readFileSync(
      path.join(rendererRoot, 'components/ModelPickerPopover.tsx'),
      'utf8'
    )
    const workflowSrc = fs.readFileSync(path.join(rendererRoot, 'components/WorkflowCanvas.tsx'), 'utf8')
    const switchSrc = fs.readFileSync(path.join(rendererRoot, 'components/SwitchEngineModal.tsx'), 'utf8')
    const drawerSrc = fs.readFileSync(path.join(rendererRoot, 'components/HandoffDrawer.tsx'), 'utf8')
    const chatPaneSrc = fs.readFileSync(path.join(rendererRoot, 'components/ChatPane.tsx'), 'utf8')
    const stylesSrc = fs.readFileSync(path.join(rendererRoot, 'styles.css'), 'utf8')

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

    it('wires live duration child component, step error copy, preview expand, and retry confirm in WorkflowCanvas', () => {
      expect(workflowSrc).toContain('const LiveDurationText:')
      expect(workflowSrc).toContain('confirmAction(')
      expect(workflowSrc).toContain('copyToClipboard(')
      expect(workflowSrc).toContain('wf-step-preview-toggle')
      expect(workflowSrc).toContain('cachedReadTokens')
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
