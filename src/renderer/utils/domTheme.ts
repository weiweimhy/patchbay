export type DomThemeMode = 'dark' | 'light'

interface ThemeDocumentLike {
  documentElement?: {
    dataset?: Record<string, string | undefined>
  }
}

interface ThemeMutationObserverLike {
  observe(target: unknown, options: { attributes?: boolean; attributeFilter?: string[] }): void
  disconnect(): void
}

interface ThemeGlobalLike {
  document?: ThemeDocumentLike
  MutationObserver?: new (callback: () => void) => ThemeMutationObserverLike
}

export function getCurrentDomTheme(): DomThemeMode {
  const doc = (globalThis as unknown as ThemeGlobalLike).document
  return doc?.documentElement?.dataset?.theme === 'light' ? 'light' : 'dark'
}

export function observeDomTheme(onChange: (theme: DomThemeMode) => void): () => void {
  const g = globalThis as unknown as ThemeGlobalLike
  const root = g.document?.documentElement
  const ObserverCtor = g.MutationObserver
  if (!root || typeof ObserverCtor !== 'function') {
    return () => {}
  }
  let last = getCurrentDomTheme()
  const observer = new ObserverCtor(() => {
    const next = getCurrentDomTheme()
    if (next !== last) {
      last = next
      onChange(next)
    }
  })
  observer.observe(root, {
    attributes: true,
    attributeFilter: ['data-theme']
  })
  return () => observer.disconnect()
}
