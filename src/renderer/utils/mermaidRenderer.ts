import type { MermaidConfig } from 'mermaid'

export type MermaidThemeMode = 'dark' | 'light'

type MermaidApi = typeof import('mermaid')['default']

interface CachedMermaidEntry {
  renderId: string
  svg: string
}

interface StoredBlockUiPrefs {
  view?: 'diagram' | 'source'
  zoom?: number
}

const MAX_SVG_CACHE_ENTRIES = 128
const MAX_UI_PREF_ENTRIES = 64
const MIN_MERMAID_ZOOM = 0.5
const MAX_MERMAID_ZOOM = 2.0
const MERMAID_ZOOM_STEP = 0.25

const svgCache = new Map<string, CachedMermaidEntry>()
const blockUiPrefs = new Map<string, StoredBlockUiPrefs>()
const blockRenderTokens = new WeakMap<HTMLElement, number>()

let mermaidLoaderPromise: Promise<MermaidApi> | null = null
let mermaidLoaderOverrideForTests: (() => Promise<MermaidApi>) | null = null
let initializedTheme: MermaidThemeMode | null = null
let renderSequence = 0
let renderTokenSeq = 0
let renderQueue: Promise<void> = Promise.resolve()
let activeRuntimeCleanup: (() => void) | null = null

export function resolveMermaidTheme(root?: Element | null): MermaidThemeMode {
  const target = root ?? (typeof document !== 'undefined' ? document.documentElement : null)
  const attr = target?.getAttribute('data-theme')
  return attr === 'light' ? 'light' : 'dark'
}

export function clampMermaidZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1
  const snapped = Math.round(zoom * 100) / 100
  return Math.min(MAX_MERMAID_ZOOM, Math.max(MIN_MERMAID_ZOOM, snapped))
}

export function buildMermaidConfig(theme: MermaidThemeMode): MermaidConfig {
  const isLight = theme === 'light'
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    theme: 'base',
    themeVariables: isLight
      ? {
          darkMode: false,
          background: '#f6f8fa',
          fontFamily:
            "Inter, 'Segoe UI', system-ui, -apple-system, 'Microsoft YaHei', sans-serif",
          fontSize: '13px',
          primaryColor: '#ffffff',
          primaryTextColor: '#0f172a',
          primaryBorderColor: '#3b82f6',
          secondaryColor: '#f1f5f9',
          secondaryTextColor: '#1e293b',
          secondaryBorderColor: '#94a3b8',
          tertiaryColor: '#eef2f7',
          tertiaryTextColor: '#334155',
          tertiaryBorderColor: '#cbd5e1',
          lineColor: '#64748b',
          textColor: '#1e293b',
          mainBkg: '#ffffff',
          nodeBorder: '#3b82f6',
          clusterBkg: '#f1f5f9',
          clusterBorder: '#cbd5e1',
          titleColor: '#0f172a',
          edgeLabelBackground: '#ffffff',
          actorBkg: '#ffffff',
          actorBorder: '#3b82f6',
          actorTextColor: '#0f172a',
          actorLineColor: '#94a3b8',
          signalColor: '#334155',
          signalTextColor: '#0f172a',
          labelBoxBkgColor: '#f8fafc',
          labelBoxBorderColor: '#cbd5e1',
          labelTextColor: '#1e293b',
          noteBkgColor: '#fefce8',
          noteBorderColor: '#d97706',
          noteTextColor: '#854d0e'
        }
      : {
          darkMode: true,
          background: '#0c0d11',
          fontFamily:
            "Inter, 'Segoe UI', system-ui, -apple-system, 'Microsoft YaHei', sans-serif",
          fontSize: '13px',
          primaryColor: '#1b2230',
          primaryTextColor: '#eef2f8',
          primaryBorderColor: '#4f8cff',
          secondaryColor: '#171d29',
          secondaryTextColor: '#dbe4f2',
          secondaryBorderColor: '#3b4a66',
          tertiaryColor: '#141923',
          tertiaryTextColor: '#cbd5e1',
          tertiaryBorderColor: '#334155',
          lineColor: '#7c93b8',
          textColor: '#e2e8f0',
          mainBkg: '#1b2230',
          nodeBorder: '#4f8cff',
          clusterBkg: '#121620',
          clusterBorder: '#334155',
          titleColor: '#f3f4f6',
          edgeLabelBackground: '#11151e',
          actorBkg: '#1b2230',
          actorBorder: '#4f8cff',
          actorTextColor: '#eef2f8',
          actorLineColor: '#64748b',
          signalColor: '#cbd5e1',
          signalTextColor: '#e2e8f0',
          labelBoxBkgColor: '#161b26',
          labelBoxBorderColor: '#3b4a66',
          labelTextColor: '#e2e8f0',
          noteBkgColor: '#242014',
          noteBorderColor: '#d97706',
          noteTextColor: '#fde68a'
        },
    flowchart: {
      htmlLabels: true,
      useMaxWidth: false,
      curve: 'basis',
      padding: 14,
      nodeSpacing: 36,
      rankSpacing: 44
    },
    sequence: {
      useMaxWidth: false
    },
    state: {
      useMaxWidth: false
    },
    class: {
      useMaxWidth: false
    },
    er: {
      useMaxWidth: false
    }
  }
}

