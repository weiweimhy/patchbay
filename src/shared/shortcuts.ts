export type TabIndexModifier = 'ctrl+alt' | 'ctrl' | 'off'

export type ShortcutLayerGroup = 'global' | 'panels' | 'tabs' | 'diff' | 'terminal'

export type ShortcutActionId =
  // Layer 1: 全局布局与导航
  | 'openSettings'
  | 'toggleLeftPane'
  | 'focusSidebarSearch'
  | 'toggleRightPane'
  | 'toggleTerminal'
  | 'togglePluginDock'
  // Layer 2: 右侧工作台一级面板（按界面从左到右 1-4 严格对齐）
  | 'focusFiles'
  | 'focusVcs'
  | 'focusDiff'
  | 'focusTerminal'
  // Layer 3: 通用子标签页操作（Diff / 文件预览 / 终端 / VCS 通用）
  | 'tabNext'
  | 'tabPrev'
  | 'tabClose'
  // Layer 4: Diff 与代码审阅导航
  | 'diffNextHunk'
  | 'diffPrevHunk'
  | 'diffNextFile'
  | 'diffPrevFile'
  // Layer 5: 集成终端类原生快捷键
  | 'terminalNewTab'
  | 'terminalCloseTab'
  | 'terminalFind'
  | 'terminalClear'
  | 'terminalSelectAll'
  | 'terminalScrollBottom'

export interface ShortcutSettings {
  openSettings: string
  toggleLeftPane: string
  focusSidebarSearch: string
  toggleRightPane: string
  toggleTerminal: string
  togglePluginDock: string
  focusFiles: string
  focusVcs: string
  focusDiff: string
  focusTerminal: string
  tabNext: string
  tabPrev: string
  tabClose: string
  tabIndexModifier: TabIndexModifier
  diffNextHunk: string
  diffPrevHunk: string
  diffNextFile: string
  diffPrevFile: string
  terminalNewTab: string
  terminalCloseTab: string
  terminalFind: string
  terminalClear: string
  terminalSelectAll: string
  terminalScrollBottom: string
}

export const DEFAULT_SHORTCUT_SETTINGS: ShortcutSettings = {
  // Layer 1: VS Code / Cursor / Linear 主流全局布局认知
  openSettings: 'Ctrl+,',
  toggleLeftPane: 'Ctrl+B',
  focusSidebarSearch: 'Ctrl+K',
  toggleRightPane: 'Ctrl+J',
  toggleTerminal: 'Ctrl+`',
  togglePluginDock: 'Alt+P',
  // Layer 2: 严格对齐右栏从左到右视觉顺序（文件树 / VCS / Diff / 终端）
  focusFiles: 'Alt+1',
  focusVcs: 'Alt+2',
  focusDiff: 'Alt+3',
  focusTerminal: 'Alt+4',
  // Layer 3: Chrome / VS Code / Windows Terminal 通用子标签认知
  tabNext: 'Ctrl+Tab',
  tabPrev: 'Ctrl+Shift+Tab',
  tabClose: 'Ctrl+W',
  tabIndexModifier: 'ctrl+alt',
  // Layer 4: IDE / VS Code Diff 审阅导航
  diffNextHunk: 'F7',
  diffPrevHunk: 'Shift+F7',
  diffNextFile: 'Ctrl+PageDown',
  diffPrevFile: 'Ctrl+PageUp',
  // Layer 5: Windows Terminal / Linux Terminal / VS Code 原生终端习惯
  terminalNewTab: 'Ctrl+Shift+T',
  terminalCloseTab: 'Ctrl+Shift+W',
  terminalFind: 'Ctrl+Shift+F',
  terminalClear: 'Ctrl+Shift+K',
  terminalSelectAll: 'Ctrl+Shift+A',
  terminalScrollBottom: 'Ctrl+Shift+End'
}

