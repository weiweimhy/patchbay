import {
  isShellProtectedInTerminal,
  matchesPortableShortcutEvent,
  sanitizeShortcutSettings,
  type ShortcutSettings
} from '@shared/shortcuts'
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

/**
 * Progressive disclosure for the right independent workbench:
 * - When there are 0 projects, keep the right workbench collapsed by default
 *   unless the user explicitly toggles it open for the current empty state.
 * - Once at least one project exists, honor the persisted rightCollapsed preference
 *   (defaulting to expanded so the workbench glides in automatically on first project).
 */
export function resolveEffectiveRightCollapsed(
  hasProjects: boolean,
  persistedRightCollapsed: boolean,
  zeroProjectRightExpanded: boolean
): boolean {
  if (!hasProjects) {
    return !zeroProjectRightExpanded
  }
  return persistedRightCollapsed
}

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
  /** When false (0 configured plugins and dock collapsed), the 46px icon rail is hidden completely. Defaults to true. */
  pluginRailVisible?: boolean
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
  const showPluginRail = input.pluginDockExpanded || input.pluginRailVisible !== false
  const railWidth = showPluginRail ? PLUGIN_DOCK_RAIL_WIDTH : 0
  const chromeWidth =
    railWidth +
    (showPluginRail ? PLUGIN_DOCK_BORDER_WIDTH : 0) +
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

export function isMacPlatformHint(platformOrUa?: string | null): boolean {
  const raw = (platformOrUa ?? '').toLowerCase()
  return raw.includes('mac') || raw.includes('darwin')
}

export function formatPrimaryShortcut(keyLabel: string, platformOrUa?: string | null): string {
  return isMacPlatformHint(platformOrUa) ? `⌘${keyLabel}` : `Ctrl+${keyLabel}`
}

export function formatAltShortcut(keyLabel: string, platformOrUa?: string | null): string {
  return isMacPlatformHint(platformOrUa) ? `⌥${keyLabel}` : `Alt+${keyLabel}`
}

export interface DraggablePaneBudgetInput extends EffectivePaneWidthsInput {
  pane: 'left' | 'right' | 'plugin'
  minWidth: number
  /** Optional static upper cap. Omit for panes bounded only by available viewport space. */
  maxWidth?: number
}

/**
 * Computes the maximum width a pane may be dragged/resized to under the current viewport
 * without persisting an unreachable oversized width on narrow screens.
 */
