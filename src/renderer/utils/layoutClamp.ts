import { PLUGIN_DOCK_MIN_WIDTH, PLUGIN_DOCK_RAIL_WIDTH } from './pluginDockHelpers'

export const CENTER_MIN_WIDTH = 320
export const LEFT_SOFT_MIN_WIDTH = 220
export const RIGHT_SOFT_MIN_WIDTH = 300
export const PLUGIN_DOCK_SOFT_MIN_WIDTH = PLUGIN_DOCK_MIN_WIDTH

export const LEFT_COMPACT_MIN_WIDTH = 160
export const RIGHT_COMPACT_MIN_WIDTH = 200
export const PLUGIN_DOCK_COMPACT_MIN_WIDTH = 160

export const PANE_RESIZER_WIDTH = 1
export const PLUGIN_DOCK_RESIZER_WIDTH = 5
export const PLUGIN_DOCK_BORDER_WIDTH = 1

export const RESIZER_KEY_STEP = 16
export const RESIZER_KEY_SHIFT_STEP = 48

export interface EffectivePaneWidthsInput {
  viewportWidth: number
  leftWidth: number
  rightWidth: number
  leftCollapsed: boolean
  rightCollapsed: boolean
  pluginDockExpanded: boolean
  pluginDockWidth: number
  /** When false (e.g. remote-restricted dock), the 5px plugin resizer is not rendered. Defaults to true. */
  hasPluginDockResizer?: boolean
}

export interface EffectivePaneWidthsResult {
  leftWidth: number
  rightWidth: number
  pluginDockWidth: number
  centerWidth: number
  railWidth: number
  chromeWidth: number
  totalWidth: number
  compressed: boolean
}

function sanitizePositive(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.max(0, Math.round(value))
}

function reclaimSpace(current: number, floor: number, deficit: number): [next: number, remainingDeficit: number] {
  if (deficit <= 0 || current <= floor) return [current, deficit]
  const cut = Math.min(current - floor, deficit)
  return [current - cut, deficit - cut]
}

/**
 * Computes effective rendered widths for the 4-zone desktop shell without mutating persisted user preferences.
 *
 * Invariants (for any viewport >= CENTER_MIN_WIDTH + chromeWidth):
 * - Center chat pane is always >= 320px.
 * - Far-right plugin icon rail (46px) is always visible inside the viewport.
 * - Total horizontal footprint never exceeds viewportWidth.
 * - When viewport space is tight, panes compress smoothly in strict priority order:
 *   plugin dock drawer -> right workbench -> left sidebar.
 */
export function computeEffectivePaneWidths(
  input: EffectivePaneWidthsInput
): EffectivePaneWidthsResult {
  const viewportWidth = sanitizePositive(input.viewportWidth)
  const desiredLeft = input.leftCollapsed ? 0 : sanitizePositive(input.leftWidth)
  const desiredRight = input.rightCollapsed ? 0 : sanitizePositive(input.rightWidth)
  const desiredPlugin = input.pluginDockExpanded ? sanitizePositive(input.pluginDockWidth) : 0

  const hasPluginResizer = input.pluginDockExpanded && input.hasPluginDockResizer !== false
  const railWidth = PLUGIN_DOCK_RAIL_WIDTH
  const chromeWidth =
    railWidth +
    PLUGIN_DOCK_BORDER_WIDTH +
    (input.leftCollapsed ? 0 : PANE_RESIZER_WIDTH) +
    (input.rightCollapsed ? 0 : PANE_RESIZER_WIDTH) +
    (hasPluginResizer ? PLUGIN_DOCK_RESIZER_WIDTH : 0)

  const maxSideBudget = Math.max(0, viewportWidth - chromeWidth - CENTER_MIN_WIDTH)
  const desiredSideSum = desiredLeft + desiredRight + desiredPlugin

  let effPlugin = desiredPlugin
  let effRight = desiredRight
  let effLeft = desiredLeft
  let deficit = Math.max(0, desiredSideSum - maxSideBudget)

  if (deficit > 0) {
    // Tier 1: compress toward comfortable soft minimums (plugin -> right -> left)
    ;[effPlugin, deficit] = reclaimSpace(
      effPlugin,
      Math.min(effPlugin, PLUGIN_DOCK_SOFT_MIN_WIDTH),
      deficit
    )
    ;[effRight, deficit] = reclaimSpace(
      effRight,
      Math.min(effRight, RIGHT_SOFT_MIN_WIDTH),
      deficit
    )
    ;[effLeft, deficit] = reclaimSpace(effLeft, Math.min(effLeft, LEFT_SOFT_MIN_WIDTH), deficit)

    // Tier 2: compress toward compact emergency floors for narrow windows (e.g. 1024px / 1080px with all 4 zones open)
    if (deficit > 0) {
      ;[effPlugin, deficit] = reclaimSpace(
        effPlugin,
        Math.min(effPlugin, PLUGIN_DOCK_COMPACT_MIN_WIDTH),
        deficit
      )
      ;[effRight, deficit] = reclaimSpace(
        effRight,
        Math.min(effRight, RIGHT_COMPACT_MIN_WIDTH),
        deficit
      )
      ;[effLeft, deficit] = reclaimSpace(
        effLeft,
        Math.min(effLeft, LEFT_COMPACT_MIN_WIDTH),
        deficit
      )
    }

    // Tier 3: extreme narrow fallback down to 0 so center >= 320 and rail remain visible
    if (deficit > 0) {
      ;[effPlugin, deficit] = reclaimSpace(effPlugin, 0, deficit)
      ;[effRight, deficit] = reclaimSpace(effRight, 0, deficit)
      ;[effLeft, deficit] = reclaimSpace(effLeft, 0, deficit)
    }
  }

  const remainingForCenter = Math.max(0, viewportWidth - chromeWidth - effLeft - effRight - effPlugin)
  const centerWidth =
    viewportWidth >= chromeWidth + CENTER_MIN_WIDTH
      ? Math.max(CENTER_MIN_WIDTH, remainingForCenter)
      : remainingForCenter
  const totalWidth = effLeft + effRight + effPlugin + centerWidth + chromeWidth
  const compressed =
    effLeft !== desiredLeft || effRight !== desiredRight || effPlugin !== desiredPlugin

  return {
    leftWidth: effLeft,
    rightWidth: effRight,
    pluginDockWidth: effPlugin,
    centerWidth,
    railWidth,
    chromeWidth,
    totalWidth,
    compressed
  }
}

