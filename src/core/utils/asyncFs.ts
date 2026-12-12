import fs from 'node:fs'

export async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>
): Promise<void> {
  if (items.length === 0) return
  const concurrency = Math.max(1, Math.min(Math.floor(limit) || 1, items.length))
  let nextIndex = 0
  const runners = Array.from({ length: concurrency }, async () => {
    while (true) {
      const idx = nextIndex++
      if (idx >= items.length) return
      await worker(items[idx]!, idx)
    }
  })
  await Promise.all(runners)
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  await runWithConcurrency(items, limit, async (item, idx) => {
    results[idx] = await worker(item, idx)
  })
  return results
}

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.promises.access(targetPath)
    return true
  } catch {
    return false
  }
}

export async function safeStat(targetPath: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.stat(targetPath)
  } catch {
    return null
  }
}

export async function safeLstat(targetPath: string): Promise<fs.Stats | null> {
  try {
    return await fs.promises.lstat(targetPath)
  } catch {
    return null
  }
}

export async function safeRealpath(targetPath: string): Promise<string | null> {
  try {
    return await fs.promises.realpath(targetPath)
  } catch {
    return null
  }
}
