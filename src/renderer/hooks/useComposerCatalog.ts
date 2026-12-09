import { useCallback, useEffect, useRef, useState } from 'react'
import type { EngineId } from '@shared/events'
import type { ComposerCatalogResult } from '@shared/types'
import { transport } from '../transport/ElectronIpcTransport'

export const MAX_COMPOSER_CATALOG_CACHE_ENTRIES = 32

const catalogCache = new Map<string, ComposerCatalogResult>()
let catalogCacheEpoch = 0

function readCatalogCache(key: string): ComposerCatalogResult | null {
  const existing = catalogCache.get(key)
  if (!existing) return null
  // Touch LRU order
  catalogCache.delete(key)
  catalogCache.set(key, existing)
  return existing
}

function writeCatalogCache(key: string, value: ComposerCatalogResult): void {
  if (catalogCache.has(key)) {
    catalogCache.delete(key)
  }
  catalogCache.set(key, value)
  while (catalogCache.size > MAX_COMPOSER_CATALOG_CACHE_ENTRIES) {
    const oldestKey = catalogCache.keys().next().value
    if (oldestKey === undefined) break
    catalogCache.delete(oldestKey)
  }
}

/**
 * Clears the module-level composer catalog cache and bumps the epoch so in-flight
 * responses from a previous host/session cannot repopulate the cache after switching hosts.
 */
export function clearComposerCatalogCache(): void {
  catalogCacheEpoch += 1
  catalogCache.clear()
}

/** @internal Exposed for deterministic unit testing of LRU eviction & cache reset. */
export function getComposerCatalogCacheKeys(): string[] {
  return [...catalogCache.keys()]
}

/**
 * Fetches and caches the composer command/skill/rule catalog for `(engine, projectId)`.
 * Synchronizes immediately to the target key's cached value (or `null` on miss) so switching
 * engines/projects never leaks stale entries, and keeps manual `refresh()` one-shot.
 */
export function useComposerCatalog(
  engine: EngineId,
  projectId: string | null | undefined
): {
  catalog: ComposerCatalogResult | null
  loading: boolean
  refresh: () => void
} {
  const key = `${engine}::${projectId ?? ''}`
  const [catalog, setCatalog] = useState<ComposerCatalogResult | null>(
    () => readCatalogCache(key)
  )
  const [loading, setLoading] = useState(false)
  const [refreshTick, setRefreshTick] = useState(0)
  const handledRefreshTickRef = useRef(0)

  const refresh = useCallback(() => {
    setRefreshTick((n) => n + 1)
  }, [])

  useEffect(() => {
    let cancelled = false
    const isManualRefresh = refreshTick !== handledRefreshTickRef.current
    handledRefreshTickRef.current = refreshTick
    const requestEpoch = catalogCacheEpoch

    const cached = readCatalogCache(key)
    if (!isManualRefresh) {
      setCatalog(cached)
    } else if (!cached) {
      setCatalog(null)
    }

    if (!transport.getComposerCatalog) {
      setLoading(false)
      return
    }

    setLoading(true)
    void transport
      .getComposerCatalog({
        engine,
        projectId: projectId ?? null,
        refresh: isManualRefresh
      })
      .then((res) => {
        if (cancelled || catalogCacheEpoch !== requestEpoch) return
        writeCatalogCache(key, res)
        setCatalog(res)
      })
      .catch(() => {
        // Keep same-key cached catalog (if any) on transient IPC failure
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [engine, projectId, key, refreshTick])

  return { catalog, loading, refresh }
}