export const SHORTCUT_ACTION_IDS: readonly ShortcutActionId[] = [
  'openSettings',
  'toggleLeftPane',
  'focusSidebarSearch',
  'toggleRightPane',
  'toggleTerminal',
  'togglePluginDock',
  'focusFiles',
  'focusVcs',
  'focusDiff',
  'focusTerminal',
  'tabNext',
  'tabPrev',
  'tabClose',
  'diffNextHunk',
  'diffPrevHunk',
  'diffNextFile',
  'diffPrevFile',
  'terminalNewTab',
  'terminalCloseTab',
  'terminalFind',
  'terminalClear',
  'terminalSelectAll',
  'terminalScrollBottom'
]

export interface ShortcutLayerGroupMeta {
  id: ShortcutLayerGroup
  layerLabel: string
  title: string
  subtitle: string
}

export const SHORTCUT_LAYER_GROUPS: ReadonlyArray<ShortcutLayerGroupMeta> = [
  {
    id: 'global',
    layerLabel: '第 1 层',
    title: '全局布局与导航',
    subtitle: '对齐 VS Code / Cursor / Linear 主流工作台习惯，控制三栏显隐、搜索与设置'
  },
  {
    id: 'panels',
    layerLabel: '第 2 层',
    title: '右侧工作台一级面板',
    subtitle: '严格按右栏从左到右视觉顺序（文件树 → VCS → Diff → 终端）一键直达'
  },
  {
    id: 'tabs',
    layerLabel: '第 3 层',
    title: '通用子标签切换（Diff / 预览 / 终端 / VCS）',
    subtitle: '对齐浏览器与 IDE 标签操作习惯；Ctrl+W 仅关 Diff/预览标签，绝不抢占终端 Shell 删词'
  },
  {
    id: 'diff',
    layerLabel: '第 4 层',
    title: 'Diff 与代码审阅导航',
    subtitle: '在改动块与会话改动文件间快速穿梭（正文内仍支持 Tab / Shift+Tab、Alt+Enter 接受）'
  },
  {
    id: 'terminal',
    layerLabel: '第 5 层',
    title: '集成终端类原生快捷键',
    subtitle: '对齐 Windows Terminal / Linux 终端习惯，完整保留 Ctrl+R / Ctrl+W / Ctrl+L 直通 Shell'
  }
]

export interface ShortcutActionMeta {
  id: ShortcutActionId
  group: ShortcutLayerGroup
  label: string
  description: string
  defaultBinding: string
}

