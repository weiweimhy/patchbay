import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CODE_BLOCK_COLLAPSE_LINES, renderSafeMarkdownHtml } from '@renderer/utils/safeMarkdown'
import {
  buildMermaidConfig,
  clampMermaidZoom,
  formatMermaidErrorMessage,
  renderMermaidBlocksInContainer,
  resetMermaidRuntimeForTests,
  rewriteMermaidSvgIds,
  setMermaidLoaderForTests
} from '@renderer/utils/mermaidRenderer'
import { readRendererStyles } from './helpers/readRendererStyles'

function createFakeMermaidBlock(source: string) {
  const classes = new Set<string>(['md-code-block', 'md-mermaid-block'])
  const stage: Record<string, unknown> = {
    innerHTML: '',
    dataset: {} as Record<string, string>,
    querySelector: (sel: string) =>
      sel === 'svg' && typeof stage.innerHTML === 'string' && stage.innerHTML.includes('<svg')
        ? {
            getAttribute: (attr: string) => (attr === 'viewBox' ? '0 0 240 120' : null),
            style: {} as Record<string, string>
          }
        : null
  }
  const errorEl = { textContent: '', hidden: true }
  const toggleBtn = {
    disabled: false,
    textContent: '源码',
    attrs: {} as Record<string, string>,
    setAttribute(name: string, value: string) {
      this.attrs[name] = value
    }
  }
  const resetBtn = { textContent: '100%' }
  const codeEl = { textContent: source }
  const block: Record<string, unknown> = {
    isConnected: true,
    dataset: {
      mermaidBlock: '1',
      mermaidState: 'pending',
      mermaidView: 'diagram',
      codeIndex: '0'
    } as Record<string, string>,
    classList: {
      add: (...names: string[]) => names.forEach((n) => classes.add(n)),
      remove: (...names: string[]) => names.forEach((n) => classes.delete(n)),
      has: (name: string) => classes.has(name)
    },
    matches: (sel: string) => sel === '[data-mermaid-block="1"]',
    closest: () => null,
    querySelector: (sel: string) => {
      if (sel === '.md-mermaid-stage') return stage
      if (sel === '.md-mermaid-error') return errorEl
      if (sel === 'button[data-mermaid-toggle="1"]') return toggleBtn
      if (sel === 'button[data-mermaid-zoom="reset"]') return resetBtn
      if (sel === 'pre.md-mermaid-source code') return codeEl
      return null
    }
  }
  return {
    block: block as unknown as HTMLElement,
    stage: stage as { innerHTML: string; dataset: Record<string, string> },
    errorEl,
    setConnected: (connected: boolean) => {
      block.isConnected = connected
    }
  }
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve()
  }
}

afterEach(() => {
  resetMermaidRuntimeForTests()
})

