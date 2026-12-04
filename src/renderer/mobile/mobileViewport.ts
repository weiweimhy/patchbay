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
}

/**
 * Spec 8.6 viewport routing:
 * - Explicit `?view=mobile` (or manual mobile override) always activates the lightweight mobile PWA view.
 * - Explicit `?view=desktop` (or manual desktop override) keeps desktop view.
 * - In local Electron desktop (`hasLocalIpc === true`), defaults to desktop 4-pane workbench.
 * - In remote browser (`hasLocalIpc === false`), activates mobile PWA view when viewport width < 768px.
 */
export function shouldUseMobileView(input: MobileViewDecisionInput): boolean {
  const override = input.manualOverride ?? parseViewOverride(input.search)
  if (override === 'mobile') return true
  if (override === 'desktop') return false
  if (input.hasLocalIpc) return false
  return Number.isFinite(input.viewportWidth) && input.viewportWidth < MOBILE_BREAKPOINT_PX
}
