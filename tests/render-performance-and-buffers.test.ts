import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { JsonRpcStdioClient } from '@core/adapters/JsonRpcStdioClient'
import {
  clampBoundedText, fitToolPreview, OutputRingBuffer,
  TOOL_ARGS_CORE_MAX_CHARS, TOOL_OUTPUT_CORE_MAX_CHARS
} from '@core/utils/OutputRingBuffer'
import type { FileContentResult, FileDiffView, FileTreeEntry, VcsFileDiff } from '@shared/types'
import { addBoundedSetEntry, setBoundedMapEntry } from '@shared/runtimeGuards'
import {
  lruEvictOverflow, lruPut, lruRemove, lruTouch, makeCommitDiffViewKey, makeDiffViewKey
} from '@renderer/utils/diffTabLru'
import { formatCollapsibleOutput, TerminalBufferRegistry } from '@renderer/utils/outputTrim'
import { computeFixedVirtualRange, computeVariableVirtualRange, flattenFileTree } from '@renderer/utils/virtualList'

describe('virtual windows', () => {
  it('slices 5000 fixed rows at either edge and in the middle', () => {
    const range = (scrollTop: number, itemCount = 5000) =>
      computeFixedVirtualRange({ scrollTop, itemCount, itemHeight: 20, viewportHeight: 400, overscan: 4 })
    for (const [scrollTop, startIndex, endIndex] of [[0, 0, 24], [50_000, 2496, 2524], [99_600, 4976, 5000]]) {
      const r = range(scrollTop)
      expect(r).toMatchObject({ startIndex, endIndex, visibleCount: endIndex - startIndex, totalHeight: 100_000 })
      expect(r.visibleCount).toBeLessThan(60)
      expect(r.paddingTop + r.visibleCount * 20 + r.paddingBottom).toBe(r.totalHeight)
    }
    expect(range(-100)).toEqual(range(0))
    expect(range(200_000)).toEqual(range(99_600))
    expect(range(500, 0)).toEqual({
      startIndex: 0, endIndex: 0, paddingTop: 0, paddingBottom: 0, totalHeight: 0, visibleCount: 0
    })
  })

  it('matches a linear geometry oracle before and after expanding a measured row', () => {
    const itemCount = 2000
    const estimateSize = (i: number) => 20 + (i % 5) * 7
    const gap = 3
    const measuredSizes = new Map([[10, 112], [999, 23]])
    const heights = Array.from({ length: itemCount }, (_, i) =>
      (measuredSizes.get(i) ?? estimateSize(i)) + (i + 1 < itemCount ? gap : 0))
    const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)
    const rowTop = sum(heights.slice(0, 999))
    const viewportHeight = 110
    for (const expandedHeight of [23, 480]) {
      measuredSizes.set(999, expandedHeight)
      heights[999] = expandedHeight + gap
      for (const scrollTop of [rowTop - 1, rowTop, rowTop + 60, sum(heights) - viewportHeight]) {
        const r = computeVariableVirtualRange({
          itemCount, estimateSize, measuredSizes, scrollTop, viewportHeight, overscan: 2, gap
        })
        let top = 0
        const visible: number[] = []
        heights.forEach((height, index) => {
          if (top + height > scrollTop && top < scrollTop + viewportHeight) visible.push(index)
          top += height
        })
        const start = Math.max(0, visible[0] - 2)
        const end = Math.min(itemCount, visible.at(-1)! + 3)
        expect(r).toEqual({
          startIndex: start, endIndex: end, visibleCount: end - start, totalHeight: sum(heights),
          paddingTop: sum(heights.slice(0, start)), paddingBottom: sum(heights.slice(end))
        })
      }
    }
  })

  it('flattens only expanded branches in DFS order, including cyclic directory references', () => {
    const entry = (relPath: string, isDirectory = false): FileTreeEntry => ({
      relPath, name: relPath.split('/').at(-1)!, isDirectory, size: 0, mtimeMs: 0
    })
    const leaves = Array.from({ length: 1600 }, (_, i) => entry(`src/sub/${i}`))
    const tree = {
      '': [entry('src', true), entry('README.md')],
      src: [entry('src/sub', true), entry('src/index.ts')],
      'src/sub': [...leaves, entry('src', true)]
    }
    expect(flattenFileTree(tree, {}).map(r => r.entry.relPath)).toEqual(['src', 'README.md'])
    expect(flattenFileTree(tree, { src: true }).map(r => [r.entry.relPath, r.depth])).toEqual([
      ['src', 0], ['src/sub', 1], ['src/index.ts', 1], ['README.md', 0]
    ])
    const rows = flattenFileTree(tree, { src: true, 'src/sub': true })
    expect(rows.map(r => [r.entry.relPath, r.depth])).toEqual([
      ['src', 0], ['src/sub', 1], ...leaves.map(file => [file.relPath, 2]),
      ['src', 2], ['src/index.ts', 1], ['README.md', 0]
    ])
  })
})

