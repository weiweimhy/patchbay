import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { TerminalTabInfo, VcsCommit, VcsDiscardResult, VcsFileStatus } from '@shared/types'
import {
  stripLeadingIncompleteAnsi,
  TerminalBufferRegistry,
  trimTailByUtf8Bytes
} from '@renderer/utils/outputTrim'
import {
  buildDiscardConfirmCopy,
  buildVcsStatusRows,
  clampTerminalFontSize,
  filterVcsCommits,
  findMatchingCommitForBlame,
  formatVcsDisplayPath,
  getBlameCommitAccentColor,
  getCommitSubmitDisabledReason,
  getDiscardBlockReason,
  getVcsStatusBadge,
  hasRestorableDiscardBackups,
  partitionDiscardTargets,
  resolveTerminalKeyAction
} from '@renderer/utils/vcsUiHelpers'
import { readRendererStyles } from './helpers/readRendererStyles'

describe('P5.7 VcsPanel & TerminalPanel UI Helpers and Keep-Alive Regressions', () => {
  describe('Git 3-state status grouping, badges, rename formatting & filtering', () => {
    const sampleItems: VcsFileStatus[] = [
      { relPath: 'src/staged.ts', status: 'modified', staged: true },
      { relPath: 'src/renamed.ts', origPath: 'src/old-name.ts', status: 'renamed', staged: true },
      { relPath: 'src/unstaged.ts', status: 'modified', staged: false },
      { relPath: 'src/deleted.ts', status: 'deleted', staged: false },
      { relPath: 'notes/draft.md', status: 'untracked' }
    ]

    it('groups Git items strictly into Staged, Unstaged, and Untracked sections with counts', () => {
      const rows = buildVcsStatusRows(sampleItems, 'git')
      expect(
        rows.map((r) =>
          r.kind === 'header' ? `H:${r.group}:${r.count}` : `I:${r.group}:${r.item.relPath}`
        )
      ).toEqual([
        'H:staged:2',
        'I:staged:src/staged.ts',
        'I:staged:src/renamed.ts',
        'H:unstaged:2',
        'I:unstaged:src/unstaged.ts',
        'I:unstaged:src/deleted.ts',
        'H:untracked:1',
        'I:untracked:notes/draft.md'
      ])
    })

    it('keeps SVN status flat and filters by both relPath and origPath', () => {
      const svnRows = buildVcsStatusRows(sampleItems, 'svn')
      expect(svnRows.every((r) => r.kind === 'item')).toBe(true)
      expect(svnRows).toHaveLength(5)

      const matchedByOrig = buildVcsStatusRows(sampleItems, 'git', 'old-name')
      expect(matchedByOrig).toHaveLength(2) // header + renamed item
      expect(matchedByOrig[0]).toMatchObject({ kind: 'header', group: 'staged', count: 1 })
      expect(matchedByOrig[1]).toMatchObject({
        kind: 'item',
        item: { relPath: 'src/renamed.ts', origPath: 'src/old-name.ts' }
      })
    })

    it('uses ? badge + Chinese tooltip for untracked and origPath -> relPath for renamed files', () => {
      expect(getVcsStatusBadge('untracked')).toEqual({
        code: '?',
        label: '未跟踪文件 (Untracked)'
      })
      expect(getVcsStatusBadge('modified').code).toBe('M')
      expect(
        formatVcsDisplayPath({ relPath: 'src/new.ts', origPath: 'src/old.ts' })
      ).toBe('src/old.ts → src/new.ts')
      expect(formatVcsDisplayPath({ relPath: 'src/plain.ts' })).toBe('src/plain.ts')
    })
  })

  describe('discardBlocked interception, confirm copy & persistent Undo bar predicate', () => {
    const items: VcsFileStatus[] = [
      { relPath: 'src/ok.ts', status: 'modified', staged: false },
      { relPath: 'src/new.txt', status: 'untracked' },
      { relPath: 'src/symlink-like.ts', status: 'modified', discardBlocked: true },
      { relPath: 'src/conflict.ts', status: 'conflicted' },
      { relPath: 'src/moved.ts', origPath: 'src/before.ts', status: 'renamed', staged: true }
    ]

    it('blocks discardBlocked, conflicted, and renamed items with Chinese explanations', () => {
      expect(getDiscardBlockReason(items[0])).toBeNull()
      expect(getDiscardBlockReason(items[1])).toBeNull()
      expect(getDiscardBlockReason(items[2])).toMatch(/安全护栏/)
      expect(getDiscardBlockReason(items[3])).toMatch(/冲突/)
      expect(getDiscardBlockReason(items[4])).toMatch(/重命名/)

      const part = partitionDiscardTargets(
        items.map((i) => i.relPath),
        items
      )
      expect(part.discardable.map((i) => i.relPath)).toEqual(['src/ok.ts', 'src/new.txt'])
      expect(part.blocked.map((b) => b.item.relPath)).toEqual([
        'src/symlink-like.ts',
        'src/conflict.ts',
        'src/moved.ts'
      ])
    })

    it('distinguishes untracked (move to trash/) vs tracked (revert to Git HEAD / SVN BASE) in confirm copy', () => {
      const gitCopy = buildDiscardConfirmCopy([items[0], items[1]], 'git')
      expect(gitCopy.message).toContain('Git HEAD')
      expect(gitCopy.message).toContain('移入私有 trash/')
      expect(gitCopy.details).toEqual([
        '[M → 还原至 Git HEAD] src/ok.ts',
        '[未跟踪 → 移入 trash/] src/new.txt'
      ])

      const svnCopy = buildDiscardConfirmCopy([items[0]], 'svn')
      expect(svnCopy.message).toContain('SVN BASE')
      expect(svnCopy.details[0]).toContain('SVN BASE')
    })

    it('keeps persistent Undo bar active whenever any backup has a valid trashPath', () => {
      const empty: VcsDiscardResult[] = []
      const noTrash: VcsDiscardResult[] = [{ relPath: 'a.ts', trashPath: null, restored: false }]
      const withTrash: VcsDiscardResult[] = [
        { relPath: 'a.ts', trashPath: null, restored: false },
        { relPath: 'b.ts', trashPath: 'C:/trash/b.ts', restored: true }
      ]

      expect(hasRestorableDiscardBackups(empty)).toBe(false)
      expect(hasRestorableDiscardBackups(noTrash)).toBe(false)
      expect(hasRestorableDiscardBackups(withTrash)).toBe(true)
    })
  })

  describe('Commit Log search, blame rev matching & dynamic commit disabled tooltips', () => {
    const commits: VcsCommit[] = [
      {
        rev: 'abcdef1234567890abcdef1234567890abcdef12',
        shortRev: 'abcdef1',
        author: 'Alice',
        date: '2026-12-07T00:00:00Z',
        message: 'feat(vcs): add grouped status view\n\nDetailed body line'
      },
      {
        rev: '9988776655443322110099887766554433221100',
        shortRev: '9988776',
        author: 'Bob',
        date: '2026-12-06T00:00:00Z',
        message: 'fix(term): keep xterm alive across tabs'
      }
    ]

    it('filters commits by message, author, full rev, and shortRev', () => {
      expect(filterVcsCommits(commits, '')).toHaveLength(2)
      expect(filterVcsCommits(commits, 'alice').map((c) => c.shortRev)).toEqual(['abcdef1'])
      expect(filterVcsCommits(commits, 'xterm').map((c) => c.shortRev)).toEqual(['9988776'])
      expect(filterVcsCommits(commits, '99887766').map((c) => c.shortRev)).toEqual(['9988776'])
    })

    it('matches 8-char blame revisions against 40-char log revisions and assigns deterministic blame colors', () => {
      expect(findMatchingCommitForBlame(commits, 'abcdef12')?.rev).toBe(commits[0].rev)
      expect(findMatchingCommitForBlame(commits, '9988776')?.rev).toBe(commits[1].rev)
      expect(findMatchingCommitForBlame(commits, 'deadbeef')).toBeNull()

      expect(getBlameCommitAccentColor('abcdef12')).toBe(getBlameCommitAccentColor('abcdef12'))
      expect(getBlameCommitAccentColor('abcdef12')).toMatch(/^var\(--/)
    })

    it('reports exact Chinese disabled reason for missing files vs missing commit message vs policy', () => {
      expect(
        getCommitSubmitDisabledReason({
          canCommitVcs: false,
          commitVcsReason: '主机禁止远端提交',
          busy: false,
          hasStatusItems: true,
          selectedCount: 1,
          message: 'msg'
        })
      ).toBe('主机禁止远端提交')

      expect(
        getCommitSubmitDisabledReason({
          canCommitVcs: true,
          commitVcsReason: null,
          busy: false,
          hasStatusItems: true,
          selectedCount: 0,
          message: ''
        })
      ).toContain('勾选')

      expect(
        getCommitSubmitDisabledReason({
          canCommitVcs: true,
          commitVcsReason: null,
          busy: false,
          hasStatusItems: true,
          selectedCount: 0,
          message: 'fix bug'
        })
      ).toContain('勾选')

      expect(
        getCommitSubmitDisabledReason({
          canCommitVcs: true,
          commitVcsReason: null,
          busy: false,
          hasStatusItems: true,
          selectedCount: 2,
          message: '   '
        })
      ).toContain('Commit Message')

      expect(
        getCommitSubmitDisabledReason({
          canCommitVcs: true,
          commitVcsReason: null,
          busy: false,
          hasStatusItems: true,
          selectedCount: 2,
          message: 'ready'
        })
      ).toBeNull()
    })
  })

  describe('Leading incomplete ANSI escape stripping & TerminalBufferRegistry replay', () => {
    it('strips severed CSI/OSC/ST fragments while preserving complete ESC sequences and plain text', () => {
      expect(stripLeadingIncompleteAnsi('[38;5;196mHello')).toBe('Hello')
      expect(stripLeadingIncompleteAnsi('38;5;196mHello')).toBe('Hello')
      expect(stripLeadingIncompleteAnsi(';5;196mHello')).toBe('Hello')
      expect(stripLeadingIncompleteAnsi('196mHello')).toBe('Hello')
      expect(stripLeadingIncompleteAnsi('?25hPS> ')).toBe('PS> ')
      expect(stripLeadingIncompleteAnsi(']0;PowerShell\x07PS> ')).toBe('PS> ')
      expect(stripLeadingIncompleteAnsi('Window Title\x1b\\PS> ')).toBe('PS> ')

      // Complete ANSI sequences & ordinary bracketed text MUST remain untouched
      expect(stripLeadingIncompleteAnsi('\x1b[32mgreen\x1b[0m')).toBe('\x1b[32mgreen\x1b[0m')
      expect(stripLeadingIncompleteAnsi('[INFO] server started')).toBe('[INFO] server started')
      expect(stripLeadingIncompleteAnsi('[123] payload')).toBe('[123] payload')
      expect(stripLeadingIncompleteAnsi('plain output')).toBe('plain output')
    })

    it('keeps trimTailByUtf8Bytes untouched while getReplay strips severed ANSI on truncated buffers', () => {
      const registry = new TerminalBufferRegistry({ maxBytesPerTerminal: 256, maxExitedTerminals: 2 })
      // Short non-truncated buffer is returned verbatim
      registry.append('short', '10m elapsed')
      expect(registry.wasTruncated('short')).toBe(false)
      expect(registry.getReplay('short')).toBe('10m elapsed')

      // Truncate right after `\x1b` so raw tail starts with `[38;5;196m` (15 + 241 = 256 bytes)
      const suffix = '[38;5;196mHELLO' + 'a'.repeat(241)
      const payload = 'Z'.repeat(30) + '\x1b' + suffix
      const rawTail = trimTailByUtf8Bytes(payload, 256)
      expect(rawTail.startsWith('[38;5;196mHELLO')).toBe(true)

      registry.append('cut', payload)
      expect(registry.wasTruncated('cut')).toBe(true)
      expect(registry.get('cut')).toBe(rawTail)
      expect(registry.getReplay('cut')).toBe('HELLO' + 'a'.repeat(241))
    })
  })

  describe('Terminal Ctrl+C selection copy routing & font size bounds', () => {
    const base = {
      type: 'keydown',
      ctrlKey: true,
      metaKey: false,
      shiftKey: false,
      altKey: false
    }

    it('copies on Ctrl+C only when text is selected, otherwise passes through SIGINT', () => {
      expect(resolveTerminalKeyAction({ ...base, key: 'c', hasSelection: true })).toBe(
        'copy-selection'
      )
      expect(resolveTerminalKeyAction({ ...base, key: 'C', hasSelection: true })).toBe(
        'copy-selection'
      )
      expect(resolveTerminalKeyAction({ ...base, key: 'c', hasSelection: false })).toBe(
        'passthrough'
      )
      expect(resolveTerminalKeyAction({ ...base, key: 'v', hasSelection: false })).toBe('paste')
      expect(resolveTerminalKeyAction({ ...base, key: 'v', shiftKey: true, hasSelection: false })).toBe(
        'paste'
      )
      expect(resolveTerminalKeyAction({ ...base, type: 'keyup', key: 'c', hasSelection: true })).toBe(
        'passthrough'
      )
      expect(resolveTerminalKeyAction({ ...base, altKey: true, key: 'c', hasSelection: true })).toBe(
        'passthrough'
      )
    })

    it('clamps terminal font sizes safely within [10, 20]', () => {
      expect(clampTerminalFontSize(8)).toBe(10)
      expect(clampTerminalFontSize(13.5)).toBe(13.5)
      expect(clampTerminalFontSize(26)).toBe(20)
      expect(clampTerminalFontSize(Number.NaN)).toBe(12.5)
    })
  })

  describe('workbenchStore log pagination & terminal exited state preservation', () => {
    it('paginates VCS log with offset deduplication and preserves exited terminal tabs', async () => {
      const storeModule = '@renderer/stores/workbenchStore'
      const { createWorkbenchStore } = await import(storeModule)
      const mkCommit = (n: number): VcsCommit => ({
        rev: `rev-${n}`,
        shortRev: `r${n}`,
        author: 'dev',
        date: '2026-12-07',
        message: `commit ${n}`
      })
      const initialPage = Array.from({ length: 200 }, (_, i) => mkCommit(i))
      const secondPage = [mkCommit(199), mkCommit(200), mkCommit(201)]

      const getVcsLog = vi
        .fn()
        .mockResolvedValueOnce(initialPage)
        .mockResolvedValueOnce(secondPage)

      const liveTerm: TerminalTabInfo = {
        terminalId: 't-1',
        projectId: 'p1',
        title: '终端 1',
        cwd: 'D:/repo',
        shell: 'powershell.exe',
        alive: true,
        createdAt: 1
      }
      const listTerminals = vi.fn().mockResolvedValueOnce([liveTerm]).mockResolvedValueOnce([])

      const getVcsBranch = vi
        .fn()
        .mockResolvedValueOnce('main')
        .mockResolvedValueOnce('feat/vcs-branch')

      const store = createWorkbenchStore({
        listDirectory: vi.fn(async () => []),
        readProjectFile: vi.fn(),
        getFileDiff: vi.fn(),
        getVcsKind: vi.fn(async () => 'git' as const),
        getVcsBranch,
        getVcsStatus: vi.fn(async () => []),
        getVcsLog,
        getVcsCommitDiff: vi.fn(async () => []),
        getVcsBlame: vi.fn(async () => []),
        listTerminals,
        createTerminal: vi.fn(),
        closeTerminal: vi.fn(async () => {})
      })

      await store.getState().refreshVcs('p1')
      expect(store.getState().byProject.p1.vcsBranch).toBe('main')
      expect(store.getState().byProject.p1.vcsLog).toHaveLength(200)
      expect(store.getState().byProject.p1.vcsLogHasMore).toBe(true)

      await store.getState().refreshVcsStatusSilently('p1')
      expect(store.getState().byProject.p1.vcsBranch).toBe('feat/vcs-branch')

      const added = await store.getState().loadMoreVcsLog('p1', 100)
      expect(getVcsLog).toHaveBeenLastCalledWith('p1', { limit: 100, offset: 200 })
      expect(added).toBe(2) // deduplicates rev-199
      expect(store.getState().byProject.p1.vcsLog).toHaveLength(202)
      expect(store.getState().byProject.p1.vcsLogHasMore).toBe(false)

      await store.getState().refreshTerminals('p1')
      expect(store.getState().byProject.p1.terminals[0]?.alive).toBe(true)

      store.getState().markTerminalExited('p1', 't-1')
      expect(store.getState().byProject.p1.terminals[0]?.alive).toBe(false)

      // Refreshing after natural exit still preserves the exited tab so user can click Restart
      await store.getState().refreshTerminals('p1')
      expect(store.getState().byProject.p1.terminals).toEqual([{ ...liveTerm, alive: false }])
    })
  })

  describe('P5.7 structural & Obsidian theme regressions', () => {
    const rightWorkbenchSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/RightWorkbench.tsx'),
      'utf8'
    )
    const terminalPanelSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/TerminalPanel.tsx'),
      'utf8'
    )
    const vcsPanelSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/renderer/components/VcsPanel.tsx'),
      'utf8'
    )
    const stylesCss = readRendererStyles()

    it('keeps TerminalPanel mounted in hidden containers inside RightWorkbench and wires xterm 16-color Obsidian palette', () => {
      expect(rightWorkbenchSrc).toContain('terminal-keepalive-slot')
      expect(rightWorkbenchSrc).toContain("display: isTerminalVisible ? 'flex' : 'none'")

      expect(terminalPanelSrc).toContain('attachCustomKeyEventHandler')
      expect(terminalPanelSrc).toContain('terminalBuffers.getReplay(')
      expect(terminalPanelSrc).toContain("background: '#0b0c0f'")
      expect(terminalPanelSrc).toContain("brightBlack: '#6e7685'")
      expect(terminalPanelSrc).toContain('clientWidth <= 32 || container.clientHeight <= 32')
      expect(terminalPanelSrc).toContain('openMenu({')

      const appSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/renderer/App.tsx'),
        'utf8'
      )
      const busSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/renderer/utils/terminalEventBus.ts'),
        'utf8'
      )
      expect(busSrc).toContain('onTerminalExit?.(')
      expect(appSrc).toContain('markTerminalExited')
    })

    it('wires VcsPanel ConfirmDialogHost, persistent Undo banner, commit loading/error states, and sticky Blame layout', () => {
      expect(vcsPanelSrc).toContain('confirmAction(')
      expect(vcsPanelSrc).not.toContain('modal-backdrop')
      expect(vcsPanelSrc).toContain('vcs-undo-banner')
      expect(vcsPanelSrc).toContain('loadingCommitRev')
      expect(vcsPanelSrc).toContain('commitInspectSeqRef')
      expect(vcsPanelSrc).toContain('handleOpenFileHistoryCommit')
      expect(vcsPanelSrc).toContain('handleJumpFromBlameToCommit')
      expect(vcsPanelSrc).toContain('SVN 提交至仓库')

      expect(stylesCss).toContain('.vcs-blame-meta-sticky')
      expect(stylesCss).toContain('width: max-content;')
    })
  })
})
