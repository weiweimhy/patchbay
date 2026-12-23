import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type {
  FileContentResult,
  FileDiffView,
  WriteProjectFileInput,
  WriteProjectFileResult
} from '@shared/types'
import {
  disambiguateTabLabels,
  WORKBENCH_PERSIST_STORAGE_KEY,
  type StorageLike
} from '@renderer/utils/workbenchHelpers'

const repoRoot = path.resolve(__dirname, '..')
const quickEditDraftsModPath = '@renderer/stores/quickEditDrafts'
const workbenchStoreModPath = '@renderer/stores/workbenchStore'

async function loadQuickEditDraftsModule() {
  return await import(quickEditDraftsModPath)
}

async function loadWorkbenchStoreModule() {
  return await import(workbenchStoreModPath)
}

function makeMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>()
  return {
    store,
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => {
      store.set(k, v)
    },
    removeItem: (k) => {
      store.delete(k)
    }
  }
}

function makeEditableFile(
  relPath: string,
  content: string,
  overrides?: Partial<FileContentResult>
): FileContentResult {
  const sha = overrides?.sha256 ?? `sha-${relPath}-${content.length}-${content.slice(0, 8)}`
  return {
    relPath,
    absPath: `D:\\repo\\${relPath.replace(/\//g, '\\')}`,
    content,
    encoding: 'utf-8',
    lineEnding: content.includes('\r\n') ? 'CRLF' : 'LF',
    eolKind: content.includes('\r\n') ? 'CRLF' : content.includes('\n') ? 'LF' : 'none',
    sha256: sha,
    editability: { allowed: true },
    isBinary: false,
    truncated: false,
    lineCount: content ? content.split(/\r?\n/).length : 0,
    mtimeMs: 1000,
    ...overrides
  }
}

function makeMockDeps(overrides?: Record<string, unknown>) {
  const readProjectFile = vi.fn(
    async (_projectId: string, relPath: string, worktreePath?: string | null) => {
      const tag = worktreePath ? `wt:${worktreePath}` : 'main'
      return makeEditableFile(relPath, `content(${tag}):${relPath}\n`, {
        absPath: worktreePath
          ? `${worktreePath}\\${relPath.replace(/\//g, '\\')}`
          : `D:\\repo\\${relPath.replace(/\//g, '\\')}`,
        sha256: `sha:${tag}:${relPath}`
      })
    }
  )

  const writeProjectFile = vi.fn(
    async (input: WriteProjectFileInput): Promise<WriteProjectFileResult> => ({
      ok: true,
      changed: true,
      file: makeEditableFile(input.relPath, input.content, {
        sha256: `sha:saved:${input.content}`,
        mtimeMs: 2000
      })
    })
  )

  return {
    listDirectory: vi.fn(async () => []),
    readProjectFile,
    writeProjectFile,
    getFileDiff: vi.fn(
      async (_pid: string, relPath: string): Promise<FileDiffView> => ({
        relPath,
        baselineSource: 'vcs',
        baselineState: 'snapshot',
        baselineContent: '',
        diskContent: '',
        baselineExists: true,
        diskExists: true,
        isBinary: false,
        canMutate: true,
        diskSha256: 'sha-empty',
        lineEnding: 'LF',
        diskMtimeMs: 1000,
        hunks: [],
        canUndo: false,
        externalConflict: false
      })
    ),
    getVcsKind: vi.fn(async () => 'git' as const),
    getVcsBranch: vi.fn(async () => 'main'),
    getVcsStatus: vi.fn(async () => []),
    getVcsLog: vi.fn(async () => []),
    getVcsCommitDiff: vi.fn(async () => []),
    getVcsBlame: vi.fn(async () => []),
    listTerminals: vi.fn(async () => []),
    createTerminal: vi.fn(async (projectId: string) => ({
      terminalId: 't1',
      projectId,
      title: 'shell',
      shell: 'pwsh',
      cwd: 'D:\\repo',
      alive: true,
      createdAt: 1
    })),
    closeTerminal: vi.fn(async () => {}),
    ...overrides
  }
}