export const SHORTCUT_ACTION_META: ReadonlyArray<ShortcutActionMeta> = [
  // Layer 1
  {
    id: 'openSettings',
    group: 'global',
    label: '打开设置中心',
    description: '对齐 VS Code / macOS 通用偏好设置快捷键',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.openSettings
  },
  {
    id: 'toggleLeftPane',
    group: 'global',
    label: '折叠 / 展开左侧项目栏',
    description: '对齐 VS Code / Cursor 主侧边栏开关（终端内自动放行给 Shell）',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.toggleLeftPane
  },
  {
    id: 'focusSidebarSearch',
    group: 'global',
    label: '聚焦左侧会话与项目搜索',
    description: '对齐 Linear / Slack / Notion 快速检索习惯（终端内放行给 Shell）',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.focusSidebarSearch
  },
  {
    id: 'toggleRightPane',
    group: 'global',
    label: '折叠 / 展开右侧工作台',
    description: '对齐 VS Code 面板区开关，快速切换专注对话与审阅视图',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.toggleRightPane
  },
  {
    id: 'toggleTerminal',
    group: 'global',
    label: '展开并直达终端 / 收起右栏',
    description: '对齐 VS Code 终端快捷键；已在终端页时再次按下则收起右栏',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.toggleTerminal
  },
  {
    id: 'togglePluginDock',
    group: 'global',
    label: '折叠 / 展开最右侧插件栏',
    description: '快速呼出或隐藏全局插件扩展抽屉',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.togglePluginDock
  },
  // Layer 2
  {
    id: 'focusFiles',
    group: 'panels',
    label: '切至「文件树」面板',
    description: '自动展开右栏并切至第 1 个一级标签（文件树）',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.focusFiles
  },
  {
    id: 'focusVcs',
    group: 'panels',
    label: '切至「VCS (Git/SVN)」面板',
    description: '自动展开右栏并切至第 2 个一级标签（VCS）',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.focusVcs
  },
  {
    id: 'focusDiff',
    group: 'panels',
    label: '切至「Diff」审阅面板',
    description: '自动展开右栏并切至第 3 个一级标签（Diff）',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.focusDiff
  },
  {
    id: 'focusTerminal',
    group: 'panels',
    label: '切至「终端」面板',
    description: '自动展开右栏并切至第 4 个一级标签（终端）',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.focusTerminal
  },
  // Layer 3
  {
    id: 'tabNext',
    group: 'tabs',
    label: '切换到下一个子标签',
    description: '适用于 Diff / 预览、终端、VCS 多子标签循环切换（绝不误触右侧栏折叠）',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.tabNext
  },
  {
    id: 'tabPrev',
    group: 'tabs',
    label: '切换到上一个子标签',
    description: '适用于 Diff / 预览、终端、VCS 反向循环切换',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.tabPrev
  },
  {
    id: 'tabClose',
    group: 'tabs',
    label: '关闭当前 Diff / 文件预览标签',
    description: '对齐浏览器与 VS Code 关标签习惯（终端内独立走 Ctrl+Shift+W，保护 Shell Ctrl+W 删词）',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.tabClose
  },
  // Layer 4
  {
    id: 'diffNextHunk',
    group: 'diff',
    label: 'Diff 跳至下一处改动块',
    description: '对齐 VS Code / JetBrains Diff 差异跳转习惯',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.diffNextHunk
  },
  {
    id: 'diffPrevHunk',
    group: 'diff',
    label: 'Diff 跳至上一处改动块',
    description: '在当前 Diff 文件中向上定位改动块',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.diffPrevHunk
  },
  {
    id: 'diffNextFile',
    group: 'diff',
    label: 'Diff 切至下一个会话改动文件',
    description: '在 Diff 正文中顺次打开下一改动文件并定位到首处改动',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.diffNextFile
  },
  {
    id: 'diffPrevFile',
    group: 'diff',
    label: 'Diff 切至上一个会话改动文件',
    description: '在 Diff 正文中逆序打开上一改动文件并定位到末处改动',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.diffPrevFile
  },
  // Layer 5
  {
    id: 'terminalNewTab',
    group: 'terminal',
    label: '新建终端标签页',
    description: '对齐 Windows Terminal / Linux 终端新建标签习惯',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.terminalNewTab
  },
  {
    id: 'terminalCloseTab',
    group: 'terminal',
    label: '关闭当前终端标签页',
    description: '类原生终端关闭标签（不占用 Shell 的 Ctrl+W 删词）',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.terminalCloseTab
  },
  {
    id: 'terminalFind',
    group: 'terminal',
    label: '终端输出查找',
    description: '打开并聚焦终端滚动缓冲区搜索栏（同时兼容 Ctrl+F）',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.terminalFind
  },
  {
    id: 'terminalClear',
    group: 'terminal',
    label: '清屏并清空回放缓冲',
    description: '对齐 VS Code / iTerm2（保留 Ctrl+L 透传给 Shell）',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.terminalClear
  },
  {
    id: 'terminalSelectAll',
    group: 'terminal',
    label: '全选终端缓冲区',
    description: '选中当前终端全部输出（保留 Ctrl+A 透传给 Shell 行首）',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.terminalSelectAll
  },
  {
    id: 'terminalScrollBottom',
    group: 'terminal',
    label: '快速滚动回终端底部',
    description: '对齐 Windows Terminal 滚动到底部（支持 Ctrl+Shift+方向/翻页滚动）',
    defaultBinding: DEFAULT_SHORTCUT_SETTINGS.terminalScrollBottom
  }
]

export interface ParsedShortcut {
  ctrl: boolean
  alt: boolean
  shift: boolean
  meta: boolean
  key: string
}

export interface ShortcutEventLike {
  key: string
  code?: string
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  metaKey: boolean
}

const MODIFIER_KEYS = new Set([
  'control',
  'ctrl',
  'shift',
  'alt',
  'option',
  'meta',
  'cmd',
  'command',
  'os',
  'super',
  'altgraph',
  'capslock',
  'numlock',
  'scrolllock',
  'process',
  'dead',
  'unidentified'
])

