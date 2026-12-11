import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { readPromptComposerSource } from './helpers/readComponentBundle'
import type { StagedAttachment } from '@shared/types'
import {
  DEFAULT_SWITCH_CONTINUATION_PROMPT,
  DRAFT_STORAGE_KEY,
  extractReferencedFiles,
  findFirstEnabledIndex,
  findNextEnabledIndex,
  MAX_PERSISTED_DRAFTS,
  pruneOrphanPreviewUrls,
  readPersistedDrafts,
  removeReferencedFileFromText,
  upsertPersistedDraft,
  writePersistedDrafts,
  type PersistedDraftMap,
  type StorageLike
} from '@renderer/utils/composerHelpers'
import { readRendererStyles } from './helpers/readRendererStyles'

function createMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>()
  return {
    store,
    getItem(key) {
      return store.get(key) ?? null
    },
    setItem(key, value) {
      store.set(key, value)
    }
  }
}

describe('P5.5 PromptComposer, SwitchEngineModal & Single HandoffDrawer', () => {
  describe('draft localStorage persistence with LRU 30 cap and session isolation', () => {
    it('enforces LRU max 30 sessions, evicts oldest entries, deletes empty drafts, and keeps sessions isolated', () => {
      const storage = createMemoryStorage()
      let map: PersistedDraftMap = {}

      for (let i = 1; i <= 35; i++) {
        map = upsertPersistedDraft(map, `session-${i}`, `draft-${i}`, i * 1000)
      }
      writePersistedDrafts(map, storage)

      const loaded = readPersistedDrafts(storage)
      expect(Object.keys(loaded)).toHaveLength(MAX_PERSISTED_DRAFTS)
      expect(loaded['session-1']).toBeUndefined()
      expect(loaded['session-5']).toBeUndefined()
      expect(loaded['session-6']?.text).toBe('draft-6')
      expect(loaded['session-35']?.text).toBe('draft-35')

      // Touching session-6 refreshes its timestamp so it survives next eviction
      let next = upsertPersistedDraft(loaded, 'session-6', 'updated-6', 100_000)
      next = upsertPersistedDraft(next, 'session-36', 'draft-36', 101_000)
      expect(Object.keys(next)).toHaveLength(MAX_PERSISTED_DRAFTS)
      expect(next['session-6']?.text).toBe('updated-6')
      expect(next['session-7']).toBeUndefined()

      // Clearing draft removes only that session's entry
      next = upsertPersistedDraft(next, 'session-36', '')
      expect(next['session-36']).toBeUndefined()
      expect(next['session-35']?.text).toBe('draft-35')
    })

    it('gracefully ignores corrupt storage JSON and invalid entries', () => {
      const storage = createMemoryStorage()
      storage.setItem(DRAFT_STORAGE_KEY, '{corrupt json')
      expect(readPersistedDrafts(storage)).toEqual({})

      storage.setItem(
        DRAFT_STORAGE_KEY,
        JSON.stringify({
          valid: { text: 'hello', updatedAt: 123 },
          empty: { text: '', updatedAt: 456 },
          bad: 'not-an-object'
        })
      )
      expect(readPersistedDrafts(storage)).toEqual({
        valid: { text: 'hello', updatedAt: 123 }
      })
    })
  })

  describe('previewUrls orphan cleanup', () => {
    it('reclaims unreferenced base64 preview URLs after attachment removal or send and preserves active ones', () => {
      const att1: StagedAttachment = {
        id: 'att-1',
        fileName: 'a.png',
        mimeType: 'image/png',
        absPath: '/tmp/a.png',
        size: 100
      }
      const att2: StagedAttachment = {
        id: 'att-2',
        fileName: 'b.png',
        mimeType: 'image/png',
        absPath: '/tmp/b.png',
        size: 200
      }
      const previews: Record<string, string> = {
        'att-1': 'data:image/png;base64,AAA',
        'att-2': 'data:image/png;base64,BBB',
        'att-orphan': 'data:image/png;base64,CCC'
      }

      const pruned = pruneOrphanPreviewUrls(previews, { s1: [att1], s2: [att2] })
      expect(pruned).toEqual({
        'att-1': 'data:image/png;base64,AAA',
        'att-2': 'data:image/png;base64,BBB'
      })

      // Idempotent reference preservation when nothing is orphaned
      const untouched = pruneOrphanPreviewUrls(pruned, { s1: [att1], s2: [att2] })
      expect(untouched).toBe(pruned)

      // After send clears s1 attachments, att-1 is reclaimed while s2's att-2 stays intact
      const afterSend = pruneOrphanPreviewUrls(pruned, { s1: [], s2: [att2] })
      expect(afterSend).toEqual({ 'att-2': 'data:image/png;base64,BBB' })
    })
  })

  describe('@file extraction including extensionless files and one-click removal', () => {
    it('extracts extensionless files, dotfiles, and nested paths while ignoring plain user mentions', () => {
      const text =
        '请参考 @Dockerfile, @Makefile、@README.md 和 @README 以及 @.gitignore 与 @src/core/app.ts，顺便提醒 @alice 不要漏掉 @LICENSE!'
      expect(extractReferencedFiles(text)).toEqual([
        'Dockerfile',
        'Makefile',
        'README.md',
        'README',
        '.gitignore',
        'src/core/app.ts',
        'LICENSE'
      ])

      // Clean whitespace-separated input matches all expected extensionless files
      const cleanText =
        '对比 @Dockerfile @Makefile @README @LICENSE @.gitignore @scripts/build 和 @src/index.ts，但忽略 @alice'
      expect(extractReferencedFiles(cleanText)).toEqual([
        'Dockerfile',
        'Makefile',
        'README',
        'LICENSE',
        '.gitignore',
        'scripts/build',
        'src/index.ts'
      ])
    })

    it('removes a referenced @file token cleanly from prompt text', () => {
      const next = removeReferencedFileFromText('请检查 @Dockerfile 和 @src/app.ts 的配置', 'Dockerfile')
      expect(next).toBe('请检查 和 @src/app.ts 的配置')
      expect(extractReferencedFiles(next)).toEqual(['src/app.ts'])
    })
  })

  describe('slash command keyboard navigation skipping disabled items', () => {
    it('skips disabled entries forward and backward and returns -1 when all are disabled', () => {
      const items = [
        { id: 'compact', disabled: true },
        { id: 'switch', disabled: true },
        { id: 'workflow', disabled: false },
        { id: 'auto', disabled: true },
        { id: 'usage', disabled: false }
      ]
      expect(findFirstEnabledIndex(items)).toBe(2)
      expect(findNextEnabledIndex(items, 2, 1)).toBe(4)
      expect(findNextEnabledIndex(items, 4, 1)).toBe(2)
      expect(findNextEnabledIndex(items, 2, -1)).toBe(4)
      expect(findNextEnabledIndex(items, 4, -1)).toBe(2)

      const allDisabled = [{ disabled: true }, { disabled: true }]
      expect(findFirstEnabledIndex(allDisabled)).toBe(-1)
      expect(findNextEnabledIndex(allDisabled, 0, 1)).toBe(-1)
    })
  })

  describe('Single HandoffDrawer & Obsidian visual unification architectural regression', () => {
    const rendererRoot = path.resolve(__dirname, '../src/renderer')
    const chatPaneSrc = fs.readFileSync(path.join(rendererRoot, 'components/ChatPane.tsx'), 'utf8')
    const switchSrc = fs.readFileSync(
      path.join(rendererRoot, 'components/SwitchEngineModal.tsx'),
      'utf8'
    )
    const handoffDrawerSrc = fs.readFileSync(
      path.join(rendererRoot, 'components/HandoffDrawer.tsx'),
      'utf8'
    )
    const composerSrc = readPromptComposerSource()
    const stylesSrc = readRendererStyles()

    it('consolidates HandoffDrawer into a single component mounted in ChatPane', () => {
      expect(handoffDrawerSrc).toContain('export const HandoffDrawer:')
      expect(handoffDrawerSrc).toContain('pushModalEscape')
      expect(handoffDrawerSrc).toContain('pushToast')
      expect(chatPaneSrc).toContain('<HandoffDrawer')
      expect(chatPaneSrc).not.toContain('drawerHandoffHtml')
      expect(chatPaneSrc).not.toContain('wf-drawer-backdrop')
    })

    it('replaces raw Unicode emojis with lucide-react icons in SwitchEngineModal', () => {
      const forbiddenEmojiRe = /[🔒✋⚡📄⚠▶■]/u
      expect(switchSrc).not.toMatch(forbiddenEmojiRe)
      expect(switchSrc).toContain('lucide-react')
      expect(switchSrc).toContain('ModalShell')
      expect(switchSrc).toContain('confirmAction')
      expect(switchSrc).toContain('DEFAULT_SWITCH_CONTINUATION_PROMPT')
      expect(DEFAULT_SWITCH_CONTINUATION_PROMPT.length).toBeGreaterThan(10)
    })

    it('wires PromptComposer busy status strip, aborting state, lightbox ModalShell, and narrow @container(460px) CSS', () => {
      expect(composerSrc).toContain('composer-status-strip')
      expect(composerSrc).toContain('is-aborting')
      expect(composerSrc).toContain('ModalShell')
      expect(composerSrc).toContain('scrollIntoView')
      expect(stylesSrc).toContain('@container (max-width: 460px)')
      expect(stylesSrc).toMatch(
        /@container \(max-width: 460px\)[\s\S]*\.ctx-pop-usage-row\s*\{[\s\S]*flex-wrap:\s*wrap/
      )
    })
  })
})
