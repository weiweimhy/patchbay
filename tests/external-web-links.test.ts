import { describe, expect, it, vi } from 'vitest'
import type { IBufferCell, IBufferLine, ILink, Terminal } from '@xterm/xterm'
import type { IPatchbayTransport } from '@shared/transport'
import { dispatchExternalHref } from '@renderer/utils/markdownLinkHelpers'
import {
  renderSafeMarkdownHtml,
  resolveInlineCodeExternalUrl
} from '@renderer/utils/safeMarkdown'
import {
  createTerminalWebLinkProvider,
  extractTerminalWebLinks
} from '@renderer/utils/terminalLinkHelpers'

function createFakeTerminalBuffer(rows: Array<{ text: string; isWrapped?: boolean }>) {
  const lines: IBufferLine[] = rows.map((row) => {
    const cells: Array<{ chars: string; width: number }> = []
    for (const ch of row.text) {
      const code = ch.codePointAt(0) ?? 0
      const width = code > 0x2e7f ? 2 : 1
      cells.push({ chars: ch, width })
      if (width === 2) {
        cells.push({ chars: '', width: 0 })
      }
    }
    return {
      isWrapped: Boolean(row.isWrapped),
      length: cells.length,
      getCell(col: number): IBufferCell | undefined {
        const entry = cells[col]
        if (!entry) return undefined
        return {
          getChars: () => entry.chars,
          getWidth: () => entry.width
        } as unknown as IBufferCell
      },
      translateToString: () => row.text
    } as unknown as IBufferLine
  })

  return {
    length: lines.length,
    getLine(index: number): IBufferLine | undefined {
      return lines[index]
    }
  }
}