export type TitleBarPlatformMode = 'win-overlay' | 'mac-inset' | 'standard'

/**
 * Resolves platform-specific title bar inset mode so Windows native titleBarOverlay
 * reserves right padding (144px), macOS hiddenInset reserves left traffic-light room,
 * and Linux / browser desktop shells add no unnecessary inset.
 */
export function detectTitleBarPlatformMode(
  isLocalElectron: boolean,
  platformOrUa?: string | null
): TitleBarPlatformMode {
  if (!isLocalElectron) return 'standard'
  const raw = (platformOrUa ?? '').toLowerCase()
  if (raw.includes('mac') || raw.includes('darwin')) return 'mac-inset'
  if (/\bwin(?:32|64|dows)?\b/.test(raw)) return 'win-overlay'
  return 'standard'
}

export type GlobalShortcutAction =
  | 'toggle-left'
  | 'toggle-right'
  | 'focus-sidebar-search'
  | 'open-settings'
  | null

export interface GlobalShortcutKeyInput {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
  isComposing?: boolean
  repeat?: boolean
  inTerminal?: boolean
}

/**
 * Pure global shortcut resolver with IME composition, key-repeat, and xterm terminal protection.
 */
export function resolveGlobalShortcut(input: GlobalShortcutKeyInput): GlobalShortcutAction {
  if (input.isComposing || input.repeat || input.key === 'Process') return null
  const mod = input.ctrlKey || input.metaKey
  if (!mod || input.altKey || input.shiftKey) return null

  const key = input.key.toLowerCase()
  if (key === ',') {
    return 'open-settings'
  }
  if (key === 'j' || input.key === '`') {
    return 'toggle-right'
  }
  if (input.inTerminal && (key === 'b' || key === 'k')) {
    return null
  }
  if (key === 'b') {
    return 'toggle-left'
  }
  if (key === 'k') {
    return 'focus-sidebar-search'
  }
  return null
}

export type ResizerKeyResult = { type: 'delta'; delta: number } | { type: 'reset' } | null

/**
 * Computes width change for keyboard-controlled vertical pane resizers.
 * - Left pane: ArrowRight widens (+step), ArrowLeft narrows (-step)
 * - Right pane: ArrowLeft widens (+step), ArrowRight narrows (-step)
 * - Home: resets to default width
 */
export function computeResizerKeyAction(
  pane: 'left' | 'right',
  key: string,
  shiftKey: boolean
): ResizerKeyResult {
  if (key === 'Home') return { type: 'reset' }
  const step = shiftKey ? RESIZER_KEY_SHIFT_STEP : RESIZER_KEY_STEP
  if (key === 'ArrowLeft') {
    return { type: 'delta', delta: pane === 'left' ? -step : step }
  }
  if (key === 'ArrowRight') {
    return { type: 'delta', delta: pane === 'left' ? step : -step }
  }
  return null
}