const commitFile: VcsFileDiff = {
  relPath: 'history.ts', status: 'modified', oldContent: 'old revision', newContent: 'new revision'
}
const project = 'project'
const baseline = { source: 'session' as const, sessionId: 'original-session' }

async function makeWorkbench(overrides?: {
  listDirectory?: (projectId: string, relDir?: string) => Promise<FileTreeEntry[]>
  readProjectFile?: (projectId: string, relPath: string) => Promise<FileContentResult>
}) {
  // Load the real Web TS project at runtime; the Node composite project excludes its IPC/DOM layer.
  const storeModule = '@renderer/stores/workbenchStore'
  const { createWorkbenchStore } = await import(storeModule)
  const getFileDiff = vi.fn(async (_project: string, relPath: string): Promise<FileDiffView> => ({
    relPath, baselineSource: 'session', baselineState: 'snapshot', baselineContent: 'before',
    diskContent: 'after', baselineExists: true, diskExists: true, isBinary: false, canMutate: true,
    diskSha256: '', lineEnding: 'LF', hunks: [], externalConflict: false, canUndo: true, diskMtimeMs: null
  }))
  const getVcsCommitDiff = vi.fn(async () => [{ ...commitFile, relPath: 'other.ts' }, commitFile])
  const listDirectory = overrides?.listDirectory
    ? vi.fn(overrides.listDirectory)
    : vi.fn(async (): Promise<FileTreeEntry[]> => [])
  const readProjectFile = overrides?.readProjectFile
    ? vi.fn(overrides.readProjectFile)
    : vi.fn(async (_project: string, relPath: string): Promise<FileContentResult> => ({
        relPath, absPath: relPath, content: `file: ${relPath}`, encoding: 'utf8', lineEnding: 'LF',
        isBinary: false, truncated: false, lineCount: 1, mtimeMs: 0
      }))
  const store = createWorkbenchStore({ getFileDiff, getVcsCommitDiff, readProjectFile, listDirectory }, {
    maxDiffCacheEntries: 5, maxPreviewCacheEntries: 8
  })
  return { actions: store.getState(), state: () => store.getState().byProject[project],
    getFileDiff, getVcsCommitDiff, readProjectFile, listDirectory }
}

