import fs from 'node:fs'
import path from 'node:path'
import React from 'react'
import { describe, expect, it, vi } from 'vitest'
import {
  Compartment,
  EditorSelection,
  EditorState,
  type AnnotationType,
  type Extension
} from '@codemirror/state'
import { DEFAULT_SHORTCUT_SETTINGS } from '@shared/shortcuts'
import type {
  FileContentResult,
  FileEditBlockReason,
  WriteProjectFileResult
} from '@shared/types'
import {
  loadMarkdownPreviewViewMode,
  saveMarkdownPreviewViewMode,
  shouldTriggerDiffUndoShortcut,
  type CsvPreviewViewMode,
  type DiffUndoShortcutInput,
  type MarkdownPreviewViewMode,
  type StorageLike
} from '@renderer/utils/workbenchHelpers'
import type { ConfirmActionOptions } from '@renderer/utils/uiPrimitiveStores'

const repoRoot = path.resolve(__dirname, '..')

const { renderToStaticMarkup } = await vi.importActual<{
  renderToStaticMarkup(element: unknown): string
}>('react-dom/server')

interface QuickEditCapability {
  visible: boolean
  allowed: boolean
  disabledReason: string | null
}

interface QuickEditViewFlagsInput {
  isEditing: boolean
  isCsvFile: boolean
  csvViewMode: CsvPreviewViewMode
  isMarkdownFile: boolean
  markdownViewMode: MarkdownPreviewViewMode
  isSvgPreviewFile: boolean
  hasSvgImagePreview: boolean
  svgViewMode: 'preview' | 'source'
}

interface QuickEditViewFlags {
  isShowingCsvTable: boolean
  isShowingMarkdownPreview: boolean
  isShowingSvgPreview: boolean
  isSourceView: boolean
  viewSwitchLocked: boolean
  effectiveCsvViewMode: CsvPreviewViewMode
  effectiveMarkdownViewMode: MarkdownPreviewViewMode
  effectiveSvgViewMode: 'preview' | 'source'
}

interface QuickEditShortcutInput {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
  repeat?: boolean
  isComposing?: boolean
  keyCode?: number
  defaultPrevented?: boolean
  hasBlockingModalForCommand: boolean
  hasBlockingModalForEscape: boolean
  inPreviewRoot: boolean
  isSourceView: boolean
  isEditing: boolean
  findOpen: boolean
}

interface QuickEditDraftLike {
  scopeKey: string
  projectId: string
  worktreePath: string | null
  canonicalWorktreePath: string
  relPath: string
  tabId: string
  baseText: string
  baseSha256: string
  encoding: string
  eolKind: string
  mtimeMs: number
  text: string
  dirty: boolean
  revision: number
  savingRevision: number | null
  status: 'clean' | 'dirty' | 'saving' | 'conflict' | 'error'
  externalDiskChanged: boolean
  externalDiskSha256: string | null
  orphanedWorktree: boolean
  errorCode: string | null
  errorMessage: string | null
  openedAt: number
  updatedAt: number
}

const previewMod = await vi.importActual<{
  buildQuickEditModeExtensions: (
    editing: boolean,
    onDocChanged?: (nextText: string) => void
  ) => Extension
  quickEditSyncAnnotation: AnnotationType<boolean>
}>('../src/renderer/components/workbench/ReadOnlyCodePreview')

const toolbarMod = await vi.importActual<{
  QuickEditHeaderControls: React.FC<Record<string, unknown>>
  QuickEditStatusBanners: React.FC<Record<string, unknown>>
}>('../src/renderer/components/workbench/QuickEditToolbar')

const controllerMod = await vi.importActual<{
  buildQuickEditDiscardConfirmOptions: (
    relPath: string,
    opts?: { actionLabel?: 'exit' | 'reload' }
  ) => ConfirmActionOptions
  formatQuickEditBlockReason: (reason?: FileEditBlockReason | null) => string
  formatQuickEditWriteError: (result: Extract<WriteProjectFileResult, { ok: false }>) => string
  resolveQuickEditCapability: (input: {
    isDetachedWindow?: boolean
    isRemote?: boolean
    isExternal?: boolean
    file: Pick<FileContentResult, 'editability' | 'sha256' | 'isBinary' | 'truncated' | 'isExternal'>
  }) => QuickEditCapability
  resolveQuickEditShortcutAction: (
    input: QuickEditShortcutInput
  ) => 'save' | 'find' | 'goto' | 'exit-edit' | null
  resolveQuickEditViewFlags: (input: QuickEditViewFlagsInput) => QuickEditViewFlags
}>('../src/renderer/components/workbench/useQuickEditController')