const CANONICAL_NAMED_KEYS: Record<string, string> = {
  tab: 'Tab',
  enter: 'Enter',
  return: 'Enter',
  escape: 'Escape',
  esc: 'Escape',
  space: 'Space',
  spacebar: 'Space',
  ' ': 'Space',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  insert: 'Insert',
  ins: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pgup: 'PageUp',
  pagedown: 'PageDown',
  pgdn: 'PageDown',
  arrowup: 'ArrowUp',
  up: 'ArrowUp',
  arrowdown: 'ArrowDown',
  down: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  left: 'ArrowLeft',
  arrowright: 'ArrowRight',
  right: 'ArrowRight',
  plus: '=',
  minus: '-',
  equal: '=',
  comma: ',',
  period: '.',
  slash: '/',
  backslash: '\\',
  semicolon: ';',
  quote: "'",
  backquote: '`',
  bracketleft: '[',
  bracketright: ']'
}

const CODE_TO_KEY: Record<string, string> = {
  Tab: 'Tab',
  Enter: 'Enter',
  NumpadEnter: 'Enter',
  Escape: 'Escape',
  Space: 'Space',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Insert: 'Insert',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  BracketLeft: '[',
  BracketRight: ']',
  Backquote: '`',
  Minus: '-',
  NumpadSubtract: '-',
  Equal: '=',
  NumpadAdd: '=',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'"
}

const SINGLE_PUNCTUATION_KEYS = new Set(['[', ']', '`', '-', '=', ',', '.', '/', '\\', ';', "'"])

const SHIFTED_SYMBOL_TO_BASE: Record<string, string> = {
  '~': '`',
  '!': '1',
  '@': '2',
  '#': '3',
  $: '4',
  '%': '5',
  '^': '6',
  '&': '7',
  '*': '8',
  '(': '9',
  ')': '0',
  _: '-',
  '+': '=',
  '{': '[',
  '}': ']',
  '|': '\\',
  ':': ';',
  '"': "'",
  '<': ',',
  '>': '.',
  '?': '/'
}

export function isFunctionKey(key: string): boolean {
  return /^F(?:[1-9]|1[0-2])$/.test(key)
}

export function normalizeCanonicalKeyToken(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const lower = trimmed.toLowerCase()
  if (MODIFIER_KEYS.has(lower)) return null

  if (/^[a-z]$/i.test(trimmed)) {
    return trimmed.toUpperCase()
  }
  if (/^[0-9]$/.test(trimmed)) {
    return trimmed
  }
  if (/^f(?:[1-9]|1[0-2])$/i.test(trimmed)) {
    return `F${trimmed.slice(1)}`
  }
  if (CANONICAL_NAMED_KEYS[lower]) {
    return CANONICAL_NAMED_KEYS[lower]
  }
  if (SINGLE_PUNCTUATION_KEYS.has(trimmed)) {
    return trimmed
  }
  if (SHIFTED_SYMBOL_TO_BASE[trimmed]) {
    return SHIFTED_SYMBOL_TO_BASE[trimmed]
  }
  return null
}

export function normalizeKeyFromEvent(input: Pick<ShortcutEventLike, 'key' | 'code'>): string | null {
  const code = typeof input.code === 'string' ? input.code.trim() : ''
  if (code) {
    const letterMatch = /^Key([A-Z])$/.exec(code)
    if (letterMatch) return letterMatch[1]
    const digitMatch = /^(?:Digit|Numpad)([0-9])$/.exec(code)
    if (digitMatch) return digitMatch[1]
    if (/^F(?:[1-9]|1[0-2])$/.test(code)) return code
    if (CODE_TO_KEY[code]) return CODE_TO_KEY[code]
  }
  if (typeof input.key !== 'string') return null
  if (input.key === ' ') return 'Space'
  return normalizeCanonicalKeyToken(input.key)
}

export function formatParsedShortcut(parsed: ParsedShortcut): string {
  const parts: string[] = []
  if (parsed.ctrl) parts.push('Ctrl')
  if (parsed.alt) parts.push('Alt')
  if (parsed.shift) parts.push('Shift')
  if (parsed.meta) parts.push('Meta')
  parts.push(parsed.key)
  return parts.join('+')
}

