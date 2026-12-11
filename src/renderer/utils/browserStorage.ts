/**
 * Safe browser `localStorage` lookup with graceful degradation in private mode,
 * restricted iframes, and Node/Vitest environments (zero DOM global types required).
 */

export interface BrowserStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

function isStorageLike(candidate: unknown): candidate is BrowserStorageLike {
  return (
    candidate !== null &&
    typeof candidate === 'object' &&
    typeof (candidate as Partial<BrowserStorageLike>).getItem === 'function' &&
    typeof (candidate as Partial<BrowserStorageLike>).setItem === 'function'
  )
}

export function getBrowserStorage(): BrowserStorageLike | null {
  try {
    const g = globalThis as {
      window?: { localStorage?: unknown }
      localStorage?: unknown
    }
    const windowStorage = g.window?.localStorage
    if (isStorageLike(windowStorage)) {
      return windowStorage
    }
    const globalStorage = g.localStorage
    if (isStorageLike(globalStorage)) {
      return globalStorage
    }
  } catch {
    return null
  }
  return null
}

export function resolveBrowserStorage(custom?: BrowserStorageLike | null): BrowserStorageLike | null
export function resolveBrowserStorage<T extends Partial<BrowserStorageLike>>(
  custom?: T | null
): T | BrowserStorageLike | null
export function resolveBrowserStorage<T extends Partial<BrowserStorageLike>>(
  custom?: T | null
): T | BrowserStorageLike | null {
  if (custom !== undefined) return custom
  return getBrowserStorage()
}