export function formatMermaidErrorMessage(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '未知渲染错误'
  const compact = raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 2)
    .join(' | ')
  if (!compact) return '语法解析失败'
  return compact.length > 220 ? `${compact.slice(0, 217)}...` : compact
}

export function rewriteMermaidSvgIds(svg: string, fromId: string, toId: string): string {
  if (!svg || !fromId || !toId || fromId === toId) return svg
  return svg.split(fromId).join(toId)
}

function hashSourceKey(source: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < source.length; i++) {
    const ch = source.charCodeAt(i)
    h1 ^= ch
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= ch
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}-${source.length}`
}

function makeCacheKey(theme: MermaidThemeMode, source: string): string {
  return `${theme}\0${source}`
}

function getCachedSvg(theme: MermaidThemeMode, source: string): CachedMermaidEntry | null {
  const key = makeCacheKey(theme, source)
  const hit = svgCache.get(key)
  if (!hit) return null
  svgCache.delete(key)
  svgCache.set(key, hit)
  return hit
}

function setCachedSvg(theme: MermaidThemeMode, source: string, entry: CachedMermaidEntry): void {
  const key = makeCacheKey(theme, source)
  if (svgCache.has(key)) {
    svgCache.delete(key)
  } else if (svgCache.size >= MAX_SVG_CACHE_ENTRIES) {
    const oldest = svgCache.keys().next().value
    if (oldest !== undefined) svgCache.delete(oldest)
  }
  svgCache.set(key, entry)
}

function getBlockPrefKey(block: HTMLElement, source: string): string {
  const scopeEl = block.closest<HTMLElement>('[data-code-scope-id]')
  const scopeId = scopeEl?.dataset.codeScopeId ?? ''
  const codeIndex = block.dataset.codeIndex ?? ''
  return `${scopeId}|${codeIndex}|${hashSourceKey(source)}`
}

function saveBlockUiPref(prefKey: string, patch: StoredBlockUiPrefs): void {
  const prev = blockUiPrefs.get(prefKey) ?? {}
  if (blockUiPrefs.has(prefKey)) {
    blockUiPrefs.delete(prefKey)
  } else if (blockUiPrefs.size >= MAX_UI_PREF_ENTRIES) {
    const oldest = blockUiPrefs.keys().next().value
    if (oldest !== undefined) blockUiPrefs.delete(oldest)
  }
  blockUiPrefs.set(prefKey, { ...prev, ...patch })
}

async function loadMermaid(): Promise<MermaidApi> {
  if (!mermaidLoaderPromise) {
    const loader = mermaidLoaderOverrideForTests ?? (() => import('mermaid').then((mod) => mod.default))
    mermaidLoaderPromise = loader().catch((err) => {
      mermaidLoaderPromise = null
      throw err
    })
  }
  return mermaidLoaderPromise
}

function cleanupMermaidTempNodes(renderId: string): void {
  if (typeof document === 'undefined') return
  const tempIds = [`d${renderId}`, renderId]
  for (const id of tempIds) {
    const el = document.getElementById(id)
    if (el && !el.closest('[data-mermaid-block="1"]')) {
      el.remove()
    }
  }
}

function extractSvgIntrinsicWidth(svgEl: SVGElement): number {
  const viewBox = svgEl.getAttribute('viewBox')
  if (viewBox) {
    const parts = viewBox
      .trim()
      .split(/[\s,]+/)
      .map((part) => Number.parseFloat(part))
    if (parts.length === 4 && Number.isFinite(parts[2]) && parts[2]! > 0) {
      return parts[2]!
    }
  }
  const rawWidth = svgEl.getAttribute('width')
  if (rawWidth && !rawWidth.endsWith('%')) {
    const parsed = Number.parseFloat(rawWidth)
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed
    }
  }
  return 0
}

function applyZoomToBlock(block: HTMLElement, rawZoom: number): void {
  const zoom = clampMermaidZoom(rawZoom)
  block.dataset.mermaidZoom = String(zoom)
  const resetBtn = block.querySelector<HTMLButtonElement>('button[data-mermaid-zoom="reset"]')
  if (resetBtn) {
    resetBtn.textContent = `${Math.round(zoom * 100)}%`
  }
  const stage = block.querySelector<HTMLElement>('.md-mermaid-stage')
  const svgEl = stage?.querySelector<SVGElement>('svg')
  if (!stage || !svgEl) return
  const baseWidth = Number.parseFloat(stage.dataset.mermaidBaseWidth ?? '')
  if (Number.isFinite(baseWidth) && baseWidth > 0) {
    svgEl.style.width = `${Math.round(baseWidth * zoom)}px`
    svgEl.style.maxWidth = 'none'
    svgEl.style.height = 'auto'
    svgEl.style.transform = ''
    svgEl.style.transformOrigin = ''
  } else if (zoom !== 1) {
    svgEl.style.transform = `scale(${zoom})`
    svgEl.style.transformOrigin = 'top left'
  } else {
    svgEl.style.transform = ''
    svgEl.style.transformOrigin = ''
  }
}

function syncToggleButton(block: HTMLElement): void {
  const toggleBtn = block.querySelector<HTMLButtonElement>('button[data-mermaid-toggle="1"]')
  if (!toggleBtn) return
  const state = block.dataset.mermaidState
  const view = block.dataset.mermaidView === 'source' ? 'source' : 'diagram'
  const disabled = state === 'streaming' || state === 'empty' || state === 'error'
  toggleBtn.disabled = disabled
  toggleBtn.textContent = view === 'diagram' ? '源码' : '图表'
  toggleBtn.setAttribute('aria-pressed', String(view === 'source'))
}

function applyRenderedSvgToBlock(
  block: HTMLElement,
  entry: CachedMermaidEntry,
  theme: MermaidThemeMode,
  source: string
): void {
  const stage = block.querySelector<HTMLElement>('.md-mermaid-stage')
  const errorEl = block.querySelector<HTMLElement>('.md-mermaid-error')
  if (!stage) return

  // Bump per-block render token so any older in-flight async render for this block becomes stale
  blockRenderTokens.set(block, ++renderTokenSeq)

  const freshId = `patchbay-mermaid-${++renderSequence}`
  const isolatedSvg = rewriteMermaidSvgIds(entry.svg, entry.renderId, freshId)

  stage.innerHTML = isolatedSvg
  const svgEl = stage.querySelector<SVGElement>('svg')
  if (svgEl) {
    const baseWidth = extractSvgIntrinsicWidth(svgEl)
    if (baseWidth > 0) {
      stage.dataset.mermaidBaseWidth = String(baseWidth)
    } else {
      delete stage.dataset.mermaidBaseWidth
    }
  }

  if (errorEl) {
    errorEl.textContent = ''
    errorEl.hidden = true
  }

  const prefKey = getBlockPrefKey(block, source)
  const savedPref = blockUiPrefs.get(prefKey)
  const targetView = savedPref?.view ?? 'diagram'
  const targetZoom = savedPref?.zoom ?? 1

  block.dataset.mermaidState = 'rendered'
  block.dataset.mermaidTheme = theme
  block.dataset.mermaidSourceHash = hashSourceKey(source)
  block.dataset.mermaidView = targetView
  block.classList.remove('is-mermaid-loading', 'is-mermaid-error')
  syncToggleButton(block)
  applyZoomToBlock(block, targetZoom)
}

function applyErrorToBlock(
  block: HTMLElement,
  error: unknown,
  theme: MermaidThemeMode,
  source: string
): void {
  const stage = block.querySelector<HTMLElement>('.md-mermaid-stage')
  const errorEl = block.querySelector<HTMLElement>('.md-mermaid-error')
  if (stage) {
    stage.innerHTML = ''
    delete stage.dataset.mermaidBaseWidth
  }
  if (errorEl) {
    errorEl.textContent = `Mermaid 渲染失败，已回退至源码：${formatMermaidErrorMessage(error)}`
    errorEl.hidden = false
  }
  block.dataset.mermaidState = 'error'
  block.dataset.mermaidTheme = theme
  block.dataset.mermaidSourceHash = hashSourceKey(source)
  block.dataset.mermaidView = 'source'
  block.classList.remove('is-mermaid-loading')
  block.classList.add('is-mermaid-error')
  syncToggleButton(block)
}

function backfillDisconnectedStreamingMatches(
  entry: CachedMermaidEntry,
  theme: MermaidThemeMode,
  source: string,
  sourceHash: string
): void {
  if (typeof document === 'undefined' || resolveMermaidTheme() !== theme) return
  const liveBlocks = document.querySelectorAll<HTMLElement>(
    '[data-mermaid-block="1"][data-mermaid-state="pending"], [data-mermaid-block="1"][data-mermaid-state="rendering"]'
  )
  for (let i = 0; i < liveBlocks.length; i++) {
    const candidate = liveBlocks[i]!
    if (candidate.dataset.mermaidStreaming === '1') continue
    const candidateSource = candidate.querySelector('pre.md-mermaid-source code')?.textContent ?? ''
    if (candidateSource === source && hashSourceKey(candidateSource) === sourceHash) {
      applyRenderedSvgToBlock(candidate, entry, theme, source)
    }
  }
}

function enqueueMermaidRender(
  block: HTMLElement,
  source: string,
  sourceHash: string,
  theme: MermaidThemeMode
): void {
  const token = ++renderTokenSeq
  blockRenderTokens.set(block, token)
  block.dataset.mermaidState = 'rendering'
  block.dataset.mermaidTheme = theme
  block.dataset.mermaidSourceHash = sourceHash
  block.classList.add('is-mermaid-loading')

  renderQueue = renderQueue
    .catch(() => undefined)
    .then(async () => {
      if (!block.isConnected) return
      if (block.dataset.mermaidStreaming === '1') return
      if (blockRenderTokens.get(block) !== token) return
      const currentTheme = resolveMermaidTheme()
      const currentSource = block.querySelector('pre.md-mermaid-source code')?.textContent ?? ''
      if (currentTheme !== theme || hashSourceKey(currentSource) !== sourceHash) {
        hydrateMermaidBlock(block, currentTheme, true)
        return
      }

      const cachedAfterWait = getCachedSvg(theme, source)
      if (cachedAfterWait) {
        applyRenderedSvgToBlock(block, cachedAfterWait, theme, source)
        return
      }

      const renderId = `patchbay-mermaid-${++renderSequence}`
      try {
        const mermaid = await loadMermaid()
        if (initializedTheme !== theme) {
          mermaid.initialize(buildMermaidConfig(theme))
          initializedTheme = theme
        }
        const rendered = await mermaid.render(renderId, source)
        const svg = rendered?.svg ?? ''
        if (!svg || !svg.includes('<svg')) {
          throw new Error('Mermaid 未返回有效 SVG 输出')
        }
        const entry: CachedMermaidEntry = { renderId, svg }
        setCachedSvg(theme, source, entry)

        const postTheme = resolveMermaidTheme()
        const postSource = block.querySelector('pre.md-mermaid-source code')?.textContent ?? ''
        const stillCurrent =
          block.isConnected &&
          block.dataset.mermaidStreaming !== '1' &&
          blockRenderTokens.get(block) === token &&
          postTheme === theme &&
          block.dataset.mermaidTheme === theme &&
          hashSourceKey(postSource) === sourceHash

        if (stillCurrent) {
          applyRenderedSvgToBlock(block, entry, theme, source)
        } else if (!block.isConnected) {
          backfillDisconnectedStreamingMatches(entry, theme, source, sourceHash)
        } else if (
          block.dataset.mermaidStreaming !== '1' &&
          blockRenderTokens.get(block) === token &&
          (postTheme !== theme || hashSourceKey(postSource) !== sourceHash)
        ) {
          hydrateMermaidBlock(block, postTheme, true)
        }
      } catch (err) {
        const postTheme = resolveMermaidTheme()
        const postSource = block.querySelector('pre.md-mermaid-source code')?.textContent ?? ''
        const stillCurrent =
          block.isConnected &&
          block.dataset.mermaidStreaming !== '1' &&
          blockRenderTokens.get(block) === token &&
          postTheme === theme &&
          block.dataset.mermaidTheme === theme &&
          hashSourceKey(postSource) === sourceHash
        if (!stillCurrent) return
        applyErrorToBlock(block, err, theme, source)
      } finally {
        cleanupMermaidTempNodes(renderId)
      }
    })
}

function hydrateMermaidBlock(
  block: HTMLElement,
  theme: MermaidThemeMode,
  force = false
): void {
  if (block.dataset.mermaidStreaming === '1') {
    syncToggleButton(block)
    return
  }
  const source = block.querySelector('pre.md-mermaid-source code')?.textContent ?? ''
  if (!source.trim()) {
    block.dataset.mermaidState = 'empty'
    block.dataset.mermaidView = 'source'
    syncToggleButton(block)
    return
  }

  const sourceHash = hashSourceKey(source)
  const state = block.dataset.mermaidState
  if (
    !force &&
    block.dataset.mermaidTheme === theme &&
    block.dataset.mermaidSourceHash === sourceHash &&
    (state === 'rendered' || state === 'rendering' || state === 'error')
  ) {
    return
  }

  const cached = getCachedSvg(theme, source)
  if (cached) {
    applyRenderedSvgToBlock(block, cached, theme, source)
    return
  }

  enqueueMermaidRender(block, source, sourceHash, theme)
}

export function renderMermaidBlocksInContainer(
  root: ParentNode,
  opts?: { force?: boolean; theme?: MermaidThemeMode }
): void {
  const theme = opts?.theme ?? resolveMermaidTheme()
  const force = Boolean(opts?.force)
  if (
    typeof HTMLElement !== 'undefined' &&
    root instanceof HTMLElement &&
    root.matches('[data-mermaid-block="1"]')
  ) {
    hydrateMermaidBlock(root, theme, force)
    return
  }
  const blocks = root.querySelectorAll<HTMLElement>('[data-mermaid-block="1"]')
  for (let i = 0; i < blocks.length; i++) {
    hydrateMermaidBlock(blocks[i]!, theme, force)
  }
}

function handleMermaidDelegatedClick(event: MouseEvent): void {
  const target = event.target
  if (!(target instanceof Element)) return

  const toggleBtn = target.closest<HTMLButtonElement>('button[data-mermaid-toggle="1"]')
  if (toggleBtn) {
    if (toggleBtn.disabled) return
    event.preventDefault()
    event.stopPropagation()
    const block = toggleBtn.closest<HTMLElement>('[data-mermaid-block="1"]')
    if (!block) return
    const nextView = block.dataset.mermaidView === 'source' ? 'diagram' : 'source'
    block.dataset.mermaidView = nextView
    syncToggleButton(block)
    const source = block.querySelector('pre.md-mermaid-source code')?.textContent ?? ''
    if (source) {
      saveBlockUiPref(getBlockPrefKey(block, source), { view: nextView })
    }
    if (nextView === 'diagram' && block.dataset.mermaidState !== 'rendered') {
      hydrateMermaidBlock(block, resolveMermaidTheme(), true)
    }
    return
  }

  const zoomBtn = target.closest<HTMLButtonElement>('button[data-mermaid-zoom]')
  if (zoomBtn) {
    event.preventDefault()
    event.stopPropagation()
    const block = zoomBtn.closest<HTMLElement>('[data-mermaid-block="1"]')
    if (!block || block.dataset.mermaidState !== 'rendered') return
    const action = zoomBtn.dataset.mermaidZoom
    const currentZoom = Number.parseFloat(block.dataset.mermaidZoom ?? '1') || 1
    const nextZoom =
      action === 'in'
        ? clampMermaidZoom(currentZoom + MERMAID_ZOOM_STEP)
        : action === 'out'
          ? clampMermaidZoom(currentZoom - MERMAID_ZOOM_STEP)
          : 1
    applyZoomToBlock(block, nextZoom)
    const source = block.querySelector('pre.md-mermaid-source code')?.textContent ?? ''
    if (source) {
      saveBlockUiPref(getBlockPrefKey(block, source), { zoom: nextZoom })
    }
  }
}

export function installMermaidDomRuntime(): () => void {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
    return () => undefined
  }
  if (activeRuntimeCleanup) {
    return activeRuntimeCleanup
  }

  const scanRoot = document.body ?? document.documentElement
  renderMermaidBlocksInContainer(scanRoot)

  const domObserver = new MutationObserver((mutations) => {
    const theme = resolveMermaidTheme()
    const discovered = new Set<HTMLElement>()
    for (const mutation of mutations) {
      if (mutation.type !== 'childList' || mutation.addedNodes.length === 0) continue
      const targetEl = mutation.target instanceof Element ? mutation.target : null
      if (targetEl?.closest('.md-mermaid-stage, .xterm, .cm-editor')) continue
      for (let i = 0; i < mutation.addedNodes.length; i++) {
        const node = mutation.addedNodes[i]
        if (!(node instanceof HTMLElement)) continue
        if (node.matches('[data-mermaid-block="1"]')) {
          discovered.add(node)
          continue
        }
        if (node.querySelector('[data-mermaid-block="1"]')) {
          const nested = node.querySelectorAll<HTMLElement>('[data-mermaid-block="1"]')
          for (let j = 0; j < nested.length; j++) {
            discovered.add(nested[j]!)
          }
        }
      }
    }
    for (const block of discovered) {
      hydrateMermaidBlock(block, theme)
    }
  })

  domObserver.observe(scanRoot, { childList: true, subtree: true })

  let lastObservedTheme = resolveMermaidTheme()
  const themeObserver = new MutationObserver(() => {
    const nextTheme = resolveMermaidTheme()
    if (nextTheme === lastObservedTheme) return
    lastObservedTheme = nextTheme
    renderMermaidBlocksInContainer(scanRoot, { force: true, theme: nextTheme })
  })
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme']
  })

  document.addEventListener('click', handleMermaidDelegatedClick, true)

  const cleanup = () => {
    domObserver.disconnect()
    themeObserver.disconnect()
    document.removeEventListener('click', handleMermaidDelegatedClick, true)
    if (activeRuntimeCleanup === cleanup) {
      activeRuntimeCleanup = null
    }
  }
  activeRuntimeCleanup = cleanup
  return cleanup
}

export function setMermaidLoaderForTests(loader: (() => Promise<MermaidApi>) | null): void {
  mermaidLoaderOverrideForTests = loader
  mermaidLoaderPromise = null
}

export function resetMermaidRuntimeForTests(): void {
  activeRuntimeCleanup?.()
  svgCache.clear()
  blockUiPrefs.clear()
  initializedTheme = null
  mermaidLoaderPromise = null
  mermaidLoaderOverrideForTests = null
  renderSequence = 0
  renderTokenSeq = 0
  renderQueue = Promise.resolve()
}