export function parseShortcutString(raw: string): ParsedShortcut | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null

  const rawTokens = trimmed
    .split('+')
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
  if (rawTokens.length === 0) return null

  let ctrl = false
  let alt = false
  let shift = false
  let meta = false
  let key: string | null = null

  for (const token of rawTokens) {
    const lower = token.toLowerCase()
    if (lower === 'ctrl' || lower === 'control') {
      ctrl = true
    } else if (lower === 'alt' || lower === 'option') {
      alt = true
    } else if (lower === 'shift') {
      shift = true
    } else if (lower === 'meta' || lower === 'cmd' || lower === 'command' || lower === 'super') {
      meta = true
    } else {
      if (key !== null) return null
      const normalized = normalizeCanonicalKeyToken(token)
      if (!normalized) return null
      key = normalized
    }
  }

  if (!key) return null
  // Require at least one primary modifier (Ctrl / Alt / Meta) or a function key (F1-F12)
  // so bare keys or Shift+letter never break normal text input.
  if (!ctrl && !alt && !meta && !isFunctionKey(key)) {
    return null
  }

  return { ctrl, alt, shift, meta, key }
}

/**
 * Normalizes a persisted shortcut string.
 * - Empty string "" means explicitly disabled/unbound.
 * - Invalid strings fall back to `fallback`.
 */
export function sanitizeShortcutBinding(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  const parsed = parseShortcutString(trimmed)
  return parsed ? formatParsedShortcut(parsed) : fallback
}

export function isTabIndexModifier(value: unknown): value is TabIndexModifier {
  return value === 'ctrl+alt' || value === 'ctrl' || value === 'off'
}

export function sanitizeShortcutSettings(
  raw?: Partial<ShortcutSettings> | null
): ShortcutSettings {
  const input = raw && typeof raw === 'object' ? raw : {}
  return {
    openSettings: sanitizeShortcutBinding(input.openSettings, DEFAULT_SHORTCUT_SETTINGS.openSettings),
    toggleLeftPane: sanitizeShortcutBinding(
      input.toggleLeftPane,
      DEFAULT_SHORTCUT_SETTINGS.toggleLeftPane
    ),
    focusSidebarSearch: sanitizeShortcutBinding(
      input.focusSidebarSearch,
      DEFAULT_SHORTCUT_SETTINGS.focusSidebarSearch
    ),
    toggleRightPane: sanitizeShortcutBinding(
      input.toggleRightPane,
      DEFAULT_SHORTCUT_SETTINGS.toggleRightPane
    ),
    toggleTerminal: sanitizeShortcutBinding(
      input.toggleTerminal,
      DEFAULT_SHORTCUT_SETTINGS.toggleTerminal
    ),
    togglePluginDock: sanitizeShortcutBinding(
      input.togglePluginDock,
      DEFAULT_SHORTCUT_SETTINGS.togglePluginDock
    ),
    focusFiles: sanitizeShortcutBinding(input.focusFiles, DEFAULT_SHORTCUT_SETTINGS.focusFiles),
    focusVcs: sanitizeShortcutBinding(input.focusVcs, DEFAULT_SHORTCUT_SETTINGS.focusVcs),
    focusDiff: sanitizeShortcutBinding(input.focusDiff, DEFAULT_SHORTCUT_SETTINGS.focusDiff),
    focusTerminal: sanitizeShortcutBinding(
      input.focusTerminal,
      DEFAULT_SHORTCUT_SETTINGS.focusTerminal
    ),
    tabNext: sanitizeShortcutBinding(input.tabNext, DEFAULT_SHORTCUT_SETTINGS.tabNext),
    tabPrev: sanitizeShortcutBinding(input.tabPrev, DEFAULT_SHORTCUT_SETTINGS.tabPrev),
    tabClose: sanitizeShortcutBinding(input.tabClose, DEFAULT_SHORTCUT_SETTINGS.tabClose),
    tabIndexModifier: isTabIndexModifier(input.tabIndexModifier)
      ? input.tabIndexModifier
      : DEFAULT_SHORTCUT_SETTINGS.tabIndexModifier,
    diffNextHunk: sanitizeShortcutBinding(input.diffNextHunk, DEFAULT_SHORTCUT_SETTINGS.diffNextHunk),
    diffPrevHunk: sanitizeShortcutBinding(input.diffPrevHunk, DEFAULT_SHORTCUT_SETTINGS.diffPrevHunk),
    diffNextFile: sanitizeShortcutBinding(input.diffNextFile, DEFAULT_SHORTCUT_SETTINGS.diffNextFile),
    diffPrevFile: sanitizeShortcutBinding(input.diffPrevFile, DEFAULT_SHORTCUT_SETTINGS.diffPrevFile),
    terminalNewTab: sanitizeShortcutBinding(
      input.terminalNewTab,
      DEFAULT_SHORTCUT_SETTINGS.terminalNewTab
    ),
    terminalCloseTab: sanitizeShortcutBinding(
      input.terminalCloseTab,
      DEFAULT_SHORTCUT_SETTINGS.terminalCloseTab
    ),
    terminalFind: sanitizeShortcutBinding(
      input.terminalFind,
      DEFAULT_SHORTCUT_SETTINGS.terminalFind
    ),
    terminalClear: sanitizeShortcutBinding(
      input.terminalClear,
      DEFAULT_SHORTCUT_SETTINGS.terminalClear
    ),
    terminalSelectAll: sanitizeShortcutBinding(
      input.terminalSelectAll,
      DEFAULT_SHORTCUT_SETTINGS.terminalSelectAll
    ),
    terminalScrollBottom: sanitizeShortcutBinding(
      input.terminalScrollBottom,
      DEFAULT_SHORTCUT_SETTINGS.terminalScrollBottom
    )
  }
}