describe('workbench LRU', () => {
  it('touches, updates, removes and evicts oldest unpinned keys without mutating inputs', () => {
    const cache = { a: 1, b: 2, c: 3 }
    const order = ['a', 'b', 'c']
    const pinned = new Set(['a'])
    expect(lruTouch(order, 'b')).toEqual(['a', 'c', 'b'])
    expect(lruPut(cache, order, 'b', 8, 3)).toEqual({
      cache: { ...cache, b: 8 }, order: ['a', 'c', 'b'], evictedKeys: []
    })
    expect(lruPut(cache, order, 'd', 4, 3, pinned)).toEqual({
      cache: { a: 1, c: 3, d: 4 }, order: ['a', 'c', 'd'], evictedKeys: ['b']
    })
    expect(lruEvictOverflow(cache, order, 1, pinned)).toEqual({
      cache: { a: 1 }, order: ['a'], evictedKeys: ['b', 'c']
    })
    expect(lruRemove(cache, order, 'a')).toEqual({ cache: { b: 2, c: 3 }, order: ['b', 'c'] })
    expect(order).toEqual(['a', 'b', 'c'])
    expect(cache).toEqual({ a: 1, b: 2, c: 3 })
  })

  it('keeps 8 tabs but only 5 views; restores the original baseline, undo and scroll, then closes cleanly', async () => {
    const { actions, state, getFileDiff } = await makeWorkbench()
    const paths = Array.from({ length: 8 }, (_, i) => `file-${i + 1}.ts`)
    const keys = paths.map(p => makeDiffViewKey(p, baseline.source, baseline.sessionId))
    const ids: string[] = []
    for (const path of paths) {
      await actions.openDiffTab(project, path, baseline)
      ids.push(state().activeTabId)
      if (ids.length === 1) actions.setTabScroll(project, ids[0], 420, 18)
    }
    const id = ids[0]
    const scroll = { scrollTop: 420, scrollLeft: 18 }
    const meta = { relPath: paths[0], baselineSource: 'session', baselineSessionId: baseline.sessionId, canUndo: true }
    expect(Object.keys(state().diffViewByKey)).toEqual(keys.slice(3))
    expect(state().tabs).toEqual(expect.arrayContaining(ids.map(id => expect.objectContaining({ id }))))
    expect(state().tabScrollById[id]).toMatchObject(scroll)
    expect(state().diffMetaByTabId[id]).toMatchObject(meta)

    actions.setActiveTab(project, id)
    await actions.rehydrateDiffTab(project, id, 'unrelated-session')
    expect(getFileDiff).toHaveBeenCalledTimes(9)
    expect(getFileDiff).toHaveBeenLastCalledWith(project, paths[0], baseline)
    expect(Object.keys(state().diffViewByKey)).toHaveLength(5)
    expect(state().diffViewByKey[keys[0]]).toMatchObject({ relPath: paths[0], canUndo: true })
    expect(state().tabScrollById[id]).toMatchObject(scroll)
    expect(state().diffMetaByTabId[id]).toMatchObject(meta)

    actions.closeTab(project, id)
    expect(state().tabs).not.toContainEqual(expect.objectContaining({ id }))
    expect(state().diffViewByKey[keys[0]]).toBeUndefined()
    expect(state().diffCacheOrder).not.toContain(keys[0])
    expect(state().tabScrollById[id]).toBeUndefined()
    expect(state().diffMetaByTabId[id]).toBeUndefined()
  })

  it('shares five slots with historical tabs and restores the selected file from the original commit', async () => {
    const { actions, state, getVcsCommitDiff } = await makeWorkbench()
    const rev = 'abc123'
    actions.openCommitFileDiffTab(project, rev, commitFile)
    const id = state().activeTabId
    const key = makeCommitDiffViewKey(rev, commitFile.relPath)
    const initial = state().diffViewByKey[key]
    for (let i = 0; i < 5; i++) await actions.openDiffTab(project, `current-${i}`, baseline)
    expect(Object.keys(state().diffViewByKey)).toHaveLength(5)
    expect(state().diffViewByKey[key]).toBeUndefined()
    actions.setActiveTab(project, id)
    await actions.rehydrateDiffTab(project, id)
    expect(getVcsCommitDiff).toHaveBeenCalledExactlyOnceWith(project, rev)
    expect(state().diffViewByKey[key]).toEqual(initial)
    expect(initial).toMatchObject({ baselineContent: commitFile.oldContent, diskContent: commitFile.newContent, canMutate: false })
    expect(Object.keys(state().diffViewByKey)).toHaveLength(5)
  })

  it('evicts preview payloads above eight and reloads a missing preview on demand', async () => {
    const { actions, state, readProjectFile } = await makeWorkbench()
    await actions.openFilePreview(project, 'first')
    const id = state().activeTabId
    const first = state().fileContentByPath.first
    for (let i = 0; i < 8; i++) await actions.openFilePreview(project, `preview-${i}`)
    expect(Object.keys(state().fileContentByPath)).toHaveLength(8)
    expect(state().fileContentByPath.first).toBeUndefined()
    actions.setActiveTab(project, id)
    await actions.rehydratePreviewTab(project, id)
    expect(readProjectFile).toHaveBeenCalledTimes(10)
    expect(readProjectFile).toHaveBeenLastCalledWith(project, 'first')
    expect(state().fileContentByPath.first).toEqual(first)
    expect(Object.keys(state().fileContentByPath)).toHaveLength(8)
  })

  it('ignores stale out-of-order loadDirectory and refreshFilePreview responses', async () => {
    let resolveSlowDir!: (entries: FileTreeEntry[]) => void
    let dirCall = 0
    let resolveSlowFile!: (res: FileContentResult) => void
    let fileCall = 0

    const { actions, state } = await makeWorkbench({
      listDirectory: () => {
        dirCall += 1
        if (dirCall === 1) {
          return new Promise<FileTreeEntry[]>((resolve) => {
            resolveSlowDir = resolve
          })
        }
        return Promise.resolve([{ name: 'fresh.ts', relPath: 'fresh.ts', isDirectory: false, size: 12, mtimeMs: 2 }])
      },
      readProjectFile: (_proj, relPath) => {
        fileCall += 1
        if (fileCall === 1) {
          return new Promise<FileContentResult>((resolve) => {
            resolveSlowFile = resolve
          })
        }
        return Promise.resolve({
          relPath, absPath: relPath, content: 'fresh-content', encoding: 'utf8',
          lineEnding: 'LF', isBinary: false, truncated: false, lineCount: 1, mtimeMs: 2
        })
      }
    })

    const slowDirPromise = actions.loadDirectory(project, '')
    await actions.loadDirectory(project, '')
    resolveSlowDir([{ name: 'stale.ts', relPath: 'stale.ts', isDirectory: false, size: 12, mtimeMs: 1 }])
    await slowDirPromise
    expect(state().treeByDir['']).toEqual([{ name: 'fresh.ts', relPath: 'fresh.ts', isDirectory: false, size: 12, mtimeMs: 2 }])

    const slowPreviewPromise = actions.refreshFilePreview(project, 'a.ts', { force: true })
    await actions.refreshFilePreview(project, 'a.ts', { force: true })
    resolveSlowFile({
      relPath: 'a.ts', absPath: 'a.ts', content: 'stale-content', encoding: 'utf8',
      lineEnding: 'LF', isBinary: false, truncated: false, lineCount: 1, mtimeMs: 1
    })
    await slowPreviewPromise
    expect(state().fileContentByPath['a.ts']?.content).toBe('fresh-content')
  })

  it('guards out-of-order refreshDiffTab responses and prunes deleted projects/sessions cleanly', async () => {
    const storeModule = '@renderer/stores/workbenchStore'
    const { createWorkbenchStore } = await import(storeModule)
    let resolveSlowDiff!: (view: FileDiffView) => void
    let diffCall = 0
    const getFileDiff = vi.fn((_proj: string, relPath: string): Promise<FileDiffView> => {
      diffCall += 1
      if (diffCall === 2) {
        return new Promise<FileDiffView>((resolve) => {
          resolveSlowDiff = resolve
        })
      }
      return Promise.resolve({
        relPath,
        baselineSource: 'session',
        baselineState: 'snapshot',
        baselineContent: 'old',
        diskContent: `content-${diffCall}`,
        baselineExists: true,
        diskExists: true,
        isBinary: false,
        canMutate: true,
        diskSha256: `sha-${diffCall}`,
        lineEnding: 'LF',
        hunks: [],
        externalConflict: false,
        canUndo: true,
        diskMtimeMs: null
      })
    })
    const store = createWorkbenchStore({
      getFileDiff,
      getVcsCommitDiff: async () => [],
      readProjectFile: async (_p: string, relPath: string): Promise<FileContentResult> => ({
        relPath, absPath: relPath, content: '', encoding: 'utf8', lineEnding: 'LF',
        isBinary: false, truncated: false, lineCount: 0, mtimeMs: 0
      }),
      listDirectory: async () => []
    })

    await store.getState().openDiffTab(project, 'race.ts', baseline)
    const slowRefresh = store.getState().refreshDiffTab(project, 'race.ts', baseline)
    await store.getState().refreshDiffTab(project, 'race.ts', baseline)
    resolveSlowDiff({
      relPath: 'race.ts',
      baselineSource: 'session',
      baselineState: 'snapshot',
      baselineContent: 'old',
      diskContent: 'stale-diff',
      baselineExists: true,
      diskExists: true,
      isBinary: false,
      canMutate: true,
      diskSha256: 'sha-stale',
      lineEnding: 'LF',
      hunks: [],
      externalConflict: false,
      canUndo: true,
      diskMtimeMs: null
    })
    await slowRefresh

    const tabMeta = store.getState().byProject[project]?.diffMetaByTabId['diff:race.ts']
    const cachedKey = makeDiffViewKey('race.ts', baseline.source, baseline.sessionId)
    expect(store.getState().byProject[project]?.diffViewByKey[cachedKey]?.diskContent).toBe('content-3')
    expect(tabMeta?.hunkCount).toBe(0)

    // pruneEntities clears removed project/session entries cleanly
    store.getState().ensureProject('removed-proj')
    await store.getState().openDiffTab('removed-proj', 'x.ts', baseline)
    store.getState().pruneEntities(new Set([project]), new Set(['original-session']))
    expect(store.getState().byProject['removed-proj']).toBeUndefined()
    expect(store.getState().byProject[project]).toBeDefined()
    store.getState().reset()
  })

  it('bounds runtime Map and Set caches with oldest-entry eviction', () => {
    const cache = new Map<string, number>()
    setBoundedMapEntry(cache, 'a', 1, 2)
    setBoundedMapEntry(cache, 'b', 2, 2)
    setBoundedMapEntry(cache, 'a', 10, 2) // refresh existing moves to newest without evicting b
    setBoundedMapEntry(cache, 'c', 3, 2) // evicts oldest b
    expect([...cache.entries()]).toEqual([['a', 10], ['c', 3]])

    const seen = new Set<string>()
    addBoundedSetEntry(seen, 'x', 2)
    addBoundedSetEntry(seen, 'y', 2)
    addBoundedSetEntry(seen, 'z', 2)
    expect([...seen]).toEqual(['y', 'z'])
  })
})