const tabBarMod = await vi.importActual<{
  WorkbenchDocTabBar: React.FC<Record<string, unknown>>
}>('../src/renderer/components/workbench/WorkbenchTabBar')

const draftsMod = await vi.importActual<{
  enterQuickEditDraft: (
    drafts: Readonly<Record<string, QuickEditDraftLike>>,
    input: {
      projectId: string
      worktreePath?: string | null
      relPath: string
      tabId?: string
      file: FileContentResult
      now?: number
    }
  ) => { drafts: Record<string, QuickEditDraftLike>; draft: QuickEditDraftLike | null }
  makePreviewTabId: (relPath: string, worktreePath?: string | null, isExternal?: boolean) => string
  ORPHANED_WORKTREE_ERROR_MESSAGE: string
  updateQuickEditDraftText: (
    drafts: Readonly<Record<string, QuickEditDraftLike>>,
    scopeKey: string,
    nextText: string,
    now?: number
  ) => Record<string, QuickEditDraftLike>
}>('../src/renderer/stores/quickEditDrafts')

const { buildQuickEditModeExtensions, quickEditSyncAnnotation } = previewMod
const { QuickEditHeaderControls, QuickEditStatusBanners } = toolbarMod
const {
  buildQuickEditDiscardConfirmOptions,
  formatQuickEditBlockReason,
  formatQuickEditWriteError,
  resolveQuickEditCapability,
  resolveQuickEditShortcutAction,
  resolveQuickEditViewFlags
} = controllerMod
const { WorkbenchDocTabBar } = tabBarMod
const {
  enterQuickEditDraft,
  makePreviewTabId,
  ORPHANED_WORKTREE_ERROR_MESSAGE,
  updateQuickEditDraftText
} = draftsMod

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf8')
}

function makeMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>()
  return {
    store,
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => {
      store.set(k, v)
    },
    removeItem: (k) => {
      store.delete(k)
    }
  }
}

function makeEditableFile(
  relPath: string,
  content: string,
  overrides?: Partial<FileContentResult>
): FileContentResult {
  return {
    relPath,
    absPath: `D:\\repo\\${relPath.replace(/\//g, '\\')}`,
    content,
    encoding: 'utf-8',
    lineEnding: content.includes('\r\n') ? 'CRLF' : 'LF',
    eolKind: content.includes('\r\n') ? 'CRLF' : content.includes('\n') ? 'LF' : 'none',
    sha256: 'a'.repeat(64),
    editability: { allowed: true },
    isBinary: false,
    truncated: false,
    lineCount: content ? content.split(/\r?\n/).length : 0,
    mtimeMs: 1000,
    ...overrides
  }
}

function makeDraft(overrides?: Partial<QuickEditDraftLike>): QuickEditDraftLike {
  const file = makeEditableFile('src/app.ts', 'const a = 1\n')
  const { draft } = enterQuickEditDraft(
    {},
    { projectId: 'p1', worktreePath: null, relPath: 'src/app.ts', file, now: 100 }
  )
  return {
    ...draft!,
    ...overrides
  }
}