export function captureShortcutFromEvent(
  event: ShortcutEventLike
): { ok: true; binding: string } | { ok: false; reason: 'modifier-only' | 'needs-modifier' } {
  const key = normalizeKeyFromEvent(event)
  if (!key) {
    return { ok: false, reason: 'modifier-only' }
  }
  const hasPrimaryMod = event.ctrlKey || event.altKey || event.metaKey
  if (!hasPrimaryMod && !isFunctionKey(key)) {
    return { ok: false, reason: 'needs-modifier' }
  }
  return {
    ok: true,
    binding: formatParsedShortcut({
      ctrl: Boolean(event.ctrlKey),
      alt: Boolean(event.altKey),
      shift: Boolean(event.shiftKey),
      meta: Boolean(event.metaKey),
      key
    })
  }
}

export function matchesShortcutEvent(binding: string, event: ShortcutEventLike): boolean {
  if (!binding) return false
  const parsed = parseShortcutString(binding)
  if (!parsed) return false
  const eventKey = normalizeKeyFromEvent(event)
  if (!eventKey || eventKey !== parsed.key) return false
  return (
    Boolean(event.ctrlKey) === parsed.ctrl &&
    Boolean(event.altKey) === parsed.alt &&
    Boolean(event.shiftKey) === parsed.shift &&
    Boolean(event.metaKey) === parsed.meta
  )
}

/**
 * Matches a shortcut string with macOS Cmd <-> Ctrl portability when a binding uses Ctrl without Meta.
 */
export function matchesPortableShortcutEvent(
  binding: string,
  event: ShortcutEventLike
): boolean {
  if (matchesShortcutEvent(binding, event)) return true
  if (!event.metaKey || event.ctrlKey) return false
  const parsed = parseShortcutString(binding)
  if (!parsed || !parsed.ctrl || parsed.meta) return false
  const eventKey = normalizeKeyFromEvent(event)
  if (!eventKey || eventKey !== parsed.key) return false
  return Boolean(event.altKey) === parsed.alt && Boolean(event.shiftKey) === parsed.shift
}

const SHELL_PROTECTED_CTRL_LETTERS = new Set([
  'A',
  'B',
  'C',
  'D',
  'E',
  'F',
  'H',
  'K',
  'L',
  'N',
  'P',
  'R',
  'T',
  'U',
  'W',
  'Z'
])

