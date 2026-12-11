import type { AccentThemeId, ColorMode, UiDensity } from '@shared/types'
import { resolveEffectiveColorMode } from '../../utils/settingsHelpers'

export {
  DEFAULT_FALLBACK_DRAFT,
  applySettingsDraftPatch,
  resetSettingsDraftTabToDefaults
} from '../../utils/settingsHelpers'

export function applyAppearancePreviewToDom(appearance: {
  colorMode?: ColorMode
  accentTheme: AccentThemeId
  uiDensity: UiDensity
  chatFontSize: number
  codeFontSize: number
}): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  const effectiveTheme = resolveEffectiveColorMode(appearance.colorMode)
  root.dataset.theme = effectiveTheme
  root.dataset.colorMode = appearance.colorMode ?? 'dark'
  root.style.colorScheme = effectiveTheme
  root.dataset.accent = appearance.accentTheme
  root.dataset.density = appearance.uiDensity
  root.style.setProperty('--chat-font-size', `${appearance.chatFontSize}px`)
  root.style.setProperty('--code-font-size', `${appearance.codeFontSize}px`)
}