describe('External web link default-browser opening', () => {
  it('prefers local Electron IPC openExternalUrl for http(s) links and falls back to window.open on error or remote web', async () => {
    const ipcSpy = vi.fn(() => Promise.resolve())
    const windowSpy = vi.fn()

    expect(
      dispatchExternalHref('https://github.com/weiweimhy/patchbay', {
        openViaLocalIpc: ipcSpy,
        openViaWindow: windowSpy
      })
    ).toBe(true)
    expect(ipcSpy).toHaveBeenCalledWith('https://github.com/weiweimhy/patchbay')
    expect(windowSpy).not.toHaveBeenCalled()

    // mailto: falls back to window.open (handled by Electron setWindowOpenHandler -> shell.openExternal)
    expect(
      dispatchExternalHref('mailto:team@example.com', {
        openViaLocalIpc: ipcSpy,
        openViaWindow: windowSpy
      })
    ).toBe(true)
    expect(windowSpy).toHaveBeenCalledWith('mailto:team@example.com')

    // Non-external hrefs are ignored
    expect(
      dispatchExternalHref('src/main/index.ts', {
        openViaLocalIpc: ipcSpy,
        openViaWindow: windowSpy
      })
    ).toBe(false)
    expect(
      dispatchExternalHref('file:///C:/Users/dev/a.md', {
        openViaLocalIpc: ipcSpy,
        openViaWindow: windowSpy
      })
    ).toBe(false)
    expect(
      dispatchExternalHref('#heading', {
        openViaLocalIpc: ipcSpy,
        openViaWindow: windowSpy
      })
    ).toBe(false)
    expect(
      dispatchExternalHref('javascript:alert(1)', {
        openViaLocalIpc: ipcSpy,
        openViaWindow: windowSpy
      })
    ).toBe(false)

    // IPC rejection gracefully falls back to window.open
    windowSpy.mockClear()
    ipcSpy.mockImplementationOnce(() => Promise.reject(new Error('ipc-failed')))
    expect(
      dispatchExternalHref('http://localhost:5173', {
        openViaLocalIpc: ipcSpy,
        openViaWindow: windowSpy
      })
    ).toBe(true)
    await Promise.resolve()
    await Promise.resolve()
    expect(windowSpy).toHaveBeenCalledWith('http://localhost:5173')

    // Remote browser (no local IPC bridge) uses window.open directly
    windowSpy.mockClear()
    expect(
      dispatchExternalHref('https://example.com/docs', {
        openViaLocalIpc: () => null,
        openViaWindow: windowSpy
      })
    ).toBe(true)
    expect(windowSpy).toHaveBeenCalledWith('https://example.com/docs')
  })

  it('guards openLocalExternalUrl to local-ipc mode so remote-ws never bypasses active transport', async () => {
    const transportModPath = '../src/renderer/transport/ElectronIpcTransport'
    const { openLocalExternalUrl, setActiveTransport } = (await import(transportModPath)) as {
      openLocalExternalUrl: (url: string) => Promise<void> | null
      setActiveTransport: (next: IPatchbayTransport, mode: 'local-ipc' | 'remote-ws') => void
    }
    const invokeSpy = vi.fn(async () => undefined)
    const prevWindow = (globalThis as Record<string, unknown>).window
    const dummyTransport = {
      subscribeSessionEvents: () => () => {},
      subscribeTerminalEvents: () => () => {}
    } as unknown as IPatchbayTransport

    try {
      ;(globalThis as Record<string, unknown>).window = {
        patchbayApi: { invoke: invokeSpy }
      }
      setActiveTransport(dummyTransport, 'remote-ws')
      expect(openLocalExternalUrl('https://example.com')).toBeNull()
      expect(invokeSpy).not.toHaveBeenCalled()

      setActiveTransport(dummyTransport, 'local-ipc')
      const res = openLocalExternalUrl('https://example.com')
      expect(res).toBeInstanceOf(Promise)
      await res
      expect(invokeSpy).toHaveBeenCalledWith('openExternalUrl', 'https://example.com')
    } finally {
      setActiveTransport(dummyTransport, 'local-ipc')
      if (prevWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window
      } else {
        ;(globalThis as Record<string, unknown>).window = prevWindow
      }
    }
  })

  it('upgrades standalone web URLs inside inline backticks to clickable external links while rejecting templates', () => {
    expect(resolveInlineCodeExternalUrl('https://github.com/weiweimhy/patchbay')).toBe(
      'https://github.com/weiweimhy/patchbay'
    )
    expect(resolveInlineCodeExternalUrl('http://localhost:5173/preview?tab=1#top')).toBe(
      'http://localhost:5173/preview?tab=1#top'
    )

    for (const invalid of [
      'https://api.example.com/{id}',
      'https://api.example.com/${id}',
      'https://<host>/api',
      'https://example.com some extra text',
      'http://example',
      'ftp://example.com/file',
      'javascript:alert(1)'
    ]) {
      expect(resolveInlineCodeExternalUrl(invalid), `should reject "${invalid}"`).toBeNull()
    }

    const html = renderSafeMarkdownHtml(
      '预览地址：`http://localhost:5173` 与仓库 `https://github.com/weiweimhy/patchbay`，模板 `https://api.example.com/{id}` 不应转链接。'
    )
    expect(html).toContain(
      '<a href="http://localhost:5173" class="md-external-link md-external-link-code" data-external-link="codespan"><code>http://localhost:5173</code></a>'
    )
    expect(html).toContain(
      '<a href="https://github.com/weiweimhy/patchbay" class="md-external-link md-external-link-code" data-external-link="codespan"><code>https://github.com/weiweimhy/patchbay</code></a>'
    )
    expect(html).toContain('<code>https://api.example.com/{id}</code>')

    // Never nest <a> when inline code URL is already inside a Markdown link
    const nested = renderSafeMarkdownHtml('[`https://example.com`](https://example.com)')
    expect((nested.match(/<a /g) ?? []).length).toBe(1)
  })

  it('extracts terminal web links accurately across trailing punctuation, paired parens, CJK prefixes, and wrapped lines', () => {
    expect(
      extractTerminalWebLinks(
        '  ➜  Local:   http://localhost:5173/ (see https://en.wikipedia.org/wiki/Electron_(software)).'
      )
    ).toEqual([
      {
        url: 'http://localhost:5173/',
        startIndex: 14,
        endIndex: 36
      },
      {
        url: 'https://en.wikipedia.org/wiki/Electron_(software)',
        startIndex: 42,
        endIndex: 91
      }
    ])

    expect(extractTerminalWebLinks('打开地址：https://example.com/path，然后继续')).toEqual([
      {
        url: 'https://example.com/path',
        startIndex: 5,
        endIndex: 29
      }
    ])

    // Multi-line wrapped URL + CJK double-width prefix + click activation rules
    const buffer = createFakeTerminalBuffer([
      { text: '地址：https://example.com/very-long-', isWrapped: false },
      { text: 'path/page?ok=1', isWrapped: true }
    ])
    let selectionActive = false
    const fakeTerm = {
      buffer: { active: buffer },
      hasSelection: () => selectionActive
    } as unknown as Terminal

    const opened: string[] = []
    const provider = createTerminalWebLinkProvider(fakeTerm, (url) => opened.push(url))

    let provided: ILink[] | undefined
    provider.provideLinks(1, (links) => {
      provided = links
    })

    expect(provided).toHaveLength(1)
    expect(provided![0]!.text).toBe('https://example.com/very-long-path/page?ok=1')
    // '地'(2) + '址'(2) + '：'(2) = 6 cells => URL starts at 1-based x=7, y=1 and ends at x=14, y=2
    expect(provided![0]!.range).toEqual({
      start: { x: 7, y: 1 },
      end: { x: 14, y: 2 }
    })

    const preventDefault = vi.fn()
    // Plain left click does not open external browser (prevents accidental navigation when focusing terminal)
    provided![0]!.activate(
      { button: 0, ctrlKey: false, metaKey: false, preventDefault } as unknown as MouseEvent,
      provided![0]!.text
    )
    expect(preventDefault).not.toHaveBeenCalled()
    expect(opened).toEqual([])

    // Ctrl+click and Meta+click open the URL even if selection is active
    selectionActive = true
    provided![0]!.activate(
      { button: 0, ctrlKey: true, metaKey: false, preventDefault } as unknown as MouseEvent,
      provided![0]!.text
    )
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(opened).toEqual(['https://example.com/very-long-path/page?ok=1'])

    provided![0]!.activate(
      { button: 0, ctrlKey: false, metaKey: true, preventDefault } as unknown as MouseEvent,
      provided![0]!.text
    )
    expect(opened).toHaveLength(2)

    // Trailing empty padding cell on a soft-wrapped line does not split a wrapped URL
    const paddedLine1Cells: Array<{ chars: string; width: number }> = [
      ...'https://example.com/abc'.split('').map((ch) => ({ chars: ch, width: 1 })),
      { chars: '', width: 1 } // trailing wide-char wrap padding cell
    ]
    const paddedLine2Cells: Array<{ chars: string; width: number }> =
      'def/page'.split('').map((ch) => ({ chars: ch, width: 1 }))
    const paddedLines: IBufferLine[] = [
      {
        isWrapped: false,
        length: paddedLine1Cells.length,
        getCell: (col: number) =>
          paddedLine1Cells[col]
            ? ({
                getChars: () => paddedLine1Cells[col]!.chars,
                getWidth: () => paddedLine1Cells[col]!.width
              } as unknown as IBufferCell)
            : undefined,
        translateToString: () => 'https://example.com/abc '
      } as unknown as IBufferLine,
      {
        isWrapped: true,
        length: paddedLine2Cells.length,
        getCell: (col: number) =>
          paddedLine2Cells[col]
            ? ({
                getChars: () => paddedLine2Cells[col]!.chars,
                getWidth: () => paddedLine2Cells[col]!.width
              } as unknown as IBufferCell)
            : undefined,
        translateToString: () => 'def/page'
      } as unknown as IBufferLine
    ]
    const paddedProvider = createTerminalWebLinkProvider(
      {
        buffer: { active: { length: 2, getLine: (i: number) => paddedLines[i] } },
        hasSelection: () => false
      } as unknown as Terminal,
      () => {}
    )
    let paddedLinks: ILink[] | undefined
    paddedProvider.provideLinks(1, (links) => {
      paddedLinks = links
    })
    expect(paddedLinks).toHaveLength(1)
    expect(paddedLinks![0]!.text).toBe('https://example.com/abcdef/page')
  })
})