/**
 * Returns true if a shortcut chord should be left untouched for Shell/Readline when focused inside xterm.
 * Protects Alt-only chords (readline Meta keys) and single-letter Ctrl+A/B/C/D/E/F/H/K/L/N/P/R/T/U/W/Z.
 */
export function isShellProtectedInTerminal(binding: string): boolean {
  const parsed = parseShortcutString(binding)
  if (!parsed) return false
  if (parsed.alt && !parsed.ctrl && !parsed.meta && !parsed.shift) {
    return true
  }
  if (parsed.ctrl && !parsed.alt && !parsed.shift && !parsed.meta) {
    return SHELL_PROTECTED_CTRL_LETTERS.has(parsed.key)
  }
  return false
}

/**
 * Resolves a direct 1-9 tab jump shortcut (returns 0-based index 0..7 for keys 1..8, or 'last' for key 9).
 */
export function resolveTabIndexJumpFromEvent(
  modifier: TabIndexModifier,
  event: ShortcutEventLike
): number | 'last' | null {
  if (modifier === 'off') return null
  if (event.shiftKey || event.metaKey) return null
  if (modifier === 'ctrl+alt' && (!event.ctrlKey || !event.altKey)) return null
  if (modifier === 'ctrl' && (!event.ctrlKey || event.altKey)) return null

  const key = normalizeKeyFromEvent(event)
  if (!key || !/^[1-9]$/.test(key)) return null
  const num = Number.parseInt(key, 10)
  return num === 9 ? 'last' : num - 1
}

export function resolveTabIndexTarget<T>(items: readonly T[], target: number | 'last'): T | null {
  if (items.length === 0) return null
  if (target === 'last') return items[items.length - 1] ?? null
  if (target < 0 || target >= items.length) return null
  return items[target] ?? null
}

export function stepCyclicIndex(
  currentIndex: number,
  total: number,
  direction: 'next' | 'prev'
): number {
  if (total <= 0) return -1
  if (currentIndex < 0 || currentIndex >= total) {
    return direction === 'next' ? 0 : total - 1
  }
  return (currentIndex + (direction === 'next' ? 1 : -1) + total) % total
}

export function formatShortcutDisplay(binding: string, platformOrUa?: string | null): string {
  if (!binding) return '未绑定'
  const parsed = parseShortcutString(binding)
  if (!parsed) return binding
  const isMac = /mac|darwin/i.test(platformOrUa ?? '')
  const keyLabels: Record<string, string> = {
    ArrowUp: '↑',
    ArrowDown: '↓',
    ArrowLeft: '←',
    ArrowRight: '→',
    PageUp: 'PgUp',
    PageDown: 'PgDn'
  }
  const parts: string[] = []
  if (parsed.ctrl) parts.push(isMac ? '⌃' : 'Ctrl')
  if (parsed.alt) parts.push(isMac ? '⌥' : 'Alt')
  if (parsed.shift) parts.push(isMac ? '⇧' : 'Shift')
  if (parsed.meta) parts.push(isMac ? '⌘' : 'Win')
  parts.push(keyLabels[parsed.key] ?? parsed.key)
  return isMac ? parts.join(' ') : parts.join(' + ')
}

export function formatTabIndexModifierLabel(
  modifier: TabIndexModifier,
  platformOrUa?: string | null
): string {
  if (modifier === 'off') return '已关闭'
  const isMac = /mac|darwin/i.test(platformOrUa ?? '')
  if (modifier === 'ctrl+alt') {
    return isMac ? '⌃ ⌥ 1~9' : 'Ctrl + Alt + 1~9'
  }
  return isMac ? '⌃ 1~9' : 'Ctrl + 1~9'
}

export function shortcutUsesPrimaryControlModifier(binding: string): boolean {
  const parsed = parseShortcutString(binding)
  return Boolean(parsed && (parsed.ctrl || parsed.meta))
}

