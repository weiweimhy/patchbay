export const MOBILE_BREAKPOINT_PX = 768

export type ViewportViewOverride = 'mobile' | 'desktop' | null

/**
 * Parses URL search query for explicit `?view=mobile` or `?view=desktop` override.
 * Never reads or propagates auth tokens from query strings.
 */
export function parseViewOverride(search?: string | null): ViewportViewOverride {
  if (!search) return null
  try {
    const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)
    const raw = params.get('view')?.trim().toLowerCase()
    if (raw === 'mobile') return 'mobile'
    if (raw === 'desktop') return 'desktop'
    return null
  } catch {
    return null
  }
}

export interface MobileViewDecisionInput {
  hasLocalIpc: boolean
  viewportWidth: number
  search?: string | null
  manualOverride?: ViewportViewOverride
  /** Locks remote mobile sessions in mobile layout across landscape rotation until user switches to desktop. */
  stickyMobileLock?: boolean
}

export interface InitialMobileLockInput {
  hasLocalIpc: boolean
  viewportWidth: number
  search?: string | null
  isStandalonePwa: boolean
  isCoarsePointer: boolean
}

/**
 * Determines whether the initial remote session should stay locked in mobile PWA view
 * even when rotating a large phone to landscape (`viewportWidth >= 768px`).
 * Users can still explicitly tap「桌面版」(`manualOverride = 'desktop'`) to override.
 */
export function detectInitialMobileLock(input: InitialMobileLockInput): boolean {
  if (input.hasLocalIpc) return false
  const explicit = parseViewOverride(input.search)
  if (explicit === 'desktop') return false
  if (explicit === 'mobile') return true
  if (input.isStandalonePwa) return true
  return (
    input.isCoarsePointer &&
    Number.isFinite(input.viewportWidth) &&
    input.viewportWidth < MOBILE_BREAKPOINT_PX
  )
}

/**
 * Spec 8.6 viewport routing:
 * - Explicit `?view=mobile` (or manual mobile override) always activates the lightweight mobile PWA view.
 * - Explicit `?view=desktop` (or manual desktop override) keeps desktop view.
 * - In local Electron desktop (`hasLocalIpc === true`), defaults to desktop 4-pane workbench.
 * - In remote browser (`hasLocalIpc === false`), activates mobile PWA view when locked or viewport width < 768px.
 */
export function shouldUseMobileView(input: MobileViewDecisionInput): boolean {
  const override = input.manualOverride ?? parseViewOverride(input.search)
  if (override === 'mobile') return true
  if (override === 'desktop') return false
  if (input.hasLocalIpc) return false
  if (input.stickyMobileLock) return true
  return Number.isFinite(input.viewportWidth) && input.viewportWidth < MOBILE_BREAKPOINT_PX
}
