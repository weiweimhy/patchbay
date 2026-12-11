import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  appendFileReferencesToDraft,
  computeNextTurnModelSwitchState,
  formatLocalFileReference,
  formatMidTurnModelSwitchToast,
  MAX_IMAGE_ATTACHMENT_BYTES,
  partitionComposerIncomingFiles,
  validateImageAttachments,
  type ImageFileLike
} from '@renderer/utils/composerHelpers'
import {
  clearModalEscapeStack,
  pushModalEscape,
  triggerTopModalEscape
} from '@renderer/utils/modalEscapeStack'
import {
  getSettingsSectionClassName,
  resolveSettingsSearchSectionState,
  searchSettingsCatalog,
  shouldFocusSettingsSearchShortcut
} from '@renderer/utils/settingsHelpers'
import {
  resolveTerminalDisplayTitle,
  sanitizeTerminalOscTitle,
  TERMINAL_OSC_TITLE_MAX_LEN
} from '@renderer/utils/vcsUiHelpers'
import {
  CSV_PREVIEW_MAX_ROWS,
  isCsvPreviewFile,
  isMarkdownPreviewFile,
  loadMarkdownPreviewViewMode,
  parseCsvPreview,
  saveMarkdownPreviewViewMode,
  WORKBENCH_MARKDOWN_VIEW_MODE_STORAGE_KEY,
  type StorageLike
} from '@renderer/utils/workbenchHelpers'

function createMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>()
  return {
    store,
    getItem(key: string): string | null {
      return store.get(key) ?? null
    },
    setItem(key: string, value: string): void {
      store.set(key, value)
    },
    removeItem(key: string): void {
      store.delete(key)
    }
  }
}

const rendererRoot = path.resolve(__dirname, '../src/renderer')

afterEach(() => {
  clearModalEscapeStack()
})

