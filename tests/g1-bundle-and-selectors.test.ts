import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  resolveRendererChunkFileName,
  resolveRendererManualChunk
} from '../electron.vite.config'
import { getCurrentDomTheme, observeDomTheme } from '@renderer/utils/domTheme'
import {
  clearGlobalTerminalBuffers,
  clearTerminalReplayBuffer,
  dispatchGlobalTerminalEvent,
  getTerminalReplayBuffer,
  liveTerminalListeners
} from '@renderer/utils/terminalEventBus'

const React = await vi.importActual<{
  createElement(type: unknown, props: Record<string, unknown> | null): unknown
}>('react')
const { renderToStaticMarkup } = await vi.importActual<{
  renderToStaticMarkup(element: unknown): string
}>('react-dom/server')
const { LazyViewFallback } = await vi.importActual<{
  LazyViewFallback: unknown
}>('../src/renderer/components/LazyViewFallback')

const repoRoot = path.resolve(__dirname, '..')
const rendererRoot = path.join(repoRoot, 'src', 'renderer')

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf8').replace(/\r\n/g, '\n')
}

function collectRendererSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectRendererSourceFiles(full))
    } else if (entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

describe('G1.2 Render Code Splitting, Pre-Decoupling & Zustand Selector Guardrails', () => {
  afterEach(() => {
    clearGlobalTerminalBuffers()
  })

  it('prevents zero-arg full-store Zustand subscriptions across src/renderer/', () => {
    const files = collectRendererSourceFiles(rendererRoot)
    expect(files.length).toBeGreaterThan(20)

    const violations: string[] = []
    const zeroArgStorePattern = /\buse[A-Z][A-Za-z0-9]*Store\(\s*\)/g

    for (const file of files) {
      const rel = path.relative(repoRoot, file).replace(/\\/g, '/')
      const content = fs.readFileSync(file, 'utf8')
      const lines = content.split(/\r?\n/)
      lines.forEach((line, idx) => {
        const trimmed = line.trim()
        if (trimmed.startsWith('//') || trimmed.startsWith('*')) return
        const matches = line.match(zeroArgStorePattern)
        if (matches) {
          violations.push(`${rel}:${idx + 1}: ${matches.join(', ')}`)
        }
      })
    }

    expect(violations).toEqual([])
  })

  it('enforces G0/G1.2 pre-decoupling boundaries with zero heavy vendor leakage', () => {
    const busSrc = readRepoFile('src/renderer/utils/terminalEventBus.ts')
    expect(busSrc).not.toMatch(/from\s+['"]@xterm\//)
    expect(busSrc).not.toMatch(/from\s+['"]@codemirror\//)
    expect(busSrc).not.toMatch(/from\s+['"]\.\.\/stores\//)

    const domThemeSrc = readRepoFile('src/renderer/utils/domTheme.ts')
    expect(domThemeSrc).not.toMatch(/from\s+['"]@codemirror\//)
    expect(domThemeSrc).not.toMatch(/from\s+['"]@xterm\//)

    const workbenchHelpersSrc = readRepoFile('src/renderer/utils/workbenchHelpers.ts')
    expect(workbenchHelpersSrc).not.toMatch(/from\s+['"]\.\/codeMirrorShared['"]/)
    expect(workbenchHelpersSrc).not.toMatch(/from\s+['"]@codemirror\//)

    const mainSrc = readRepoFile('src/renderer/main.tsx')
    expect(mainSrc).not.toContain('@xterm/xterm/css/xterm.css')

    const terminalPanelSrc = readRepoFile('src/renderer/components/TerminalPanel.tsx')
    expect(terminalPanelSrc).toContain("import '@xterm/xterm/css/xterm.css'")
    expect(terminalPanelSrc).toContain("from '../utils/domTheme'")
    expect(terminalPanelSrc).toContain("from '../utils/terminalEventBus'")
    expect(terminalPanelSrc).not.toContain("from '../utils/codeMirrorShared'")
  })

  it('wires React.lazy, Suspense, and boolean modal/workbench gates in App, RightWorkbench, and DetachedWorkbenchShell', () => {
    const appSrc = readRepoFile('src/renderer/App.tsx')
    expect(appSrc).toContain("from './utils/terminalEventBus'")
    expect(appSrc).not.toContain("from './components/TerminalPanel'")

    for (const target of [
      "import('./components/CliHistoryImportModal')",
      "import('./components/DetachedWorkbenchShell')",
      "import('./components/GlobalSessionSearchModal')",
      "import('./components/OnboardingWizardModal')",
      "import('./components/RightWorkbench')",
      "import('./components/SettingsModal')",
      "import('./components/UsageReportModal')",
      "import('./mobile/MobilePwaShell')"
    ]) {
      expect(appSrc).toContain(target)
    }

    // All 5 low-frequency modals must be conditionally mounted via single boolean selectors
    expect(appSrc).toContain('{onboardingOpen && (')
    expect(appSrc).toContain('{settingsOpen && (')
    expect(appSrc).toContain('{usageReportOpen && (')
    expect(appSrc).toContain('{cliHistoryImportOpen && (')
    expect(appSrc).toContain('{globalSearchOpen && (')
    expect(appSrc).toContain('{hasOpenedRightWorkbench && (')

    const rightWorkbenchSrc = readRepoFile('src/renderer/components/RightWorkbench.tsx')
    expect(rightWorkbenchSrc).toContain("import('./CodeMirrorDiffView')")
    expect(rightWorkbenchSrc).toContain("import('./TerminalPanel')")
    expect(rightWorkbenchSrc).not.toMatch(/import\s+\{\s*CodeMirrorDiffView\s*\}\s+from/)
    expect(rightWorkbenchSrc).not.toMatch(/import\s+\{\s*TerminalPanel\s*\}\s+from/)

    const detachedSrc = readRepoFile('src/renderer/components/DetachedWorkbenchShell.tsx')
    expect(detachedSrc).toContain("import('./RightWorkbench')")
    expect(detachedSrc).toContain('<Suspense')
    expect(detachedSrc).toContain('<RightWorkbench isDetachedWindow />')
  })

  it('routes vendor and mobile-shell chunks cleanly without pulling entry modules into mobile-shell', () => {
    // React / Zustand vendor chunk (both Windows and POSIX separators)
    expect(
      resolveRendererManualChunk('E:\\apps\\patchbay\\node_modules\\react\\index.js')
    ).toBe('vendor-react')
    expect(
      resolveRendererManualChunk('/repo/node_modules/react-dom/client.js')
    ).toBe('vendor-react')
    expect(
      resolveRendererManualChunk('/repo/node_modules/scheduler/index.js')
    ).toBe('vendor-react')
    expect(
      resolveRendererManualChunk('/repo/node_modules/zustand/esm/react.mjs')
    ).toBe('vendor-react')

    // CodeMirror vendor chunk
    expect(
      resolveRendererManualChunk('E:\\apps\\patchbay\\node_modules\\@codemirror\\merge\\dist\\index.js')
    ).toBe('vendor-codemirror')
    expect(
      resolveRendererManualChunk('/repo/node_modules/@lezer/highlight/dist/index.js')
    ).toBe('vendor-codemirror')
    expect(
      resolveRendererManualChunk('/repo/node_modules/style-mod/src/style-mod.js')
    ).toBe('vendor-codemirror')

    // Xterm vendor chunk
    expect(
      resolveRendererManualChunk('E:\\apps\\patchbay\\node_modules\\@xterm\\xterm\\lib\\xterm.js')
    ).toBe('vendor-xterm')
    expect(
      resolveRendererManualChunk('/repo/node_modules/@xterm/addon-fit/lib/addon-fit.js')
    ).toBe('vendor-xterm')

    // Shared app stores and entry-imported mobile helpers must NOT be pulled into a manual chunk
    expect(
      resolveRendererManualChunk('E:\\apps\\patchbay\\src\\renderer\\stores\\workspaceStore.ts')
    ).toBeUndefined()
    expect(
      resolveRendererManualChunk('E:\\apps\\patchbay\\src\\renderer\\mobile\\mobileViewport.ts')
    ).toBeUndefined()
    expect(
      resolveRendererManualChunk('E:\\apps\\patchbay\\src\\renderer\\mobile\\RemotePairingGate.tsx')
    ).toBeUndefined()

    // MobilePwaShell dynamic entry chunk is emitted as assets/mobile-shell-[hash].js
    expect(
      resolveRendererChunkFileName({
        name: 'MobilePwaShell',
        facadeModuleId: 'E:\\apps\\patchbay\\src\\renderer\\mobile\\MobilePwaShell.tsx'
      })
    ).toBe('assets/mobile-shell-[hash].js')
    expect(
      resolveRendererChunkFileName({
        name: 'SettingsModal',
        facadeModuleId: 'E:\\apps\\patchbay\\src\\renderer\\components\\SettingsModal.tsx'
      })
    ).toBe('assets/[name]-[hash].js')
  })

  it('buffers terminal events, isolates subscriber errors, and notifies exit callbacks in terminalEventBus', () => {
    const received: string[] = []
    const onExit = vi.fn()
    const subs = new Set<(evt: import('@shared/events').TerminalEvent) => void>()
    subs.add(() => {
      throw new Error('broken listener')
    })
    subs.add((evt) => {
      if (evt.type === 'data') received.push(evt.data ?? '')
      if (evt.type === 'exit') received.push(`exit:${evt.exitCode ?? 'null'}`)
    })
    liveTerminalListeners.set('term-1', subs)

    dispatchGlobalTerminalEvent(
      { type: 'data', projectId: 'p1', terminalId: 'term-1', data: 'hello ' },
      onExit
    )
    dispatchGlobalTerminalEvent(
      { type: 'data', projectId: 'p1', terminalId: 'term-1', data: 'world' },
      onExit
    )

    expect(getTerminalReplayBuffer('term-1')).toBe('hello world')
    expect(received).toEqual(['hello ', 'world'])

    clearTerminalReplayBuffer('term-1')
    expect(getTerminalReplayBuffer('term-1')).toBe('')

    dispatchGlobalTerminalEvent(
      { type: 'exit', projectId: 'p1', terminalId: 'term-1', exitCode: 0 },
      onExit
    )
    expect(onExit).toHaveBeenCalledWith('p1', 'term-1', 0)
    expect(received).toEqual(['hello ', 'world', 'exit:0'])

    // Exit with no listeners removes empty bucket cleanly
    liveTerminalListeners.set('term-2', new Set())
    dispatchGlobalTerminalEvent(
      { type: 'exit', projectId: 'p1', terminalId: 'term-2', exitCode: 1 },
      onExit
    )
    expect(liveTerminalListeners.has('term-2')).toBe(false)
  })

  it('reads and observes DOM theme transitions via domTheme without CM6 dependencies', () => {
    const g = globalThis as unknown as {
      document?: { documentElement?: { dataset?: Record<string, string | undefined> } }
      MutationObserver?: unknown
    }
    const prevDoc = g.document
    const prevObserver = g.MutationObserver

    try {
      const callbacks: Array<() => void> = []
      const disconnect = vi.fn()
      const observe = vi.fn()
      const dataset: Record<string, string | undefined> = { theme: 'dark' }

      g.document = { documentElement: { dataset } }
      g.MutationObserver = class {
        constructor(cb: () => void) {
          callbacks.push(cb)
        }
        observe = observe
        disconnect = disconnect
      }

      expect(getCurrentDomTheme()).toBe('dark')
      const seen: Array<'dark' | 'light'> = []
      const stop = observeDomTheme((next) => seen.push(next))
      expect(observe).toHaveBeenCalledTimes(1)

      // Unchanged theme should not emit duplicate notification
      callbacks.forEach((fn) => fn())
      expect(seen).toEqual([])

      dataset.theme = 'light'
      expect(getCurrentDomTheme()).toBe('light')
      callbacks.forEach((fn) => fn())
      expect(seen).toEqual(['light'])

      stop()
      expect(disconnect).toHaveBeenCalledTimes(1)
    } finally {
      g.document = prevDoc
      g.MutationObserver = prevObserver
    }
  })

  it('renders LazyViewFallback variants without white-flash defaults or modal focus hijacking', () => {
    const modalHtml = renderToStaticMarkup(
      React.createElement(LazyViewFallback, { variant: 'modal', label: '正在加载设置…' })
    )
    expect(modalHtml).toContain('lazy-view-fallback-modal')
    expect(modalHtml).toContain('role="status"')
    expect(modalHtml).toContain('正在加载设置…')
    expect(modalHtml).not.toContain('aria-modal="true"')

    const paneHtml = renderToStaticMarkup(
      React.createElement(LazyViewFallback, { variant: 'pane', label: '正在加载 Diff 视图…' })
    )
    expect(paneHtml).toContain('lazy-view-fallback-pane')
    expect(paneHtml).toContain('正在加载 Diff 视图…')

    const shellHtml = renderToStaticMarkup(
      React.createElement(LazyViewFallback, { variant: 'shell', label: '正在加载移动工作台…' })
    )
    expect(shellHtml).toContain('lazy-view-fallback-shell')
    expect(shellHtml).toContain('正在加载移动工作台…')
  })
})
