import { useCallback, useEffect, useState } from 'react'
import type { EngineId } from '@shared/events'
import type { ComposerCatalogResult } from '@shared/types'
import { transport } from '../transport/ElectronIpcTransport'

const catalogCache = new Map<string, ComposerCatalogResult>()

/**
 * Fetches and caches the composer command/skill/rule catalog for `(engine, projectId)`.
 * Keeps previous data visible while refreshing so `/` and `@` palettes never flicker.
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
    () => catalogCache.get(key) ?? null
  )
  const [loading, setLoading] = useState(false)
  const [refreshTick, setRefreshTick] = useState(0)

  const refresh = useCallback(() => {
    setRefreshTick((n) => n + 1)
  }, [])

  useEffect(() => {
    let cancelled = false
    const cached = catalogCache.get(key)
    if (cached && refreshTick === 0) {
      setCatalog(cached)
    }
    if (!transport.getComposerCatalog) {
      return
    }
    setLoading(true)
    void transport
      .getComposerCatalog({
        engine,
        projectId: projectId ?? null,
        refresh: refreshTick > 0
      })
      .then((res) => {
        if (cancelled) return
        catalogCache.set(key, res)
        setCatalog(res)
      })
      .catch(() => {
        // Keep last cached catalog on transient IPC failure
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