const FIXED_BUILTIN_SHORTCUT_LABELS: Record<string, string> = {
  'Ctrl+F': '焦点域内查找（对话 / Diff / 终端）',
  'Ctrl+G': 'Diff / 文件预览跳行',
  'Ctrl+Z': '撤销 / Diff 会话撤销',
  'Ctrl+C': '复制 / 终端 SIGINT',
  'Ctrl+V': '粘贴',
  'Ctrl+Shift+C': '终端安全复制选区',
  'Ctrl+Shift+V': '终端粘贴',
  'Ctrl+=': '终端字号放大',
  'Ctrl+-': '终端字号缩小',
  'Ctrl+0': '终端字号重置',
  'Alt+Enter': 'Diff 接受当前改动块 / 追问排队',
  'Ctrl+Shift+Enter': '发送并切至下一待处理会话',
  'Alt+Backspace': 'Diff 撤回当前改动块'
}

export interface ShortcutConflictInfo {
  actionId: ShortcutActionId
  kind: 'duplicate' | 'global' | 'builtin'
  message: string
}

function collidesWithTabIndexModifier(binding: string, modifier: TabIndexModifier): boolean {
  if (modifier === 'off') return false
  const parsed = parseShortcutString(binding)
  if (!parsed || parsed.shift || parsed.meta || !/^[1-9]$/.test(parsed.key)) return false
  if (modifier === 'ctrl+alt') return parsed.ctrl && parsed.alt
  return parsed.ctrl && !parsed.alt
}

/**
 * Detects duplicate shortcut bindings across all 5 layers (allowing non-overlapping terminal vs diff-only
 * close bindings if intentionally unified) as well as collisions with tabIndexModifier and built-in chords.
 */
export function detectShortcutConflicts(
  shortcuts: ShortcutSettings
): Record<ShortcutActionId, ShortcutConflictInfo | null> {
  const result = {} as Record<ShortcutActionId, ShortcutConflictInfo | null>
  for (const id of SHORTCUT_ACTION_IDS) {
    result[id] = null
  }

  const labelById = new Map<ShortcutActionId, string>(
    SHORTCUT_ACTION_META.map((m) => [m.id, m.label])
  )

  for (const id of SHORTCUT_ACTION_IDS) {
    const binding = shortcuts[id]
    if (!binding) continue

    const duplicates: string[] = []
    for (const otherId of SHORTCUT_ACTION_IDS) {
      if (otherId === id) continue
      // Diff tab close & Terminal tab close operate in mutually exclusive surfaces when intentionally unified.
      if (
        (id === 'tabClose' && otherId === 'terminalCloseTab') ||
        (id === 'terminalCloseTab' && otherId === 'tabClose')
      ) {
        continue
      }
      if (shortcuts[otherId] && shortcuts[otherId] === binding) {
        duplicates.push(labelById.get(otherId) ?? otherId)
      }
    }

    if (duplicates.length > 0) {
      result[id] = {
        actionId: id,
        kind: 'duplicate',
        message: `与「${duplicates.join('、')}」键位重复`
      }
      continue
    }

    if (collidesWithTabIndexModifier(binding, shortcuts.tabIndexModifier)) {
      result[id] = {
        actionId: id,
        kind: 'duplicate',
        message: `与「数字键直达子标签 (${formatTabIndexModifierLabel(shortcuts.tabIndexModifier)})」重叠`
      }
      continue
    }

    const builtinConflict = FIXED_BUILTIN_SHORTCUT_LABELS[binding]
    if (builtinConflict) {
      // Allow terminalFind to be explicitly bound to Ctrl+F without false alarm
      if (id === 'terminalFind' && binding === 'Ctrl+F') {
        continue
      }
      result[id] = {
        actionId: id,
        kind: 'builtin',
        message: `与内置操作「${builtinConflict}」重叠`
      }
    }
  }

  return result
}

export function areShortcutSettingsEqual(a: ShortcutSettings, b: ShortcutSettings): boolean {
  for (const id of SHORTCUT_ACTION_IDS) {
    if (a[id] !== b[id]) return false
  }
  return a.tabIndexModifier === b.tabIndexModifier
}

export function countCustomizedShortcuts(shortcuts: ShortcutSettings): number {
  let count = 0
  for (const id of SHORTCUT_ACTION_IDS) {
    if (shortcuts[id] !== DEFAULT_SHORTCUT_SETTINGS[id]) count++
  }
  if (shortcuts.tabIndexModifier !== DEFAULT_SHORTCUT_SETTINGS.tabIndexModifier) count++
  return count
}