describe('P14.4 Quick Edit UI, CM6 Compartment switching, special-format round-trip & keyboard isolation', () => {
  describe('Capability & G-P14-03 read-only gating', () => {
    it('allows editing for eligible local main-window project files and hides entry in Detached/Remote/External', () => {
      const file = makeEditableFile('src/index.ts', 'export const x = 1\n')

      expect(
        resolveQuickEditCapability({
          isDetachedWindow: false,
          isRemote: false,
          isExternal: false,
          file
        })
      ).toEqual({ visible: true, allowed: true, disabledReason: null })

      // G-P14-03: Detached secondary window must hide/disable edit entry
      expect(
        resolveQuickEditCapability({
          isDetachedWindow: true,
          isRemote: false,
          isExternal: false,
          file
        })
      ).toMatchObject({ visible: false, allowed: false })

      // G-P14-03: Remote client must hide/disable edit entry
      expect(
        resolveQuickEditCapability({
          isDetachedWindow: false,
          isRemote: true,
          isExternal: false,
          file
        })
      ).toMatchObject({ visible: false, allowed: false })

      // External local files are strictly read-only
      expect(
        resolveQuickEditCapability({
          isDetachedWindow: false,
          isRemote: false,
          isExternal: true,
          file: { ...file, isExternal: true }
        })
      ).toMatchObject({ visible: false, allowed: false })
    })

    it('exposes visible disabled button with distinct Chinese tooltips for all 12 FileEditBlockReason values', () => {
      const allReasons: FileEditBlockReason[] = [
        'external',
        'outside-project',
        'sensitive',
        'symlink',
        'hardlink',
        'not-regular-file',
        'binary',
        'truncated',
        'too-large',
        'unsupported-encoding',
        'mixed-eol',
        'read-only'
      ]
      const messages = new Set<string>()
      for (const reason of allReasons) {
        const msg = formatQuickEditBlockReason(reason)
        expect(msg.length).toBeGreaterThan(4)
        messages.add(msg)

        const cap = resolveQuickEditCapability({
          isDetachedWindow: false,
          isRemote: false,
          isExternal: false,
          file: makeEditableFile('src/blocked.txt', 'hello', {
            editability: { allowed: false, reason }
          })
        })
        expect(cap).toEqual({
          visible: true,
          allowed: false,
          disabledReason: msg
        })
      }
      expect(messages.size).toBe(allReasons.length)

      // Missing sha256 or editability defaults safely to non-editable
      expect(
        resolveQuickEditCapability({
          file: makeEditableFile('src/no-sha.txt', 'hello', { sha256: undefined })
        })
      ).toMatchObject({ visible: true, allowed: false })
    })
  })

  describe('CM6 minimalSetup + Compartment read-only <-> editable transition', () => {
    it('reconfigures read-only <-> editable in place via Compartment while preserving selection and tagging sync transactions', () => {
      const editCompartment = new Compartment()
      const initialState = EditorState.create({
        doc: 'const title = "hello"\nconsole.log(title)\n',
        selection: EditorSelection.cursor(15),
        extensions: [editCompartment.of(buildQuickEditModeExtensions(false))]
      })

      expect(initialState.facet(EditorState.readOnly)).toBe(true)
      expect(initialState.selection.main.head).toBe(15)

      // Enter Quick Edit in place without recreating EditorState: selection preserved, readOnly -> false
      const enteredTr = initialState.update({
        effects: editCompartment.reconfigure(buildQuickEditModeExtensions(true)),
        selection: initialState.selection
      })
      const editingState = enteredTr.state
      expect(editingState.facet(EditorState.readOnly)).toBe(false)
      expect(editingState.selection.main.head).toBe(15)

      // Programmatic sync transaction carries quickEditSyncAnnotation; user edits do not
      const userEditTr = editingState.update({
        changes: { from: 15, to: 20, insert: 'world' }
      })
      expect(userEditTr.annotation(quickEditSyncAnnotation)).toBeUndefined()
      expect(userEditTr.state.doc.toString()).toBe('const title = "world"\nconsole.log(title)\n')

      const syncTr = userEditTr.state.update({
        changes: { from: 0, to: userEditTr.state.doc.length, insert: 'reloaded\n' },
        annotations: quickEditSyncAnnotation.of(true)
      })
      expect(syncTr.annotation(quickEditSyncAnnotation)).toBe(true)
      expect(syncTr.state.doc.toString()).toBe('reloaded\n')

      // Exit Quick Edit via Compartment restores readOnly === true
      const exitedState = syncTr.state.update({
        effects: editCompartment.reconfigure(buildQuickEditModeExtensions(false))
      }).state
      expect(exitedState.facet(EditorState.readOnly)).toBe(true)
    })
  })

  describe('Special format (MD / CSV / SVG) temporary source round-trip', () => {
    it('forces source view and locks mode switch while editing Markdown without overwriting persisted preference', () => {
      const storage = makeMemoryStorage()
      saveMarkdownPreviewViewMode(storage, 'rendered')
      expect(loadMarkdownPreviewViewMode(storage)).toBe('rendered')

      const beforeEdit = resolveQuickEditViewFlags({
        isEditing: false,
        isCsvFile: false,
        csvViewMode: 'table',
        isMarkdownFile: true,
        markdownViewMode: 'rendered',
        isSvgPreviewFile: false,
        hasSvgImagePreview: false,
        svgViewMode: 'preview'
      })
      expect(beforeEdit).toMatchObject({
        isShowingMarkdownPreview: true,
        isSourceView: false,
        viewSwitchLocked: false,
        effectiveMarkdownViewMode: 'rendered'
      })

      const duringEdit = resolveQuickEditViewFlags({
        isEditing: true,
        isCsvFile: false,
        csvViewMode: 'table',
        isMarkdownFile: true,
        markdownViewMode: 'rendered',
        isSvgPreviewFile: false,
        hasSvgImagePreview: false,
        svgViewMode: 'preview'
      })
      expect(duringEdit).toMatchObject({
        isShowingMarkdownPreview: false,
        isSourceView: true,
        viewSwitchLocked: true,
        effectiveMarkdownViewMode: 'source'
      })
      // Persisted preference must remain untouched
      expect(loadMarkdownPreviewViewMode(storage)).toBe('rendered')

      // Exiting edit restores original rendered preview automatically
      const afterEdit = resolveQuickEditViewFlags({
        isEditing: false,
        isCsvFile: false,
        csvViewMode: 'table',
        isMarkdownFile: true,
        markdownViewMode: 'rendered',
        isSvgPreviewFile: false,
        hasSvgImagePreview: false,
        svgViewMode: 'preview'
      })
      expect(afterEdit).toMatchObject({
        isShowingMarkdownPreview: true,
        isSourceView: false,
        viewSwitchLocked: false,
        effectiveMarkdownViewMode: 'rendered'
      })
    })

    it('temporarily switches CSV table and SVG preview to source during editing and restores on exit', () => {
      const csvEditing = resolveQuickEditViewFlags({
        isEditing: true,
        isCsvFile: true,
        csvViewMode: 'table',
        isMarkdownFile: false,
        markdownViewMode: 'rendered',
        isSvgPreviewFile: false,
        hasSvgImagePreview: false,
        svgViewMode: 'preview'
      })
      expect(csvEditing).toMatchObject({
        isShowingCsvTable: false,
        isSourceView: true,
        viewSwitchLocked: true,
        effectiveCsvViewMode: 'source'
      })

      const csvRestored = resolveQuickEditViewFlags({
        isEditing: false,
        isCsvFile: true,
        csvViewMode: 'table',
        isMarkdownFile: false,
        markdownViewMode: 'rendered',
        isSvgPreviewFile: false,
        hasSvgImagePreview: false,
        svgViewMode: 'preview'
      })
      expect(csvRestored).toMatchObject({
        isShowingCsvTable: true,
        isSourceView: false,
        viewSwitchLocked: false,
        effectiveCsvViewMode: 'table'
      })

      const svgEditing = resolveQuickEditViewFlags({
        isEditing: true,
        isCsvFile: false,
        csvViewMode: 'table',
        isMarkdownFile: false,
        markdownViewMode: 'rendered',
        isSvgPreviewFile: true,
        hasSvgImagePreview: true,
        svgViewMode: 'preview'
      })
      expect(svgEditing).toMatchObject({
        isShowingSvgPreview: false,
        isSourceView: true,
        viewSwitchLocked: true,
        effectiveSvgViewMode: 'source'
      })

      const svgRestored = resolveQuickEditViewFlags({
        isEditing: false,
        isCsvFile: false,
        csvViewMode: 'table',
        isMarkdownFile: false,
        markdownViewMode: 'rendered',
        isSvgPreviewFile: true,
        hasSvgImagePreview: true,
        svgViewMode: 'preview'
      })
      expect(svgRestored).toMatchObject({
        isShowingSvgPreview: true,
        isSourceView: false,
        viewSwitchLocked: false,
        effectiveSvgViewMode: 'preview'
      })
    })
  })

  describe('QuickEditToolbar, conflict/external-change banners & Tab dirty dot UI', () => {
    it('renders header controls accurately for readonly, detached/remote hidden, dirty, saving, and conflict states', () => {
      const noop = () => {}

      // Detached/remote hidden
      const hiddenHtml = renderToStaticMarkup(
        React.createElement(QuickEditHeaderControls, {
          capability: { visible: false, allowed: false, disabledReason: '副窗只读' },
          draft: undefined,
          isEditing: false,
          isDirty: false,
          isSaving: false,
          hasConflict: false,
          isOrphanedWorktree: false,
          canSave: false,
          saveDisabledReason: null,
          onEnterEdit: noop,
          onSave: noop,
          onRequestExitEdit: noop
        })
      )
      expect(hiddenHtml).toBe('')

      // Read-only allowed -> enabled "编辑" button
      const enterHtml = renderToStaticMarkup(
        React.createElement(QuickEditHeaderControls, {
          capability: { visible: true, allowed: true, disabledReason: null },
          draft: undefined,
          isEditing: false,
          isDirty: false,
          isSaving: false,
          hasConflict: false,
          isOrphanedWorktree: false,
          canSave: false,
          saveDisabledReason: null,
          onEnterEdit: noop,
          onSave: noop,
          onRequestExitEdit: noop
        })
      )
      expect(enterHtml).toContain('编辑')
      expect(enterHtml).not.toContain('disabled=""')

      // Read-only blocked -> disabled "编辑" button with tooltip
      const blockedHtml = renderToStaticMarkup(
        React.createElement(QuickEditHeaderControls, {
          capability: {
            visible: true,
            allowed: false,
            disabledReason: formatQuickEditBlockReason('sensitive')
          },
          draft: undefined,
          isEditing: false,
          isDirty: false,
          isSaving: false,
          hasConflict: false,
          isOrphanedWorktree: false,
          canSave: false,
          saveDisabledReason: null,
          onEnterEdit: noop,
          onSave: noop,
          onRequestExitEdit: noop
        })
      )
      expect(blockedHtml).toContain('disabled=""')
      expect(blockedHtml).toContain('敏感凭证')

      // Editing dirty -> "● 未保存", save enabled, exit enabled
      const dirtyHtml = renderToStaticMarkup(
        React.createElement(QuickEditHeaderControls, {
          capability: { visible: true, allowed: true, disabledReason: null },
          draft: makeDraft({ dirty: true, status: 'dirty', text: 'const a = 2\n' }),
          isEditing: true,
          isDirty: true,
          isSaving: false,
          hasConflict: false,
          isOrphanedWorktree: false,
          canSave: true,
          saveDisabledReason: null,
          onEnterEdit: noop,
          onSave: noop,
          onRequestExitEdit: noop
        })
      )
      expect(dirtyHtml).toContain('● 未保存')
      expect(dirtyHtml).toContain('保存')
      expect(dirtyHtml).toContain('退出编辑')
    })

    it('renders conflict, external-disk-changed, orphaned-worktree, and indeterminate-write banners with copy/reload actions', () => {
      const noop = () => {}

      const conflictHtml = renderToStaticMarkup(
        React.createElement(QuickEditStatusBanners, {
          draft: makeDraft({
            dirty: true,
            status: 'conflict',
            externalDiskChanged: true,
            errorCode: 'CONFLICT',
            errorMessage: 'disk changed'
          }),
          isEditing: true,
          isSaving: false,
          onCopyDraft: noop,
          onReloadFromDisk: noop,
          onRetrySave: noop,
          onRequestExitEdit: noop
        })
      )
      expect(conflictHtml).toContain('保存被拒绝')
      expect(conflictHtml).toContain('复制草稿')
      expect(conflictHtml).toContain('重新加载磁盘版本')

      const externalChangeHtml = renderToStaticMarkup(
        React.createElement(QuickEditStatusBanners, {
          draft: makeDraft({
            dirty: true,
            status: 'dirty',
            externalDiskChanged: true
          }),
          isEditing: true,
          isSaving: false,
          onCopyDraft: noop,
          onReloadFromDisk: noop,
          onRetrySave: noop,
          onRequestExitEdit: noop
        })
      )
      expect(externalChangeHtml).toContain('检测到磁盘文件已变化')
      expect(externalChangeHtml).toContain('复制草稿')
      expect(externalChangeHtml).toContain('重新加载磁盘版本')

      const orphanHtml = renderToStaticMarkup(
        React.createElement(QuickEditStatusBanners, {
          draft: makeDraft({
            dirty: true,
            orphanedWorktree: true,
            status: 'error',
            errorCode: 'WORKTREE_UNAVAILABLE',
            errorMessage: ORPHANED_WORKTREE_ERROR_MESSAGE
          }),
          isEditing: true,
          isSaving: false,
          onCopyDraft: noop,
          onReloadFromDisk: noop,
          onRetrySave: noop,
          onRequestExitEdit: noop
        })
      )
      expect(orphanHtml).toContain(ORPHANED_WORKTREE_ERROR_MESSAGE)
      expect(orphanHtml).toContain('复制草稿')
      expect(orphanHtml).toContain('放弃并退出')

      const indeterminateHtml = renderToStaticMarkup(
        React.createElement(QuickEditStatusBanners, {
          draft: makeDraft({
            dirty: true,
            status: 'error',
            errorCode: 'WRITE_INDETERMINATE',
            errorMessage: 'disk io aborted'
          }),
          isEditing: true,
          isSaving: false,
          onCopyDraft: noop,
          onReloadFromDisk: noop,
          onRetrySave: noop,
          onRequestExitEdit: noop
        })
      )
      expect(indeterminateHtml).toContain('写入状态无法确认')
      expect(indeterminateHtml).toContain('复制草稿')
      expect(indeterminateHtml).toContain('重新加载磁盘版本')

      // Confirm dialog & write error formatting
      expect(buildQuickEditDiscardConfirmOptions('src/a.ts', { actionLabel: 'exit' }).tone).toBe(
        'danger'
      )
      expect(
        buildQuickEditDiscardConfirmOptions('src/a.ts', { actionLabel: 'reload' }).confirmLabel
      ).toContain('重新加载')
      expect(
        formatQuickEditWriteError({ ok: false, code: 'CONFLICT', message: 'sha mismatch' })
      ).toContain('乐观锁冲突')
    })

    it('shows unsaved dot ● on dirty preview tabs in WorkbenchDocTabBar and omits it on clean tabs', () => {
      const fileA = makeEditableFile('src/a.ts', 'const a = 1\n')
      const fileB = makeEditableFile('src/b.ts', 'const b = 1\n')
      const tabA = {
        id: makePreviewTabId('src/a.ts', null),
        kind: 'preview' as const,
        title: 'a.ts',
        relPath: 'src/a.ts',
        worktreePath: null
      }
      const tabB = {
        id: makePreviewTabId('src/b.ts', null),
        kind: 'preview' as const,
        title: 'b.ts',
        relPath: 'src/b.ts',
        worktreePath: null
      }

      const enteredA = enterQuickEditDraft(
        {},
        { projectId: 'p1', worktreePath: null, relPath: 'src/a.ts', tabId: tabA.id, file: fileA }
      )
      const enteredB = enterQuickEditDraft(enteredA.drafts, {
        projectId: 'p1',
        worktreePath: null,
        relPath: 'src/b.ts',
        tabId: tabB.id,
        file: fileB
      })
      const drafts = updateQuickEditDraftText(
        enteredB.drafts,
        enteredA.draft!.scopeKey,
        'const a = 999\n'
      )

      const html = renderToStaticMarkup(
        React.createElement(WorkbenchDocTabBar, {
          projectId: 'p1',
          closableTabs: [tabA, tabB],
          activeTabId: tabA.id,
          isDiffSectionActive: true,
          disambigLabels: {
            [tabA.id]: { displayTitle: 'a.ts' },
            [tabB.id]: { displayTitle: 'b.ts' }
          },
          projectState: undefined,
          quickEditDrafts: drafts,
          shortcuts: DEFAULT_SHORTCUT_SETTINGS,
          resolveTabDiffCacheKey: () => null,
          onActivateTab: vi.fn(),
          onCloseTab: vi.fn(),
          onCloseAllClosableTabs: vi.fn(),
          onTabContextMenu: vi.fn()
        })
      )

      // Exactly one dirty dot (for tabA; tabB is clean)
      const dotMatches = html.match(/class="tab-dirty-dot/g) ?? []
      expect(dotMatches).toHaveLength(1)
      expect(html).toContain('aria-label="未保存">●</span>')
    })
  })

  describe('Keyboard, Escape layering, IME & Diff Undo Ctrl+Z isolation', () => {
    const baseShortcut = (overrides?: Partial<QuickEditShortcutInput>): QuickEditShortcutInput => ({
      key: 's',
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      repeat: false,
      isComposing: false,
      keyCode: 83,
      defaultPrevented: false,
      hasBlockingModalForCommand: false,
      hasBlockingModalForEscape: false,
      inPreviewRoot: true,
      isSourceView: true,
      isEditing: true,
      findOpen: false,
      ...overrides
    })

    it('resolves Ctrl/Cmd+S, Ctrl/Cmd+F, Ctrl/Cmd+G and layered Escape while honoring IME and never hijacking Ctrl+Z/Y', () => {
      expect(resolveQuickEditShortcutAction(baseShortcut())).toBe('save')
      expect(resolveQuickEditShortcutAction(baseShortcut({ ctrlKey: false, metaKey: true }))).toBe(
        'save'
      )
      expect(resolveQuickEditShortcutAction(baseShortcut({ isEditing: false }))).toBeNull()

      // IME composition blocks all shortcuts
      expect(resolveQuickEditShortcutAction(baseShortcut({ isComposing: true }))).toBeNull()
      expect(resolveQuickEditShortcutAction(baseShortcut({ keyCode: 229 }))).toBeNull()
      expect(
        resolveQuickEditShortcutAction(
          baseShortcut({ key: 'Escape', ctrlKey: false, isComposing: true })
        )
      ).toBeNull()
      expect(
        resolveQuickEditShortcutAction(
          baseShortcut({ key: 'Escape', ctrlKey: false, keyCode: 229 })
        )
      ).toBeNull()

      // Find / Goto require source view (works both in read-only source and edit mode)
      expect(resolveQuickEditShortcutAction(baseShortcut({ key: 'f', isEditing: false }))).toBe(
        'find'
      )
      expect(resolveQuickEditShortcutAction(baseShortcut({ key: 'g', isEditing: true }))).toBe(
        'goto'
      )
      expect(
        resolveQuickEditShortcutAction(baseShortcut({ key: 'f', isSourceView: false }))
      ).toBeNull()

      // Escape layering: blocking modal / find bar take precedence over exiting edit
      expect(
        resolveQuickEditShortcutAction(
          baseShortcut({ key: 'Escape', ctrlKey: false, findOpen: true })
        )
      ).toBeNull()
      expect(
        resolveQuickEditShortcutAction(
          baseShortcut({ key: 'Escape', ctrlKey: false, hasBlockingModalForEscape: true })
        )
      ).toBeNull()
      expect(
        resolveQuickEditShortcutAction(baseShortcut({ key: 'Escape', ctrlKey: false }))
      ).toBe('exit-edit')
      expect(
        resolveQuickEditShortcutAction(
          baseShortcut({ key: 'Escape', ctrlKey: false, isEditing: false })
        )
      ).toBeNull()

      // Undo/Redo belong to CM6 minimalSetup historyKeymap, never hijacked here
      expect(resolveQuickEditShortcutAction(baseShortcut({ key: 'z' }))).toBeNull()
      expect(resolveQuickEditShortcutAction(baseShortcut({ key: 'y' }))).toBeNull()
      expect(resolveQuickEditShortcutAction(baseShortcut({ key: 'z', shiftKey: true }))).toBeNull()
    })

    it('blocks Diff Undo Ctrl/Cmd+Z whenever focus is in Quick Edit (including toolbar buttons) or Quick Edit is active', () => {
      const baseDiffUndo = (overrides?: Partial<DiffUndoShortcutInput>): DiffUndoShortcutInput => ({
        key: 'z',
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        repeat: false,
        isComposing: false,
        keyCode: 90,
        defaultPrevented: false,
        canMutateSession: true,
        canUndo: true,
        hasUndoHandler: true,
        busy: false,
        hasBlockingModal: false,
        diffRootVisible: true,
        targetEditable: false,
        targetInTerminal: false,
        targetInDiffOrWorkbench: true,
        targetIsFallbackBody: false,
        targetInQuickEdit: false,
        hasActiveQuickEdit: false,
        ...overrides
      })

      expect(shouldTriggerDiffUndoShortcut(baseDiffUndo())).toBe(true)

      // Focus on non-editable Quick Edit toolbar button: targetEditable=false, targetInQuickEdit=true -> blocked!
      expect(
        shouldTriggerDiffUndoShortcut(
          baseDiffUndo({ targetEditable: false, targetInQuickEdit: true })
        )
      ).toBe(false)

      // Active Quick Edit pane with fallback body focus -> blocked!
      expect(
        shouldTriggerDiffUndoShortcut(
          baseDiffUndo({
            targetInDiffOrWorkbench: false,
            targetIsFallbackBody: true,
            hasActiveQuickEdit: true
          })
        )
      ).toBe(false)

      // Active Quick Edit pane with Cmd+Z -> blocked!
      expect(
        shouldTriggerDiffUndoShortcut(
          baseDiffUndo({ ctrlKey: false, metaKey: true, hasActiveQuickEdit: true })
        )
      ).toBe(false)
    })
  })

  describe('Structural & architecture invariants (G-P14-01 ~ G-P14-03, G2 line cap, zero new deps)', () => {
    it('wires minimalSetup + Compartment + data-quick-edit-active without contentEditable or replace controls', () => {
      const previewSrc = readRepoFile(
        'src/renderer/components/workbench/ReadOnlyCodePreview.tsx'
      )
      const diffViewSrc = readRepoFile('src/renderer/components/CodeMirrorDiffView.tsx')
      const rwSrc = readRepoFile('src/renderer/components/RightWorkbench.tsx')
      const findBarSrc = readRepoFile('src/renderer/components/CodeMirrorFindBar.tsx')
      const pkg = JSON.parse(readRepoFile('package.json')) as {
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
      }

      expect(previewSrc).toContain("from 'codemirror'")
      expect(previewSrc).toContain('minimalSetup')
      expect(previewSrc).toContain('editModeCompartmentRef')
      expect(previewSrc).toContain('data-quick-edit-active=')
      expect(previewSrc).toContain('QuickEditHeaderControls')
      expect(previewSrc).toContain('QuickEditStatusBanners')
      expect(previewSrc).not.toContain('contentEditable')
      expect(previewSrc).not.toContain('@codemirror/commands')

      expect(diffViewSrc).toContain('targetInQuickEdit:')
      expect(diffViewSrc).toContain('hasActiveQuickEdit:')

      expect(rwSrc.split(/\r?\n/).length).toBeLessThanOrEqual(1400)
      expect(rwSrc).toContain('isDetachedWindow={isDetachedWindow}')
      expect(rwSrc).toContain('isRemote={caps.isRemote}')
      expect(rwSrc).toContain('quickEditDrafts={quickEditDrafts}')
      expect(rwSrc).not.toContain("from '@codemirror/")

      // G-P14-02: Find bar stays strictly read-only search/goto without replace controls
      expect(findBarSrc).not.toMatch(/replace|替换/i)

      // Zero new dependencies added
      expect(pkg.dependencies?.['@codemirror/commands']).toBeUndefined()
      expect(pkg.devDependencies?.['@codemirror/commands']).toBeUndefined()
    })
  })
})
