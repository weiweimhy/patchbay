import { describe, expect, it } from 'vitest'
import { createComposerQuoteStore } from '../src/renderer/utils/composerQuoteStore'
import {
  composePromptWithQuotes,
  formatFileQuoteLocationLabel,
  formatQuoteAsMarkdown,
  formatQuoteRoleLabel,
  upsertQuoteList
} from '../src/renderer/utils/chatSelectionHelpers'
import {
  buildFileSelectionQuote,
  buildWholeFileQuote,
  extractEnclosingSymbolHint,
  extractSurroundingLineContext,
  inferCodeFenceLang
} from '../src/renderer/utils/fileSelectionContext'

describe('fileSelectionContext & file-to-chat quote formatting', () => {
  it('infers canonical code fence languages from common paths', () => {
    expect(inferCodeFenceLang('src/renderer/components/ChatPane.tsx')).toBe('tsx')
    expect(inferCodeFenceLang('scripts/sync.ps1')).toBe('powershell')
    expect(inferCodeFenceLang('backend/server.py')).toBe('python')
    expect(inferCodeFenceLang('docker/Dockerfile')).toBe('dockerfile')
    expect(inferCodeFenceLang('README.md')).toBe('markdown')
    expect(inferCodeFenceLang('no-extension')).toBeNull()
  })

  it('extracts enclosing symbol or heading hints without heavy AST dependencies', () => {
    const tsDoc = [
      'export class SessionManager {',
      '  async handleSave(id: string) {',
      '    const ok = validate(id)',
      '    if (!ok) {',
      '      return false',
      '    }',
      '    return true',
      '  }',
      '}'
    ].join('\n')

    expect(extractEnclosingSymbolHint(tsDoc, 5, 'src/core/SessionManager.ts')).toBe('handleSave')
    expect(extractEnclosingSymbolHint(tsDoc, 1, 'src/core/SessionManager.ts')).toBe(
      'class SessionManager'
    )

    const pyDoc = [
      'class Worker:',
      '    def run_task(self, item):',
      '        if item is None:',
      '            return',
      '        process(item)'
    ].join('\n')
    expect(extractEnclosingSymbolHint(pyDoc, 4, 'worker.py')).toBe('def run_task')

    const mdDoc = ['# 总体架构', '', '## 3. 隐形地雷', '', '这里是正文内容。'].join('\n')
    expect(extractEnclosingSymbolHint(mdDoc, 5, 'AGENTS.md')).toBe('## 3. 隐形地雷')
  })

  it('extracts single-line surrounding context only for partial inline selections', () => {
    const doc = [
      'const result = computeSelectionToolbarPosition(rect, container, size)',
      'return result'
    ].join('\n')

    expect(
      extractSurroundingLineContext(doc, 1, 1, 'computeSelectionToolbarPosition')
    ).toBe('const result = computeSelectionToolbarPosition(rect, container, size)')

    // Full line selection should NOT duplicate the line
    expect(
      extractSurroundingLineContext(
        doc,
        1,
        1,
        'const result = computeSelectionToolbarPosition(rect, container, size)'
      )
    ).toBeNull()

    // Multi-line selection should NOT emit surroundingLine
    expect(extractSurroundingLineContext(doc, 1, 2, 'result')).toBeNull()
  })

  it('builds rich yet compact selection quotes for source & diff views', () => {
    const doc = [
      'export function saveDraft(text: string) {',
      '  if (!text.trim()) return false',
      '  persist(text)',
      '  return true',
      '}'
    ].join('\n')

    const quote = buildFileSelectionQuote({
      relPath: 'src/utils/draft.ts',
      selectedText: 'if (!text.trim()) return false\npersist(text)',
      startLine: 2,
      endLine: 3,
      totalLines: 5,
      docText: doc,
      isDirtyDraft: true,
      sourceKind: 'preview'
    })

    expect(quote).not.toBeNull()
    expect(quote!.role).toBe('file')
    expect(quote!.codeLang).toBe('ts')
    expect(formatQuoteRoleLabel(quote!)).toBe('draft.ts:L2-L3')
    expect(formatFileQuoteLocationLabel(quote!.fileContext!, { fullPath: true })).toBe(
      'src/utils/draft.ts:L2-L3'
    )

    const md = formatQuoteAsMarkdown(quote!)
    expect(md).toContain(
      '> 文件：`src/utils/draft.ts:L2-L3`（共 5 行 · 作用域：`function saveDraft` · 含未保存编辑草稿）'
    )
    expect(md).toContain('> ```ts')
    expect(md).toContain('> if (!text.trim()) return false')
    expect(md).toContain('> persist(text)')
    expect(md).not.toContain('所在行')

    // Partial inline selection attaches the enclosing line cleanly
    const partial = buildFileSelectionQuote({
      relPath: 'src/utils/draft.ts',
      selectedText: 'persist',
      startLine: 3,
      endLine: 3,
      totalLines: 5,
      docText: doc,
      sourceKind: 'diff'
    })
    expect(partial).not.toBeNull()
    const partialMd = formatQuoteAsMarkdown(partial!)
    expect(partialMd).toContain('Diff 审阅视图')
    expect(partialMd).toContain('> 所在行（L3）：`persist(text)`')
  })

  it('builds pointer-first whole-file quotes without dumping entire file body', () => {
    const quote = buildWholeFileQuote({
      relPath: 'src/renderer/components/RightWorkbench.tsx',
      totalLines: 1331,
      viewportLine: 480,
      docText: Array.from({ length: 485 }, (_, i) =>
        i === 470 ? 'export function renderWorkbenchPane() {' : `// line ${i + 1}`
      ).join('\n'),
      sourceKind: 'preview'
    })

    expect(quote).not.toBeNull()
    expect(quote!.fileContext?.isWholeFile).toBe(true)
    expect(formatQuoteRoleLabel(quote!)).toBe('RightWorkbench.tsx:L480')

    const md = formatQuoteAsMarkdown(quote!)
    expect(md).toBe(
      '> 文件：@src/renderer/components/RightWorkbench.tsx（共 1331 行 · 当前查看约 L480 · 作用域：`function renderWorkbenchPane`）'
    )

    const prompt = composePromptWithQuotes([quote!], '帮我看下这个组件的状态同步是否合理')
    expect(prompt).toBe(
      '> 文件：@src/renderer/components/RightWorkbench.tsx（共 1331 行 · 当前查看约 L480 · 作用域：`function renderWorkbenchPane`）\n\n帮我看下这个组件的状态同步是否合理'
    )
  })

  it('keeps identical snippets from different files distinct during quote deduplication', () => {
    const qA = buildFileSelectionQuote({
      relPath: 'src/a.ts',
      selectedText: 'return null',
      startLine: 10,
      endLine: 10
    })!
    const qB = buildFileSelectionQuote({
      relPath: 'src/b.ts',
      selectedText: 'return null',
      startLine: 10,
      endLine: 10
    })!
    const qADup = buildFileSelectionQuote({
      relPath: 'src/a.ts',
      selectedText: 'return null',
      startLine: 10,
      endLine: 10
    })!

    let list = upsertQuoteList([], qA)
    list = upsertQuoteList(list, qB)
    expect(list).toHaveLength(2)

    list = upsertQuoteList(list, qADup)
    expect(list).toHaveLength(2)
    expect(list[1]!.fileContext?.relPath).toBe('src/a.ts')
  })

  it('tracks main composer quotes and focus signals per session in composerQuoteStore', () => {
    const store = createComposerQuoteStore()
    const q = buildWholeFileQuote({ relPath: 'src/app.ts', totalLines: 120 })!

    store.getState().addQuote('s1', q)
    expect(store.getState().bySession['s1']).toHaveLength(1)
    expect(store.getState().focusNonceBySession['s1']).toBe(1)

    store.getState().removeQuote('s1', q.id)
    expect(store.getState().bySession['s1']).toHaveLength(0)

    store.getState().addQuote('s1', q)
    store.getState().addQuote('s2', q)
    store.getState().omitSessions(['s1'])
    expect(store.getState().bySession['s1']).toBeUndefined()
    expect(store.getState().bySession['s2']).toHaveLength(1)
  })
})