describe('bounded process output', () => {
  it('wraps in FIFO order, counts evictions and resets the ring and its counters', () => {
    const ring = new OutputRingBuffer({ maxLines: 3, maxLineChars: 4 })
    const clipped = ring.push('abc😀def')
    expect(clipped).toBe('abc... [truncated 5 chars]')
    for (const line of ['two', '三', 'four', '末']) ring.push(line)
    expect(ring.toArray()).toEqual(['三', 'four', '末'])
    expect(ring.tail(2)).toEqual(['four', '末'])
    expect(ring.tail(0)).toEqual([])
    expect(ring.tail(50)).toEqual(ring.toArray())
    expect(ring.getStats()).toEqual({ lineCount: 3, totalBytes: 10, droppedLines: 2, truncatedLines: 1 })
    ring.clear()
    expect(ring.toArray()).toEqual([])
    expect(ring.getStats()).toEqual({ lineCount: 0, totalBytes: 0, droppedLines: 0, truncatedLines: 0 })
  })

  it('counts UTF-8 bytes, evicts multiple entries, and never splits a multibyte character', () => {
    const ring = new OutputRingBuffer({ maxTotalBytes: 8 })
    ring.push('一')
    ring.push('二')
    expect(ring.push('中😀文')).toBe('中😀')
    expect(ring.toArray()).toEqual(['中😀'])
    expect(ring.getStats()).toEqual({ lineCount: 1, totalBytes: 7, droppedLines: 2, truncatedLines: 1 })
    expect(ring.push('中文😀')).toBe('中文')
    expect(ring.getStats().totalBytes).toBe(Buffer.byteLength('中文'))
    const both = new OutputRingBuffer({ maxLineChars: 3, maxTotalBytes: 5 })
    expect(both.push('中😀文')).toBe('中')
    expect(both.getStats().truncatedLines).toBe(1)
  })

  it('keeps the truncation notice inside the final IPC budget without double counting', () => {
    for (const max of [TOOL_ARGS_CORE_MAX_CHARS, TOOL_OUTPUT_CORE_MAX_CHARS]) {
      const raw = 'x'.repeat(max + 10_000)
      expect(clampBoundedText('ok', max)).toBe('ok')
      const adapterText = clampBoundedText(raw, max)
      expect(adapterText).toBe(`${raw.slice(0, max)}\n... [truncated 10000 chars]`)
      for (const text of [raw, adapterText]) {
        const bounded = fitToolPreview(text, max)
        const [prefix, marker] = bounded.split('\n')
        expect(bounded.length).toBeLessThanOrEqual(max)
        expect(prefix).toBe(raw.slice(0, prefix.length))
        expect(marker).toBe(`... [truncated ${raw.length - prefix.length} chars]`)
        expect(fitToolPreview(bounded, max)).toBe(bounded)
      }
    }
  })

  it('applies JSON-RPC overrides to the diagnostic history and onStderr callback', async () => {
    const received: string[] = []
    const client = new JsonRpcStdioClient(process.execPath, ['-e', 'console.error("abcde\\n二\\nend")'],
      process.cwd(), {
        onNotification() {}, onServerRequest() {},
        onStderr(line) { received.push(line) },
        onExit: () => finish()
      }, { maxLines: 2, maxLineChars: 3 })
    let finish!: () => void
    const exited = new Promise<void>(resolve => { finish = resolve })
    client.start()
    await exited
    expect(received).toEqual(['abc... [truncated 2 chars]', '二', 'end'])
    expect(client.getRecentStderr()).toEqual(['二', 'end'])
    expect(client.getStderrStats()).toEqual({ lineCount: 2, totalBytes: 6, droppedLines: 1, truncatedLines: 1 })
  })
})