export function computeMaxDraggablePaneWidth(input: DraggablePaneBudgetInput): number {
  const eff = computeEffectivePaneWidths(input)
  const viewportWidth = sanitizePositive(input.viewportWidth)
  const maxSideBudget = Math.max(0, viewportWidth - eff.chromeWidth - CENTER_MIN_WIDTH)

  let otherFloor = 0
  if (input.pane !== 'left' && !input.leftCollapsed) {
    // Left compresses after right in computeEffectivePaneWidths, so dragging right cannot shrink left below its effective width.
    otherFloor +=
      input.pane === 'right' ? eff.leftWidth : Math.min(eff.leftWidth, LEFT_SOFT_MIN_WIDTH)
  }
  if (input.pane !== 'right' && !input.rightCollapsed) {
    otherFloor += Math.min(eff.rightWidth, RIGHT_SOFT_MIN_WIDTH)
  }
  if (input.pane !== 'plugin' && input.pluginDockExpanded) {
    otherFloor += Math.min(eff.pluginDockWidth, PLUGIN_DOCK_SOFT_MIN_WIDTH)
  }

  const availableForPane = Math.max(0, maxSideBudget - otherFloor)
  const bounded =
    typeof input.maxWidth === 'number' && Number.isFinite(input.maxWidth)
      ? Math.min(input.maxWidth, availableForPane)
      : availableForPane
  return Math.max(input.minWidth, bounded)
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
  | 'toggle-terminal'
  | 'focus-sidebar-search'
  | 'open-global-search'
  | 'open-settings'
  | 'toggle-plugin-dock'
  | 'focus-workbench-files'
  | 'focus-workbench-vcs'
  | 'focus-workbench-diff'
  | 'focus-workbench-terminal'
  | null

export interface GlobalShortcutKeyInput {
  key: string
  code?: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
  isComposing?: boolean
  repeat?: boolean
  inTerminal?: boolean
  /** True when an aria-modal dialog, confirmation sheet, or escape-stacked layer is active. */
  modalBlocked?: boolean
  /** When supplied, resolves Layer 1 & Layer 2 actions against user-configured shortcuts. */
  shortcuts?: Partial<ShortcutSettings> | null
}

/**
 * Pure global shortcut resolver with IME composition, key-repeat, modal-blocking,
 * and xterm terminal protection.
 */
export function resolveGlobalShortcut(input: GlobalShortcutKeyInput): GlobalShortcutAction {
  if (input.modalBlocked || input.isComposing || input.repeat || input.key === 'Process') {
    return null
  }

  if (input.shortcuts) {
    const cfg = sanitizeShortcutSettings(input.shortcuts)
    const ev = {
      key: input.key,
      code: input.code,
      ctrlKey: input.ctrlKey,
      altKey: input.altKey,
      shiftKey: input.shiftKey,
      metaKey: input.metaKey
    }
    const entries: Array<[binding: string, action: Exclude<GlobalShortcutAction, null>]> = [
      [cfg.openSettings, 'open-settings'],
      [cfg.toggleTerminal, 'toggle-terminal'],
      [cfg.toggleRightPane, 'toggle-right'],
      [cfg.toggleLeftPane, 'toggle-left'],
      [cfg.focusSidebarSearch, 'focus-sidebar-search'],
      [cfg.togglePluginDock, 'toggle-plugin-dock'],
      [cfg.focusFiles, 'focus-workbench-files'],
      [cfg.focusVcs, 'focus-workbench-vcs'],
      [cfg.focusDiff, 'focus-workbench-diff'],
      [cfg.focusTerminal, 'focus-workbench-terminal']
    ]
    for (const [binding, action] of entries) {
      if (!binding || !matchesPortableShortcutEvent(binding, ev)) continue
      if (input.inTerminal && isShellProtectedInTerminal(binding)) {
        continue
      }
      return action
    }
    if (
      !input.inTerminal &&
      (input.ctrlKey || input.metaKey) &&
      input.shiftKey &&
      !input.altKey &&
      (input.key.toLowerCase() === 'f' || input.code === 'KeyF')
    ) {
      return 'open-global-search'
    }
    return null
  }

  const key = input.key.toLowerCase()

  // Legacy default path (kept backward-compatible when shortcuts are not supplied)
  if (input.altKey && !input.ctrlKey && !input.metaKey && !input.shiftKey) {
    if (input.inTerminal) return null
    if (key === 'p') return 'toggle-plugin-dock'
    if (key === '1') return 'focus-workbench-files'
    if (key === '2') return 'focus-workbench-vcs'
    if (key === '3') return 'focus-workbench-terminal'
    if (key === '4') return 'focus-workbench-diff'
    return null
  }

  const mod = input.ctrlKey || input.metaKey
  if (mod && input.shiftKey && !input.altKey && !input.inTerminal && (key === 'f' || input.code === 'KeyF')) {
    return 'open-global-search'
  }
  if (!mod || input.altKey || input.shiftKey) return null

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

export type TerminalToggleTransition = 'open-terminal' | 'expand-right' | 'collapse-right'

/**
 * Pure state machine for Ctrl+` / ⌘`:
 * - When right workbench is collapsed or not currently on builtin:terminal, expand and jump directly to terminal.
 * - When right workbench is already open on builtin:terminal, collapse the right workbench.
 */
export function resolveTerminalToggleTransition(state: {
  rightCollapsed: boolean
  activeTabId: string | null
  hasProject: boolean
}): TerminalToggleTransition {
  if (!state.hasProject) {
    return state.rightCollapsed ? 'expand-right' : 'collapse-right'
  }
  if (state.rightCollapsed || state.activeTabId !== 'builtin:terminal') {
    return 'open-terminal'
  }
  return 'collapse-right'
}

export interface PendingApprovalSessionSummary {
  id: string
  projectId: string
  title: string
  status: string
  archived?: boolean
}

export interface TitleBarPendingApprovalState {
  visible: boolean
  totalCount: number
  targetSessionId: string | null
  targetSessionTitle: string | null
  targetProjectId: string | null
}

/**
 * Computes whether TitleBar should show the compact "N 待审批" jump pill:
 * shown whenever there is a pending approval in a non-active session, or when
 * the left sidebar is collapsed so the user still has peripheral awareness.
 */
export function selectTitleBarPendingApprovals(input: {
  sessions: PendingApprovalSessionSummary[]
  approvalsBySession: Record<string, readonly unknown[] | undefined>
  activeSessionId: string | null
  leftCollapsed: boolean
}): TitleBarPendingApprovalState {
  const pending: Array<{ session: PendingApprovalSessionSummary; count: number }> = []

  for (const session of input.sessions) {
    if (session.archived) continue
    const liveCount = input.approvalsBySession[session.id]?.length ?? 0
    const count = liveCount > 0 ? liveCount : session.status === 'waiting-approval' ? 1 : 0
    if (count > 0) {
      pending.push({ session, count })
    }
  }

  if (pending.length === 0) {
    return {
      visible: false,
      totalCount: 0,
      targetSessionId: null,
      targetSessionTitle: null,
      targetProjectId: null
    }
  }

  const backgroundPending = pending.find((entry) => entry.session.id !== input.activeSessionId)
  const visible = Boolean(backgroundPending) || input.leftCollapsed
  const target = backgroundPending ?? pending[0]
  const totalCount = pending.reduce((sum, entry) => sum + entry.count, 0)

  return {
    visible,
    totalCount,
    targetSessionId: target.session.id,
    targetSessionTitle: target.session.title,
    targetProjectId: target.session.projectId
  }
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