describe('P8.5 Workbench Micro-Polish', () => {
  describe('1. Integrated Terminal OSC live title & priority resolution', () => {
    it('sanitizes control characters, ANSI sequences, whitespace, and truncates to 48 chars', () => {
      expect(sanitizeTerminalOscTitle('\u001b[32mnpm run dev\u0007\r\n  --port 5173\t')).toBe(
        'npm run dev --port 5173'
      )
      expect(sanitizeTerminalOscTitle('   \u0000\u001f\u007f  ')).toBe('')
      expect(sanitizeTerminalOscTitle(null)).toBe('')

      const longTitle = 'pnpm --filter @patchbay/desktop run dev --watch --verbose-output-logging'
      const truncated = sanitizeTerminalOscTitle(longTitle)
      expect(truncated.length).toBeLessThanOrEqual(TERMINAL_OSC_TITLE_MAX_LEN)
      expect(truncated.endsWith('…')).toBe(true)

      const fullBounded = sanitizeTerminalOscTitle(longTitle, 240)
      expect(fullBounded).toBe(longTitle)
    })

    it('enforces strict title priority: manual rename > OSC live title > default title, preserving full tooltip', () => {
      const longOsc = 'vite dev server running on http://localhost:5173/workspace/patchbay'
      const shortOsc = sanitizeTerminalOscTitle(longOsc)

      // 1. Default when neither manual nor OSC is set
      expect(
        resolveTerminalDisplayTitle({
          manualTitle: '',
          oscTitle: '',
          defaultTitle: '终端 1'
        })
      ).toEqual({
        displayTitle: '终端 1',
        fullTitle: '终端 1',
        source: 'default'
      })

      // 2. OSC takes precedence over default and keeps full title for tooltip
      expect(
        resolveTerminalDisplayTitle({
          manualTitle: undefined,
          oscTitle: shortOsc,
          oscFullTitle: longOsc,
          defaultTitle: '终端 1'
        })
      ).toEqual({
        displayTitle: shortOsc,
        fullTitle: longOsc,
        source: 'osc'
      })

      // 3. Manual rename strictly overrides live OSC title
      expect(
        resolveTerminalDisplayTitle({
          manualTitle: '  后端服务  ',
          oscTitle: shortOsc,
          oscFullTitle: longOsc,
          defaultTitle: '终端 1'
        })
      ).toEqual({
        displayTitle: '后端服务',
        fullTitle: '后端服务',
        source: 'manual'
      })
    })

    it('wires term.onTitleChange with disposable cleanup and OSC state pruning in TerminalPanel.tsx', () => {
      const src = fs.readFileSync(path.join(rendererRoot, 'components/TerminalPanel.tsx'), 'utf8')
      expect(src).toContain('term.onTitleChange(')
      expect(src).toContain('titleDisp.dispose()')
      expect(src).toContain('resolveTerminalDisplayTitle(')
      expect(src).toContain('sanitizeTerminalOscTitle(')
      expect(src).toContain('titleInfo.fullTitle')
    })
  })

  describe('2. SettingsModal Ctrl+F focus, layered Esc, and right-pane section filtering/highlighting', () => {
    it('matches Ctrl+F / Cmd+F strictly when SettingsModal is open and not recording or blocked', () => {
      const ctrlF = {
        key: 'f',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false
      }
      expect(shouldFocusSettingsSearchShortcut(ctrlF, { settingsOpen: true })).toBe(true)
      expect(
        shouldFocusSettingsSearchShortcut(
          { key: 'F', ctrlKey: false, metaKey: true, altKey: false, shiftKey: false },
          { settingsOpen: true }
        )
      ).toBe(true)
      expect(shouldFocusSettingsSearchShortcut(ctrlF, { settingsOpen: false })).toBe(false)
      expect(
        shouldFocusSettingsSearchShortcut(ctrlF, {
          settingsOpen: true,
          isRecordingShortcut: true
        })
      ).toBe(false)
      expect(
        shouldFocusSettingsSearchShortcut(ctrlF, {
          settingsOpen: true,
          hasNestedDialog: true
        })
      ).toBe(false)
      expect(
        shouldFocusSettingsSearchShortcut(
          { ...ctrlF, shiftKey: true },
          { settingsOpen: true }
        )
      ).toBe(false)
      expect(
        shouldFocusSettingsSearchShortcut(
          { ...ctrlF, isComposing: true },
          { settingsOpen: true }
        )
      ).toBe(false)
    })

    it('filters and highlights matching right-pane sections while surfacing cross-tab jumps', () => {
      const fontHits = searchSettingsCatalog('字号')
      expect(fontHits.length).toBeGreaterThanOrEqual(2)

      // Active tab 'general' has section-appearance hit; other sections on 'general' are filtered out
      const generalState = resolveSettingsSearchSectionState(fontHits, 'general', '字号')
      expect(generalState.isFiltering).toBe(true)
      expect(generalState.hasMatchInActiveTab).toBe(true)
      expect(generalState.matchedSectionIdsInActiveTab.has('section-appearance')).toBe(true)
      expect(generalState.otherTabMatches.some((e) => e.tab === 'workbench')).toBe(true)

      expect(getSettingsSectionClassName('section-appearance', null, generalState)).toBe(
        'settings-section-block is-search-match'
      )
      expect(getSettingsSectionClassName('section-desktop-guard', null, generalState)).toBe(
        'settings-section-block is-search-filtered-out'
      )
      expect(
        getSettingsSectionClassName('section-appearance', 'section-appearance', generalState)
      ).toBe('settings-section-block is-highlighted is-search-match')

      // Active tab 'remote' has no '字号' hit; sections remain visible while cross-tab jump pills appear
      const remoteState = resolveSettingsSearchSectionState(fontHits, 'remote', '字号')
      expect(remoteState.hasMatchInActiveTab).toBe(false)
      expect(remoteState.otherTabMatches.length).toBe(fontHits.length)
      expect(getSettingsSectionClassName('section-remote', null, remoteState)).toBe(
        'settings-section-block'
      )
    })

    it('coordinates Esc with modalEscapeStack so first Esc clears search and second Esc closes modal', () => {
      const events: string[] = []
      let query = '审批'

      const popModal = pushModalEscape(() => {
        events.push('close-modal')
      })
      let popSearch: (() => void) | null = pushModalEscape(() => {
        events.push('clear-search')
        query = ''
        popSearch?.()
        popSearch = null
      })

      expect(triggerTopModalEscape()).toBe(true)
      expect(query).toBe('')
      expect(events).toEqual(['clear-search'])

      expect(triggerTopModalEscape()).toBe(true)
      expect(events).toEqual(['clear-search', 'close-modal'])

      popModal()
    })

    it('wires Ctrl+F, layered Esc, right-pane filter banner, remote fieldset guard & dirty check in SettingsModal.tsx', () => {
      const src = fs.readFileSync(path.join(rendererRoot, 'components/SettingsModal.tsx'), 'utf8')
      const draftCtxSrc = fs.readFileSync(
        path.join(rendererRoot, 'components/settings/SettingsDraftContext.tsx'),
        'utf8'
      )
      const generalTabSrc = fs.readFileSync(
        path.join(rendererRoot, 'components/settings/GeneralSettingsTab.tsx'),
        'utf8'
      )
      expect(src).toContain('shouldFocusSettingsSearchShortcut(')
      expect(src).toContain('resolveSettingsSearchSectionState(')
      expect(src).toContain('getSettingsSectionClassName(')
      expect(src).toContain('settings-search-banner')
      expect(generalTabSrc).toContain('disabled={isReadOnlyRemote}')
      expect(draftCtxSrc).toContain('hasAnyDirty && !isReadOnlyRemote')
    })
  })

  describe('3. Oversized non-image local files degrade to path references while preserving 20MB image limit', () => {
    it('formats workspace files as @relPath and outside/whitespace files as [Attached file: name at absPath]', () => {
      // Inside Windows project root (case-insensitive drive match, backslash normalization)
      expect(
        formatLocalFileReference(
          'd:\\repos\\patchbay\\logs\\server-dump.log',
          'server-dump.log',
          'D:\\repos\\patchbay'
        )
      ).toEqual({
        referenceText: '@logs/server-dump.log',
        relPath: 'logs/server-dump.log',
        isInsideProject: true
      })

      // Sibling folder prefix must NOT falsely match project root
      expect(
        formatLocalFileReference(
          'D:\\repos\\patchbay-backup\\big.csv',
          'big.csv',
          'D:\\repos\\patchbay'
        )
      ).toEqual({
        referenceText: '[Attached file: big.csv at D:\\repos\\patchbay-backup\\big.csv]',
        relPath: null,
        isInsideProject: false
      })

      // Path containing spaces falls back to bracketed portable reference so @-parser never splits it
      expect(
        formatLocalFileReference(
          'D:\\repos\\patchbay\\docs\\my spec file.pdf',
          'my spec file.pdf',
          'D:\\repos\\patchbay'
        )
      ).toEqual({
        referenceText: '[Attached file: my spec file.pdf at D:\\repos\\patchbay\\docs\\my spec file.pdf]',
        relPath: 'docs/my spec file.pdf',
        isInsideProject: true
      })
    })

    it('appends deduplicated path references cleanly to existing draft text', () => {
      expect(appendFileReferencesToDraft('', ['@logs/app.log'])).toBe('@logs/app.log ')
      expect(appendFileReferencesToDraft('请分析', ['@logs/app.log'])).toBe('请分析 @logs/app.log ')
      // Existing reference is not duplicated
      expect(appendFileReferencesToDraft('请分析 @logs/app.log ', ['@logs/app.log', '@src/a.ts'])).toBe(
        '请分析 @logs/app.log @src/a.ts '
      )
    })

    it('degrades oversized non-image files to path references while keeping 20MB raster image limit intact', () => {
      expect(MAX_IMAGE_ATTACHMENT_BYTES).toBe(20 * 1024 * 1024)

      interface LocalMockFile extends ImageFileLike {
        localPath?: string
      }

      const normalPng: LocalMockFile = {
        name: 'shot.png',
        type: 'image/png',
        size: 1024 * 1024,
        localPath: 'D:\\repos\\patchbay\\shot.png'
      }
      const hugePng: LocalMockFile = {
        name: 'huge.png',
        type: 'image/png',
        size: MAX_IMAGE_ATTACHMENT_BYTES + 1,
        localPath: 'D:\\repos\\patchbay\\huge.png'
      }
      const hugeLogInside: LocalMockFile = {
        name: 'trace.log',
        type: 'text/plain',
        size: 65 * 1024 * 1024,
        localPath: 'D:\\repos\\patchbay\\logs\\trace.log'
      }
      const externalCsv: LocalMockFile = {
        name: 'metrics.csv',
        type: 'text/csv',
        size: 30 * 1024 * 1024,
        localPath: 'C:\\Users\\dev\\Downloads\\metrics.csv'
      }
      const webOnlyPdf: LocalMockFile = {
        name: 'remote.pdf',
        type: 'application/pdf',
        size: 5 * 1024 * 1024
      }

      const result = partitionComposerIncomingFiles(
        [normalPng, hugePng, hugeLogInside, externalCsv, webOnlyPdf],
        {
          projectRootPath: 'D:\\repos\\patchbay',
          getPathForFile: (f) => f.localPath ?? ''
        }
      )

      // Raster image rules untouched: <= 20MB accepted, > 20MB stays oversized (NOT degraded)
      expect(result.imageFiles.map((f) => f.name)).toEqual(['shot.png'])
      expect(result.oversizedImages.map((f) => f.name)).toEqual(['huge.png'])
      expect(validateImageAttachments([normalPng, hugePng]).oversized.map((f) => f.name)).toEqual([
        'huge.png'
      ])

      // Non-image files (including 65MB & 30MB oversized files) degrade cleanly to path references
      expect(result.fileReferences).toHaveLength(2)
      expect(result.fileReferences[0]).toMatchObject({
        referenceText: '@logs/trace.log',
        isInsideProject: true,
        isOversized: true
      })
      expect(result.fileReferences[1]).toMatchObject({
        referenceText: '[Attached file: metrics.csv at C:\\Users\\dev\\Downloads\\metrics.csv]',
        isInsideProject: false,
        isOversized: true
      })

      // Non-image without local path (remote browser) reported separately
      expect(result.unresolvedNonImages.map((f) => f.name)).toEqual(['remote.pdf'])
    })

    it('wires getLocalPathForFile & non-image picker/drop handling in PromptComposer & useSessionComposer', () => {
      const composerSrc = fs.readFileSync(
        path.join(rendererRoot, 'components/PromptComposer.tsx'),
        'utf8'
      )
      const hookSrc = fs.readFileSync(
        path.join(rendererRoot, 'hooks/useSessionComposer.ts'),
        'utf8'
      )
      expect(composerSrc).toContain('partitionComposerIncomingFiles(')
      expect(composerSrc).toContain('getLocalPathForFile')
      expect(composerSrc).not.toContain('accept="image/*"')
      expect(hookSrc).toContain('stageLocalFiles')
      expect(hookSrc).toContain('MAX_IMAGE_ATTACHMENT_BYTES')
    })
  })

  describe('4. Mid-turn model switch notification & next-turn badge state', () => {
    it('tracks pending next-turn model while streaming and clears when reverting or idle', () => {
      // Idle switch -> no pending badge, no mid-turn toast
      expect(
        computeNextTurnModelSwitchState({
          isSending: false,
          currentModel: 'gpt-5.3-codex',
          nextModel: 'gpt-5.4'
        })
      ).toEqual({
        changed: true,
        pending: null,
        shouldNotifyNextTurn: false
      })

      // Selecting the already active model -> no-op
      expect(
        computeNextTurnModelSwitchState({
          isSending: true,
          currentModel: 'gpt-5.3-codex',
          nextModel: 'gpt-5.3-codex'
        })
      ).toEqual({
        changed: false,
        pending: null,
        shouldNotifyNextTurn: false
      })

      // Mid-turn switch A -> B
      const step1 = computeNextTurnModelSwitchState({
        isSending: true,
        currentModel: 'gpt-5.3-codex',
        nextModel: 'gpt-5.4'
      })
      expect(step1).toEqual({
        changed: true,
        pending: { runningModel: 'gpt-5.3-codex', nextModel: 'gpt-5.4' },
        shouldNotifyNextTurn: true
      })

      // Mid-turn switch B -> C preserves original runningModel A
      const step2 = computeNextTurnModelSwitchState({
        isSending: true,
        currentModel: 'gpt-5.4',
        nextModel: 'gpt-6.2',
        existingPending: step1.pending
      })
      expect(step2).toEqual({
        changed: true,
        pending: { runningModel: 'gpt-5.3-codex', nextModel: 'gpt-6.2' },
        shouldNotifyNextTurn: true
      })

      // Mid-turn switch C -> A (back to running model) clears pending badge
      const step3 = computeNextTurnModelSwitchState({
        isSending: true,
        currentModel: 'gpt-6.2',
        nextModel: 'gpt-5.3-codex',
        existingPending: step2.pending
      })
      expect(step3).toEqual({
        changed: true,
        pending: null,
        shouldNotifyNextTurn: false
      })

      expect(formatMidTurnModelSwitchToast('GPT-5.4')).toBe(
        '已切换模型，将在下一回合生效（GPT-5.4）'
      )
      expect(formatMidTurnModelSwitchToast(null)).toBe('已切换模型，将在下一回合生效')
    })

    it('wires mid-turn Toast and toolbar next-turn badge in ChatPane & PromptComposer', () => {
      const chatSrc = fs.readFileSync(path.join(rendererRoot, 'components/ChatPane.tsx'), 'utf8')
      const composerSrc = fs.readFileSync(
        path.join(rendererRoot, 'components/PromptComposer.tsx'),
        'utf8'
      )
      expect(chatSrc).toContain('computeNextTurnModelSwitchState(')
      expect(chatSrc).toContain('formatMidTurnModelSwitchToast(')
      expect(chatSrc).toContain('modelPendingNextTurn={activeModelPendingNextTurn}')
      expect(composerSrc).toContain('composer-model-next-turn-badge')
      expect(composerSrc).toContain('下回合生效')
    })
  })

  describe('5. RightWorkbench read-only CSV 500-row table & Markdown view preference memory', () => {
    it('detects CSV and Markdown preview files accurately', () => {
      expect(isCsvPreviewFile('data/metrics.csv')).toBe(true)
      expect(isCsvPreviewFile('DATA/REPORT.CSV')).toBe(true)
      expect(isCsvPreviewFile('data/metrics.tsv')).toBe(false)

      expect(isMarkdownPreviewFile('README.md')).toBe(true)
      expect(isMarkdownPreviewFile('docs/guide.MDX')).toBe(true)
      expect(isMarkdownPreviewFile('notes/spec.markdown')).toBe(true)
      expect(isMarkdownPreviewFile('src/app.ts')).toBe(false)
    })

    it('parses RFC4180 CSV with BOM, quoted commas, escaped quotes, embedded newlines, and CRLF', () => {
      const raw =
        '\uFEFFname,note,score\r\n' +
        '"Alice, Bob","She said ""hello""",98\r\n' +
        '"Multi\r\nLine","a,b,c",\r\n' +
        'Plain,ok,100,extraCol\r\n'

      const parsed = parseCsvPreview(raw)
      expect(parsed.headers).toEqual(['name', 'note', 'score'])
      expect(parsed.columnCount).toBe(4)
      expect(parsed.totalDataRows).toBe(3)
      expect(parsed.truncated).toBe(false)
      expect(parsed.omittedRowCount).toBe(0)
      expect(parsed.rows).toEqual([
        ['Alice, Bob', 'She said "hello"', '98'],
        ['Multi\r\nLine', 'a,b,c', ''],
        ['Plain', 'ok', '100', 'extraCol']
      ])

      // Empty and header-only inputs
      expect(parseCsvPreview('')).toMatchObject({
        headers: [],
        rows: [],
        columnCount: 0,
        totalDataRows: 0,
        truncated: false
      })
      expect(parseCsvPreview('colA,colB\n')).toMatchObject({
        headers: ['colA', 'colB'],
        rows: [],
        columnCount: 2,
        totalDataRows: 0,
        truncated: false
      })
    })

    it('enforces 500-row hard cap per page with accurate pagination and truncation metadata', () => {
      expect(CSV_PREVIEW_MAX_ROWS).toBe(500)
      const lines = ['id,value']
      for (let i = 1; i <= 620; i++) {
        lines.push(`${i},row-${i}`)
      }
      const csvText = lines.join('\n') + '\n'

      const page1 = parseCsvPreview(csvText)
      expect(page1.headers).toEqual(['id', 'value'])
      expect(page1.totalDataRows).toBe(620)
      expect(page1.rows).toHaveLength(500)
      expect(page1.rows[0]).toEqual(['1', 'row-1'])
      expect(page1.rows[499]).toEqual(['500', 'row-500'])
      expect(page1.page).toBe(1)
      expect(page1.totalPages).toBe(2)
      expect(page1.truncated).toBe(true)
      expect(page1.omittedRowCount).toBe(120)

      const page2 = parseCsvPreview(csvText, { page: 2 })
      expect(page2.rows).toHaveLength(120)
      expect(page2.rows[0]).toEqual(['501', 'row-501'])
      expect(page2.rows[119]).toEqual(['620', 'row-620'])
      expect(page2.page).toBe(2)
      expect(page2.totalPages).toBe(2)
      expect(page2.truncated).toBe(true)

      // Out-of-bounds page clamps safely to last valid page
      const clamped = parseCsvPreview(csvText, { page: 99 })
      expect(clamped.page).toBe(2)
      expect(clamped.rows).toHaveLength(120)
    })

    it('persists and restores Markdown preview/source preference cleanly across files', () => {
      const storage = createMemoryStorage()
      expect(loadMarkdownPreviewViewMode(storage)).toBe('rendered')
      expect(loadMarkdownPreviewViewMode(null)).toBe('rendered')

      saveMarkdownPreviewViewMode(storage, 'source')
      expect(storage.store.get(WORKBENCH_MARKDOWN_VIEW_MODE_STORAGE_KEY)).toBe('source')
      expect(loadMarkdownPreviewViewMode(storage)).toBe('source')

      saveMarkdownPreviewViewMode(storage, 'rendered')
      expect(loadMarkdownPreviewViewMode(storage)).toBe('rendered')

      // Invalid persisted value falls back safely to rendered
      storage.setItem(WORKBENCH_MARKDOWN_VIEW_MODE_STORAGE_KEY, 'corrupted')
      expect(loadMarkdownPreviewViewMode(storage)).toBe('rendered')
    })

    it('wires read-only CSV table & safeMarkdown preview in ReadOnlyCodePreview.tsx without introducing editing', () => {
      const src = fs.readFileSync(
        path.join(rendererRoot, 'components/workbench/ReadOnlyCodePreview.tsx'),
        'utf8'
      )
      expect(src).toContain('parseCsvPreview(')
      expect(src).toContain('CSV_PREVIEW_MAX_ROWS')
      expect(src).toContain('renderSafeMarkdownHtml(')
      expect(src).toContain('loadMarkdownPreviewViewMode(')
      expect(src).toContain('saveMarkdownPreviewViewMode(')
      expect(src).toContain('preview-csv-table')
      expect(src).toContain('preview-markdown-body')
      expect(src).not.toContain('contentEditable')
    })
  })
})