describe('renderer output budgets', () => {
  it('collapses by character or line budget and hard caps the expanded text', () => {
    expect(formatCollapsibleOutput('ok')).toMatchObject({
      preview: 'ok', fullText: 'ok', isTruncated: false, omittedChars: 0, omittedLines: 0
    })
    const long = 'x'.repeat(500)
    expect(formatCollapsibleOutput(long)).toMatchObject({
      preview: 'x'.repeat(480), fullText: long, isTruncated: true, omittedChars: 20, omittedLines: 0
    })
    const lines = Array.from({ length: 12 }, (_, i) => `line${i}`)
    const raw = lines.join('\n')
    const preview = lines.slice(0, 8).join('\n')
    expect(formatCollapsibleOutput(raw)).toMatchObject({
      preview, fullText: raw, isTruncated: true, omittedChars: raw.length - preview.length, omittedLines: 4
    })
    const huge = 'x'.repeat(40 * 1024)
    const view = formatCollapsibleOutput(huge)
    expect(view.isTruncated).toBe(true)
    expect(view.fullText).toBe('x'.repeat(32_768) + '\n... [已超出单条上限，额外截断 8192 字符]')
  })

  it('retains valid UTF-8 terminal tails and evicts only the oldest or orphaned exited buffers', () => {
    const registry = new TerminalBufferRegistry({ maxBytesPerTerminal: 256, maxExitedTerminals: 2 })
    for (const [id, prefix] of [['live', '中'], ['first', '😀']]) {
      registry.append(id, prefix.repeat(10))
      const tail = registry.append(id, 'x'.repeat(254))
      expect(tail).toBe('x'.repeat(254))
      expect(registry.getByteSize(id)).toBe(Buffer.byteLength(tail))
      expect(registry.append(id, '中😀')).toBe('x'.repeat(249) + '中😀')
      expect(registry.getByteSize(id)).toBe(256)
    }
    for (const id of ['first', 'second', 'third']) registry.markExited(id, 0)
    expect(registry.has('first')).toBe(false)
    expect(registry.get('second')).toContain('code=0')
    expect(registry.pruneExitedNotIn(new Set(['third']))).toEqual(['second'])
    expect(registry.has('live')).toBe(true)
    expect(registry.has('third')).toBe(true)
    expect(registry.size()).toBe(2)
  })

  it('configures the actual xterm instance with the shared scrollback limit', () => {
    const source = readFileSync(new URL('../src/renderer/components/TerminalPanel.tsx', import.meta.url), 'utf8')
    expect(source).toMatch(/new Terminal\(\{[^}]*\bscrollback:\s*TERMINAL_SCROLLBACK_LIMIT\b/)
  })
})