describe('Mermaid Markdown rendering support', () => {
  it('emits dedicated Mermaid container with diagram view, source fallback, zoom/toggle controls, and XSS escaping', () => {
    const md = [
      '## 一、全局进度总览',
      '',
      '```mermaid',
      'flowchart LR',
      '    P0["Phase 0<br/>治理基线<br/>✅ 已完成"] --> P1["Phase 1<br/>v1 底座<br/>🟡 自动化完/实机待补"]',
      '    P1 --> P2["Phase 2-3<br/>六层详设 & 契约v1.1<br/>✅ 已完成"]',
      '```'
    ].join('\n')

    const html = renderSafeMarkdownHtml(md)
    expect(html).toContain('class="md-code-block md-mermaid-block"')
    expect(html).toContain('data-mermaid-block="1"')
    expect(html).toContain('data-mermaid-state="pending"')
    expect(html).toContain('data-mermaid-view="diagram"')
    expect(html).toContain('data-mermaid-toggle="1"')
    expect(html).toContain('data-mermaid-zoom="out"')
    expect(html).toContain('data-mermaid-zoom="reset"')
    expect(html).toContain('data-mermaid-zoom="in"')
    expect(html).toContain('data-copy-code="1"')
    expect(html).toContain('<div class="md-mermaid-stage"')
    expect(html).toContain('<div class="md-mermaid-error" hidden></div>')
    expect(html).toContain('<pre class="md-mermaid-source"><code>')
    expect(html).toContain('&lt;br/&gt;治理基线')
    expect(html).toContain('&amp; 契约v1.1')
    expect(html).not.toContain('<script>')
  })

  it('keeps unclosed streaming mermaid blocks in source view until closed and handles empty blocks safely', () => {
    const streamingMd = ['```mermaid', 'flowchart LR', '    A --> B'].join('\n')
    const streamingHtml = renderSafeMarkdownHtml(streamingMd, { streaming: true })
    expect(streamingHtml).toContain('data-mermaid-streaming="1"')
    expect(streamingHtml).toContain('data-mermaid-state="streaming"')
    expect(streamingHtml).toContain('data-mermaid-view="source"')
    expect(streamingHtml).toContain('disabled>图表</button>')

    const closedHtml = renderSafeMarkdownHtml(`${streamingMd}\n\`\`\``, { streaming: true })
    expect(closedHtml).not.toContain('data-mermaid-streaming="1"')
    expect(closedHtml).toContain('data-mermaid-state="pending"')
    expect(closedHtml).toContain('data-mermaid-view="diagram"')

    const emptyHtml = renderSafeMarkdownHtml('```mermaid\n   \n```')
    expect(emptyHtml).toContain('data-mermaid-state="empty"')
    expect(emptyHtml).toContain('data-mermaid-view="source"')
  })

  it('does not apply generic code-block collapse truncation to long mermaid diagrams', () => {
    const lines = [
      'flowchart TD',
      ...Array.from({ length: CODE_BLOCK_COLLAPSE_LINES + 10 }, (_, i) => `    N${i} --> N${i + 1}`)
    ]
    const html = renderSafeMarkdownHtml(`\`\`\`mermaid\n${lines.join('\n')}\n\`\`\``)
    expect(html).toContain('data-mermaid-block="1"')
    expect(html).not.toContain('is-collapsible')
    expect(html).not.toContain('data-toggle-code-collapse="1"')
  })

  it('builds strict, theme-aware Mermaid configs and provides safe helper primitives', () => {
    const darkCfg = buildMermaidConfig('dark')
    const lightCfg = buildMermaidConfig('light')

    expect(darkCfg.startOnLoad).toBe(false)
    expect(darkCfg.securityLevel).toBe('strict')
    expect(darkCfg.suppressErrorRendering).toBe(true)
    expect(darkCfg.flowchart?.htmlLabels).toBe(true)
    expect(darkCfg.flowchart?.useMaxWidth).toBe(false)
    expect(darkCfg.themeVariables?.darkMode).toBe(true)
    expect(lightCfg.themeVariables?.darkMode).toBe(false)
    expect(darkCfg.themeVariables?.background).not.toBe(lightCfg.themeVariables?.background)

    expect(clampMermaidZoom(0.1)).toBe(0.5)
    expect(clampMermaidZoom(1.25)).toBe(1.25)
    expect(clampMermaidZoom(5)).toBe(2)
    expect(clampMermaidZoom(Number.NaN)).toBe(1)

    expect(formatMermaidErrorMessage(new Error('Parse error on line 2\nExpecting ARROW\nExtra detail'))).toBe(
      'Parse error on line 2 | Expecting ARROW'
    )

    const rewritten = rewriteMermaidSvgIds(
      '<svg id="patchbay-mermaid-1"><style>#patchbay-mermaid-1 .node{}</style><marker id="patchbay-mermaid-1_arrow"/></svg>',
      'patchbay-mermaid-1',
      'patchbay-mermaid-9'
    )
    expect(rewritten).toContain('id="patchbay-mermaid-9"')
    expect(rewritten).toContain('#patchbay-mermaid-9 .node')
    expect(rewritten).toContain('id="patchbay-mermaid-9_arrow"')
    expect(rewritten).not.toContain('patchbay-mermaid-1')
  })

  it('wires installMermaidDomRuntime in renderer entry and defines Mermaid layout/visibility CSS rules', () => {
    const mainSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/main.tsx'),
      'utf8'
    )
    expect(mainSrc).toContain("import { installMermaidDomRuntime } from './utils/mermaidRenderer'")
    expect(mainSrc).toContain('installMermaidDomRuntime()')

    const css = readRendererStyles()
    expect(css).toContain('.md-mermaid-stage')
    expect(css).toContain('.md-mermaid-error')
    expect(css).toContain(".md-mermaid-block[data-mermaid-view='diagram'] .md-mermaid-source")
    expect(css).toContain(".md-mermaid-block[data-mermaid-view='source'] .md-mermaid-stage")
  })

  it('recovers from transient mermaid loader failures instead of permanently caching rejected promises', async () => {
    const prevDoc = (globalThis as Record<string, unknown>).document
    ;(globalThis as Record<string, unknown>).document = {
      documentElement: { getAttribute: () => 'dark' },
      getElementById: () => null,
      querySelectorAll: () => []
    }
    try {
      const initialize = vi.fn()
      const render = vi.fn(async (id: string) => ({
        svg: `<svg id="${id}" viewBox="0 0 200 100"><g>ok</g></svg>`
      }))
      let attempts = 0
      setMermaidLoaderForTests(async () => {
        attempts++
        if (attempts === 1) throw new Error('network chunk failed')
        return { initialize, render } as unknown as typeof import('mermaid')['default']
      })

      const first = createFakeMermaidBlock('flowchart LR\n  A --> B')
      renderMermaidBlocksInContainer(
        { querySelectorAll: () => [first.block] } as unknown as ParentNode,
        { theme: 'dark' }
      )
      await flushMicrotasks()
      expect(first.block.dataset.mermaidState).toBe('error')
      expect(first.errorEl.textContent).toContain('network chunk failed')

      // Retrying after transient chunk failure should re-invoke loader and succeed
      renderMermaidBlocksInContainer(
        { querySelectorAll: () => [first.block] } as unknown as ParentNode,
        { theme: 'dark', force: true }
      )
      await flushMicrotasks()
      expect(attempts).toBe(2)
      expect(first.block.dataset.mermaidState).toBe('rendered')
      expect(first.stage.innerHTML).toContain('<svg')
    } finally {
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document
      else (globalThis as Record<string, unknown>).document = prevDoc
    }
  })

  it('prevents stale dark-theme async render from overwriting a block that already switched to light theme', async () => {
    let currentTheme: 'dark' | 'light' = 'dark'
    const prevDoc = (globalThis as Record<string, unknown>).document
    ;(globalThis as Record<string, unknown>).document = {
      documentElement: { getAttribute: () => currentTheme },
      getElementById: () => null,
      querySelectorAll: () => []
    }
    try {
      const initialize = vi.fn()
      let resolveDarkRender!: (res: { svg: string }) => void
      const render = vi.fn((id: string) => {
        if (currentTheme === 'light') {
          return Promise.resolve({ svg: `<svg id="${id}" data-theme-mark="light"></svg>` })
        }
        return new Promise<{ svg: string }>((resolve) => {
          resolveDarkRender = resolve
        })
      })
      setMermaidLoaderForTests(
        async () => ({ initialize, render }) as unknown as typeof import('mermaid')['default']
      )

      const src = 'flowchart LR\n  X --> Y'
      // Pre-warm light cache via a separate block
      currentTheme = 'light'
      const warmLight = createFakeMermaidBlock(src)
      renderMermaidBlocksInContainer(
        { querySelectorAll: () => [warmLight.block] } as unknown as ParentNode,
        { theme: 'light' }
      )
      await flushMicrotasks()
      expect(warmLight.stage.innerHTML).toContain('data-theme-mark="light"')

      // Start uncached dark render on target block
      currentTheme = 'dark'
      const target = createFakeMermaidBlock(src)
      renderMermaidBlocksInContainer(
        { querySelectorAll: () => [target.block] } as unknown as ParentNode,
        { theme: 'dark' }
      )
      await flushMicrotasks()
      expect(target.block.dataset.mermaidState).toBe('rendering')

      // User switches back to light while dark render is still in flight -> sync cache hit applies light SVG
      currentTheme = 'light'
      renderMermaidBlocksInContainer(
        { querySelectorAll: () => [target.block] } as unknown as ParentNode,
        { theme: 'light', force: true }
      )
      expect(target.block.dataset.mermaidTheme).toBe('light')
      expect(target.stage.innerHTML).toContain('data-theme-mark="light"')

      // Now the stale dark render resolves -> must NOT overwrite the light SVG or theme attribute
      resolveDarkRender({ svg: '<svg id="stale" data-theme-mark="dark"></svg>' })
      await flushMicrotasks()
      expect(target.block.dataset.mermaidTheme).toBe('light')
      expect(target.stage.innerHTML).toContain('data-theme-mark="light"')
      expect(target.stage.innerHTML).not.toContain('data-theme-mark="dark"')
    } finally {
      if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document
      else (globalThis as Record<string, unknown>).document = prevDoc
    }
  })
})