describe('P14.3 Quick Edit scope isolation, draft state machine & RightWorkbench convergence', () => {
  describe('Canonical scope key & pure draft state machine', () => {
    it('canonicalizes Windows drive casing, slashes, and main vs linked worktree keys identically', async () => {
      const { makePreviewCacheKey, makePreviewTabId, makeQuickEditScopeKey } =
        await loadQuickEditDraftsModule()
      const wtWin = 'D:\\WorkSpace\\repo.worktrees\\feat-a\\'
      const wtUnix = 'd:/WorkSpace/repo.worktrees/feat-a'

      expect(makeQuickEditScopeKey('p1', null, 'src/app.ts')).toBe('p1\0\0src/app.ts')
      expect(makeQuickEditScopeKey('p1', undefined, '\\src\\app.ts')).toBe('p1\0\0src/app.ts')
      expect(makeQuickEditScopeKey('p1', wtWin, 'src\\app.ts')).toBe(
        makeQuickEditScopeKey('p1', wtUnix, 'src/app.ts')
      )

      expect(makePreviewCacheKey('src/app.ts', null)).toBe('src/app.ts')
      expect(makePreviewCacheKey('src/app.ts', wtWin)).toBe(makePreviewCacheKey('src/app.ts', wtUnix))
      expect(makePreviewCacheKey('src/app.ts', wtWin)).not.toBe(makePreviewCacheKey('src/app.ts', null))

      expect(makePreviewTabId('src/app.ts', null)).toBe('preview:src/app.ts')
      expect(makePreviewTabId('src/app.ts', wtWin)).toBe(makePreviewTabId('src/app.ts', wtUnix))
      expect(makePreviewTabId('src/app.ts', wtWin)).not.toBe('preview:src/app.ts')
      expect(makePreviewTabId('C:/outside/notes.md', null, true)).toBe('preview:ext:C:/outside/notes.md')
    })

    it('rejects non-editable, external, binary, truncated, or missing-sha files when entering edit', async () => {
      const { enterQuickEditDraft } = await loadQuickEditDraftsModule()
      const base = makeEditableFile('src/a.ts', 'const a = 1\n')

      expect(
        enterQuickEditDraft({}, { projectId: 'p1', relPath: 'src/a.ts', file: { ...base, isExternal: true } }).draft
      ).toBeNull()
      expect(
        enterQuickEditDraft({}, { projectId: 'p1', relPath: 'src/a.ts', file: { ...base, editability: { allowed: false, reason: 'sensitive' } } }).draft
      ).toBeNull()
      expect(
        enterQuickEditDraft({}, { projectId: 'p1', relPath: 'src/a.ts', file: { ...base, truncated: true } }).draft
      ).toBeNull()
      expect(
        enterQuickEditDraft({}, { projectId: 'p1', relPath: 'src/a.ts', file: { ...base, sha256: undefined } }).draft
      ).toBeNull()
    })

    it('transitions readonly -> clean <-> dirty (undo restores clean) -> saving -> clean/conflict/error', async () => {
      const {
        beginQuickEditSave,
        completeQuickEditSaveFailure,
        enterQuickEditDraft,
        hasDirtyQuickEditDraft,
        reloadQuickEditDraftFromDisk,
        updateQuickEditDraftText
      } = await loadQuickEditDraftsModule()

      const file = makeEditableFile('src/a.ts', 'line1\r\nline2\r\n', { sha256: 'sha-v1' })
      const entered = enterQuickEditDraft({}, { projectId: 'p1', worktreePath: null, relPath: 'src/a.ts', file, now: 10 })
      expect(entered.draft).not.toBeNull()
      const scopeKey = entered.draft!.scopeKey
      expect(entered.draft).toMatchObject({
        baseText: 'line1\nline2\n',
        text: 'line1\nline2\n',
        baseSha256: 'sha-v1',
        eolKind: 'CRLF',
        dirty: false,
        status: 'clean',
        revision: 0
      })

      // Edit -> dirty
      let drafts = updateQuickEditDraftText(entered.drafts, scopeKey, 'line1\nline2-edited\n', 20)
      expect(drafts[scopeKey]).toMatchObject({ dirty: true, status: 'dirty', revision: 1 })
      expect(hasDirtyQuickEditDraft(drafts, { projectId: 'p1' })).toBe(true)

      // Undo back to baseText -> automatically clean
      drafts = updateQuickEditDraftText(drafts, scopeKey, 'line1\nline2\n', 30)
      expect(drafts[scopeKey]).toMatchObject({ dirty: false, status: 'clean', revision: 2 })
      expect(hasDirtyQuickEditDraft(drafts, { projectId: 'p1' })).toBe(false)

      // Edit again and start saving -> saving
      drafts = updateQuickEditDraftText(drafts, scopeKey, 'line1\nline3\n', 40)
      const save1 = beginQuickEditSave(drafts, scopeKey, 50)
      expect(save1.ticket).toMatchObject({
        scopeKey,
        expectedSha256: 'sha-v1',
        content: 'line1\nline3\n',
        revision: 3
      })
      drafts = save1.drafts
      expect(drafts[scopeKey]).toMatchObject({ status: 'saving', savingRevision: 3 })

      // Duplicate concurrent save is rejected while in flight
      const dupSave = beginQuickEditSave(drafts, scopeKey, 55)
      expect(dupSave.ticket).toBeNull()
      expect(dupSave.error?.code).toBe('FILE_BUSY')

      // Save fails with CONFLICT -> preserves text & baseSha256, sets status='conflict'
      drafts = completeQuickEditSaveFailure(
        drafts,
        scopeKey,
        3,
        { code: 'CONFLICT', message: 'disk changed' },
        60
      )
      expect(drafts[scopeKey]).toMatchObject({
        status: 'conflict',
        dirty: true,
        text: 'line1\nline3\n',
        baseSha256: 'sha-v1',
        externalDiskChanged: true,
        savingRevision: null,
        errorCode: 'CONFLICT'
      })

      // Reload from disk clears conflict and updates base
      const freshDisk = makeEditableFile('src/a.ts', 'external\r\nline2\r\n', { sha256: 'sha-v2' })
      drafts = reloadQuickEditDraftFromDisk(drafts, scopeKey, freshDisk, { keepEditing: true }, 70)
      expect(drafts[scopeKey]).toMatchObject({
        status: 'clean',
        dirty: false,
        baseText: 'external\nline2\n',
        text: 'external\nline2\n',
        baseSha256: 'sha-v2',
        externalDiskChanged: false,
        errorCode: null
      })
    })

    it('preserves user keystrokes typed while a save is in flight and rebases baseSha256 safely', async () => {
      const {
        beginQuickEditSave,
        completeQuickEditSaveSuccess,
        enterQuickEditDraft,
        updateQuickEditDraftText
      } = await loadQuickEditDraftsModule()

      const file = makeEditableFile('src/live.ts', 'v0\n', { sha256: 'sha-0' })
      const entered = enterQuickEditDraft({}, { projectId: 'p1', relPath: 'src/live.ts', file })
      const scopeKey = entered.draft!.scopeKey

      let drafts = updateQuickEditDraftText(entered.drafts, scopeKey, 'v1\n')
      const save1 = beginQuickEditSave(drafts, scopeKey)
      drafts = save1.drafts
      expect(save1.ticket?.revision).toBe(1)

      // User continues typing while save1 is in flight (revision advances to 2)
      drafts = updateQuickEditDraftText(drafts, scopeKey, 'v1 + typing during save\n')
      expect(drafts[scopeKey]).toMatchObject({
        status: 'saving',
        revision: 2,
        savingRevision: 1,
        text: 'v1 + typing during save\n'
      })

      // save1 completes with v1 snapshot -> MUST NOT clobber newer text, MUST rebase baseSha256 to sha-1
      const savedV1 = makeEditableFile('src/live.ts', 'v1\n', { sha256: 'sha-1', mtimeMs: 3000 })
      drafts = completeQuickEditSaveSuccess(drafts, scopeKey, 1, savedV1)
      expect(drafts[scopeKey]).toMatchObject({
        baseText: 'v1\n',
        baseSha256: 'sha-1',
        text: 'v1 + typing during save\n',
        dirty: true,
        status: 'dirty',
        savingRevision: null
      })

      // Stale completion for a mismatched revision is ignored
      const save2 = beginQuickEditSave(drafts, scopeKey)
      drafts = save2.drafts
      expect(save2.ticket).toMatchObject({ expectedSha256: 'sha-1', revision: 2 })
      const ignored = completeQuickEditSaveSuccess(
        drafts,
        scopeKey,
        1,
        makeEditableFile('src/live.ts', 'stale\n', { sha256: 'sha-stale' })
      )
      expect(ignored).toBe(drafts)

      // Completing save2 with matching revision settles to clean
      const savedV2 = makeEditableFile('src/live.ts', 'v1 + typing during save\n', { sha256: 'sha-2' })
      drafts = completeQuickEditSaveSuccess(drafts, scopeKey, 2, savedV2)
      expect(drafts[scopeKey]).toMatchObject({
        baseSha256: 'sha-2',
        dirty: false,
        status: 'clean',
        savingRevision: null
      })
    })

    it('auto-rebases clean drafts on external refresh while shielding dirty drafts with externalDiskChanged', async () => {
      const {
        enterQuickEditDraft,
        makeQuickEditScopeKey,
        notifyQuickEditExternalDiskSnapshot,
        updateQuickEditDraftText
      } = await loadQuickEditDraftsModule()

      const f1 = makeEditableFile('src/clean.ts', 'a\n', { sha256: 'sha-a' })
      const f2 = makeEditableFile('src/dirty.ts', 'x\n', { sha256: 'sha-x' })
      let drafts = enterQuickEditDraft({}, { projectId: 'p1', relPath: 'src/clean.ts', file: f1 }).drafts
      drafts = enterQuickEditDraft(drafts, { projectId: 'p1', relPath: 'src/dirty.ts', file: f2 }).drafts

      const cleanKey = makeQuickEditScopeKey('p1', null, 'src/clean.ts')
      const dirtyKey = makeQuickEditScopeKey('p1', null, 'src/dirty.ts')
      drafts = updateQuickEditDraftText(drafts, dirtyKey, 'user unsaved edit\n')

      // External update on clean draft -> auto-rebases cleanly
      drafts = notifyQuickEditExternalDiskSnapshot(
        drafts,
        cleanKey,
        makeEditableFile('src/clean.ts', 'a-updated\n', { sha256: 'sha-a2' })
      )
      expect(drafts[cleanKey]).toMatchObject({
        baseText: 'a-updated\n',
        text: 'a-updated\n',
        baseSha256: 'sha-a2',
        dirty: false,
        externalDiskChanged: false
      })

      // Clean draft whose file became non-editable exits editing automatically
      drafts = notifyQuickEditExternalDiskSnapshot(
        drafts,
        cleanKey,
        makeEditableFile('src/clean.ts', 'huge', {
          editability: { allowed: false, reason: 'too-large' }
        })
      )
      expect(drafts[cleanKey]).toBeUndefined()

      // External update on dirty draft -> NEVER overwrites user text, marks externalDiskChanged
      drafts = notifyQuickEditExternalDiskSnapshot(
        drafts,
        dirtyKey,
        makeEditableFile('src/dirty.ts', 'disk-v2\n', { sha256: 'sha-x2' })
      )
      expect(drafts[dirtyKey]).toMatchObject({
        text: 'user unsaved edit\n',
        baseText: 'x\n',
        baseSha256: 'sha-x',
        dirty: true,
        externalDiskChanged: true,
        externalDiskSha256: 'sha-x2'
      })
    })
  })

  describe('workbenchStore worktree preview identity isolation & draft slice integration', () => {
    it('isolates same relPath across main repo and multiple worktrees in tabs, cache, seq guards, and disambiguation', async () => {
      const { createWorkbenchStore, makePreviewCacheKey, makePreviewTabId } =
        await loadWorkbenchStoreModule()
      const wtA = 'D:\\WorkSpace\\repo.worktrees\\feat-a'
      const wtB = 'D:\\WorkSpace\\repo.worktrees\\feat-b'
      let resolveSlowMain!: (res: FileContentResult) => void
      let mainReadCount = 0

      const deps = makeMockDeps({
        readProjectFile: vi.fn(async (_pid: string, relPath: string, worktreePath?: string | null) => {
          if (!worktreePath) {
            mainReadCount += 1
            if (mainReadCount === 1) {
              return await new Promise<FileContentResult>((resolve) => {
                resolveSlowMain = resolve
              })
            }
          }
          const tag = worktreePath ? `wt:${worktreePath}` : `main#${mainReadCount}`
          return makeEditableFile(relPath, `from:${tag}\n`, { sha256: `sha:${tag}` })
        })
      })
      const store = createWorkbenchStore(deps)

      await store.getState().openFilePreview('p1', 'src/index.ts', { worktreePath: wtA })
      await store.getState().openFilePreview('p1', 'src/index.ts', { worktreePath: wtB })
      const slowMainOpen = store.getState().openFilePreview('p1', 'src/index.ts', { worktreePath: null })
      // Concurrently refresh wtA while main read is still pending -> different seq keys, must NOT cancel each other
      await store.getState().refreshFilePreview('p1', 'src/index.ts', { worktreePath: wtA })
      resolveSlowMain(makeEditableFile('src/index.ts', 'from:main#1\n', { sha256: 'sha:main#1' }))
      await slowMainOpen

      const proj = store.getState().byProject['p1']!
      const mainTabId = makePreviewTabId('src/index.ts', null)
      const wtATabId = makePreviewTabId('src/index.ts', wtA)
      const wtBTabId = makePreviewTabId('src/index.ts', wtB)

      expect(proj.tabs.map((t: { id: string }) => t.id)).toEqual(
        expect.arrayContaining([mainTabId, wtATabId, wtBTabId])
      )
      expect(proj.fileContentByPath[makePreviewCacheKey('src/index.ts', null)]?.content).toBe('from:main#1\n')
      expect(proj.fileContentByPath[makePreviewCacheKey('src/index.ts', wtA)]?.content).toBe(`from:wt:${wtA}\n`)
      expect(proj.fileContentByPath[makePreviewCacheKey('src/index.ts', wtB)]?.content).toBe(`from:wt:${wtB}\n`)

      // Tab labels disambiguate same relPath across main repo and worktrees
      const labels = disambiguateTabLabels(proj.tabs)
      expect(labels[mainTabId]?.disambiguator).toContain('主仓库')
      expect(labels[wtATabId]?.disambiguator).toContain('feat-a')
      expect(labels[wtBTabId]?.disambiguator).toContain('feat-b')

      // Switching selectedWorktree preserves scoped preview caches across scopes
      expect(store.getState().setSelectedWorktree('p1', wtB)).toBe(true)
      const afterSwitch = store.getState().byProject['p1']!
      expect(afterSwitch.fileContentByPath[makePreviewCacheKey('src/index.ts', null)]?.content).toBe('from:main#1\n')
      expect(afterSwitch.fileContentByPath[makePreviewCacheKey('src/index.ts', wtA)]?.content).toBe(`from:wt:${wtA}\n`)
    })

    it('rehydratePreviewTab honors tab.worktreePath instead of selectedWorktree (including after cold restart)', async () => {
      const { createWorkbenchStore, makePreviewCacheKey, makePreviewTabId } =
        await loadWorkbenchStoreModule()
      const storage = makeMemoryStorage()
      const wtA = 'D:\\WorkSpace\\repo.worktrees\\feat-a'
      const wtB = 'D:\\WorkSpace\\repo.worktrees\\feat-b'
      const deps = makeMockDeps()

      const firstStore = createWorkbenchStore(deps, { storage, persistThrottleMs: 0 })
      await firstStore.getState().openFilePreview('p1', 'src/app.ts', { worktreePath: wtA })
      await firstStore.getState().openFilePreview('p1', 'src/app.ts', { worktreePath: null })

      const wtATabId = makePreviewTabId('src/app.ts', wtA)
      const mainTabId = makePreviewTabId('src/app.ts', null)

      // Cold restart restores persisted lightweight tab metadata (including worktreePath, never file content)
      const rawPersisted = storage.getItem(WORKBENCH_PERSIST_STORAGE_KEY) ?? ''
      expect(rawPersisted).not.toContain('content(wt:')

      const secondStore = createWorkbenchStore(deps, { storage, persistThrottleMs: 0 })
      secondStore.getState().ensureProject('p1')
      // User selects wtB in UI dropdown, then rehydrates wtA tab and main tab
      secondStore.getState().setSelectedWorktree('p1', wtB)

      await secondStore.getState().rehydratePreviewTab('p1', wtATabId)
      expect(deps.readProjectFile).toHaveBeenLastCalledWith('p1', 'src/app.ts', wtA)
      expect(
        secondStore.getState().byProject['p1']?.fileContentByPath[makePreviewCacheKey('src/app.ts', wtA)]?.content
      ).toBe(`content(wt:${wtA}):src/app.ts\n`)

      await secondStore.getState().rehydratePreviewTab('p1', mainTabId)
      expect(deps.readProjectFile).toHaveBeenLastCalledWith('p1', 'src/app.ts')
      expect(
        secondStore.getState().byProject['p1']?.fileContentByPath[makePreviewCacheKey('src/app.ts', null)]?.content
      ).toBe('content(main):src/app.ts\n')
    })

    it('keeps quickEditDrafts out of preview LRU and localStorage, and handles save/conflict/reload end-to-end', async () => {
      const { createWorkbenchStore } = await loadWorkbenchStoreModule()
      const storage = makeMemoryStorage()
      let resolveWrite!: (res: WriteProjectFileResult) => void
      const deps = makeMockDeps({
        writeProjectFile: vi.fn(
          () =>
            new Promise<WriteProjectFileResult>((resolve) => {
              resolveWrite = resolve
            })
        )
      })
      const store = createWorkbenchStore(deps, {
        storage,
        persistThrottleMs: 0,
        maxPreviewCacheEntries: 2
      })

      await store.getState().openFilePreview('p1', 'src/edit.ts')
      const draft = store.getState().enterQuickEdit('p1', 'src/edit.ts', { worktreePath: null })
      expect(draft).not.toBeNull()
      const scopeKey = draft!.scopeKey

      store.getState().updateQuickEditDraft(scopeKey, 'secret unsaved draft body\n')

      // Open 4 more preview tabs to trigger LRU eviction on fileContentByPath (maxPreviewCacheEntries = 2)
      for (let i = 0; i < 4; i++) {
        await store.getState().openFilePreview('p1', `src/other-${i}.ts`)
      }
      expect(store.getState().byProject['p1']?.fileContentByPath['src/edit.ts']).toBeUndefined()
      // Draft MUST survive preview LRU eviction intact!
      expect(store.getState().quickEditDrafts[scopeKey]?.text).toBe('secret unsaved draft body\n')
      // Draft MUST NEVER be serialized into localStorage!
      expect(storage.getItem(WORKBENCH_PERSIST_STORAGE_KEY) ?? '').not.toContain('secret unsaved draft body')

      // Save draft while typing more characters mid-flight
      const savePromise = store.getState().saveQuickEditDraft(scopeKey)
      expect(store.getState().quickEditDrafts[scopeKey]?.status).toBe('saving')
      store.getState().updateQuickEditDraft(scopeKey, 'secret unsaved draft body + extra\n')

      resolveWrite({
        ok: true,
        changed: true,
        file: makeEditableFile('src/edit.ts', 'secret unsaved draft body\n', {
          sha256: 'sha-after-save-1',
          mtimeMs: 5000
        })
      })
      const saveRes = await savePromise
      expect(saveRes.ok).toBe(true)
      expect(store.getState().quickEditDrafts[scopeKey]).toMatchObject({
        baseSha256: 'sha-after-save-1',
        text: 'secret unsaved draft body + extra\n',
        dirty: true,
        status: 'dirty'
      })
      // Preview cache is also refreshed with saved snapshot
      expect(store.getState().byProject['p1']?.fileContentByPath['src/edit.ts']?.sha256).toBe(
        'sha-after-save-1'
      )

      // External refresh does not overwrite dirty draft; explicit reload does
      await store.getState().refreshFilePreview('p1', 'src/edit.ts', { worktreePath: null })
      expect(store.getState().quickEditDrafts[scopeKey]).toMatchObject({
        text: 'secret unsaved draft body + extra\n',
        externalDiskChanged: true
      })

      await store.getState().reloadQuickEditDraftFromDisk(scopeKey, { keepEditing: true })
      expect(store.getState().quickEditDrafts[scopeKey]).toMatchObject({
        text: 'content(main):src/edit.ts\n',
        dirty: false,
        status: 'clean',
        externalDiskChanged: false
      })
    })

    it('protects dirty drafts as orphaned when their worktree is externally deleted and refuses main-repo writes', async () => {
      const { createWorkbenchStore, makePreviewTabId } = await loadWorkbenchStoreModule()
      const { getDirtyQuickEditDrafts, getQuickEditDraftForTab } = await loadQuickEditDraftsModule()
      const wtA = 'D:\\WorkSpace\\repo.worktrees\\feat-orphan'
      const deps = makeMockDeps()
      const store = createWorkbenchStore(deps)

      store.getState().setSelectedWorktree('p1', wtA)
      await store.getState().openFilePreview('p1', 'src/dirty.ts')
      await store.getState().openFilePreview('p1', 'src/clean.ts')

      const dirtyDraft = store.getState().enterQuickEdit('p1', 'src/dirty.ts', { worktreePath: wtA })!
      const cleanDraft = store.getState().enterQuickEdit('p1', 'src/clean.ts', { worktreePath: wtA })!
      store.getState().updateQuickEditDraft(dirtyDraft.scopeKey, 'must not lose this work\n')

      // Simulate external worktree removal (using slash/case variant)
      const handled = store
        .getState()
        .handleWorktreeRemoved('p1', 'd:/WorkSpace/repo.worktrees/feat-orphan/')
      expect(handled).toBe(true)
      expect(store.getState().selectedWorktreeByProject['p1']).toBeNull()

      // Clean draft and clean tab are removed
      expect(store.getState().quickEditDrafts[cleanDraft.scopeKey]).toBeUndefined()
      expect(
        store
          .getState()
          .byProject['p1']?.tabs.some((t: { id: string }) => t.id === makePreviewTabId('src/clean.ts', wtA))
      ).toBe(false)

      // Dirty draft & its tab survive, marked orphanedWorktree=true
      const orphan = store.getState().quickEditDrafts[dirtyDraft.scopeKey]
      expect(orphan).toMatchObject({
        dirty: true,
        orphanedWorktree: true,
        status: 'error',
        errorCode: 'WORKTREE_UNAVAILABLE',
        text: 'must not lose this work\n'
      })
      const dirtyTab = store
        .getState()
        .byProject['p1']?.tabs.find((t: { id: string }) => t.id === makePreviewTabId('src/dirty.ts', wtA))
      expect(dirtyTab).toBeDefined()
      expect(getQuickEditDraftForTab(store.getState().quickEditDrafts, 'p1', dirtyTab!)).toEqual(orphan)
      expect(getDirtyQuickEditDrafts(store.getState().quickEditDrafts, { projectId: 'p1' })).toHaveLength(1)

      // Attempting to save orphaned draft MUST refuse WITHOUT calling transport.writeProjectFile
      const saveAttempt = await store.getState().saveQuickEditDraft(dirtyDraft.scopeKey)
      expect(saveAttempt).toMatchObject({ ok: false, code: 'WORKTREE_UNAVAILABLE' })
      expect(deps.writeProjectFile).not.toHaveBeenCalled()

      // Closing the tab explicitly cleans up the orphaned draft
      store.getState().closeTab('p1', dirtyTab!.id)
      expect(store.getState().quickEditDrafts[dirtyDraft.scopeKey]).toBeUndefined()
    })

    it('cleans up drafts on resetProject, pruneEntities, and reset, and handles pure orphan reducer cleanly', async () => {
      const { createWorkbenchStore } = await loadWorkbenchStoreModule()
      const {
        enterQuickEditDraft,
        markWorktreeQuickEditDraftsOrphaned,
        resolvePreviewTabCacheKey
      } = await loadQuickEditDraftsModule()
      const deps = makeMockDeps()
      const store = createWorkbenchStore(deps)

      await store.getState().openFilePreview('p1', 'a.ts')
      await store.getState().openFilePreview('p2', 'b.ts')
      const d1 = store.getState().enterQuickEdit('p1', 'a.ts')!
      const d2 = store.getState().enterQuickEdit('p2', 'b.ts')!
      store.getState().updateQuickEditDraft(d1.scopeKey, 'edited-1')
      store.getState().updateQuickEditDraft(d2.scopeKey, 'edited-2')

      store.getState().resetProject('p1')
      expect(store.getState().quickEditDrafts[d1.scopeKey]).toBeUndefined()
      expect(store.getState().quickEditDrafts[d2.scopeKey]).toBeDefined()

      store.getState().pruneEntities(new Set(['p1']), new Set())
      expect(store.getState().quickEditDrafts[d2.scopeKey]).toBeUndefined()

      // Verify markWorktreeQuickEditDraftsOrphaned ignores unrelated scopes
      const mainFile = makeEditableFile('m.ts', 'm\n')
      const mainEntered = enterQuickEditDraft({}, { projectId: 'p1', worktreePath: null, relPath: 'm.ts', file: mainFile })
      const untouched = markWorktreeQuickEditDraftsOrphaned(mainEntered.drafts, 'p1', 'D:\\wt\\gone')
      expect(untouched).toBe(mainEntered.drafts)

      // Verify resolvePreviewTabCacheKey ignores non-preview tabs
      expect(resolvePreviewTabCacheKey({ kind: 'diff', relPath: 'a.ts' })).toBeNull()
    })
  })

  describe('G2 RightWorkbench convergence gate (P14.3 <= 1,400 lines)', () => {
    it('converges RightWorkbench.tsx to <= 1,400 lines with thin adapter extraction and zero static CM6 imports', () => {
      const rwSrc = fs.readFileSync(
        path.join(repoRoot, 'src/renderer/components/RightWorkbench.tsx'),
        'utf8'
      )
      const lineCount = rwSrc.split(/\r?\n/).length
      expect(lineCount).toBeLessThanOrEqual(1400)
      expect(rwSrc).toContain('useRightWorkbenchActions')
      expect(rwSrc).toContain('buildWorkbenchDiffMutationHandlers')
      expect(rwSrc).not.toContain("from '@codemirror/")
    })
  })
})
