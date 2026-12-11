import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readPromptComposerSource } from './helpers/readComponentBundle'

const REPO_ROOT = path.resolve(__dirname, '..')
const COMPOSER_DIR = path.join(REPO_ROOT, 'src/renderer/components/composer')

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8').replace(/\r\n/g, '\n')
}

describe('G3.1 PromptComposer split architecture, contracts, and hook unit tests', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('converges PromptComposer.tsx to <= 1,000 lines and isolates all 6 composer/ sub-modules cleanly', () => {
    const entrySrc = readRepoFile('src/renderer/components/PromptComposer.tsx')
    const lineCount = entrySrc.split('\n').length
    expect(lineCount).toBeLessThanOrEqual(1000)

    expect(entrySrc).toContain('export const PromptComposer')
    expect(entrySrc).toContain('export interface PromptComposerProps')
    expect(entrySrc).toContain('ComposerTokenSpeedSource')
    expect(entrySrc).toContain('RunningSendMode')
    expect(entrySrc).toContain('SlashCommandItem')
    expect(entrySrc).toContain('SessionContextMetrics')
    expect(entrySrc).toContain('ComposerHostContext')

    // Keep IME composition guard on main textarea and Lightbox mounted outside .composer-shell
    expect(entrySrc).toContain('composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229')
    expect(entrySrc).toContain('<ComposerAttachmentLightbox lightbox={lightbox} />')

    const expectedComposerFiles = [
      'ComposerTokenSpeedCap.tsx',
      'ComposerAttachmentBar.tsx',
      'ComposerQueueStashBar.tsx',
      'ComposerToolbar.tsx',
      'useComposerCompletions.ts',
      'useComposerDraft.ts'
    ]
    for (const fileName of expectedComposerFiles) {
      expect(fs.existsSync(path.join(COMPOSER_DIR, fileName)), `${fileName} must exist`).toBe(true)
    }

    const allComposerFiles = [
      path.join(REPO_ROOT, 'src/renderer/components/PromptComposer.tsx'),
      ...expectedComposerFiles.map((f) => path.join(COMPOSER_DIR, f))
    ]
    for (const filePath of allComposerFiles) {
      const content = fs.readFileSync(filePath, 'utf8')
      const rel = path.relative(REPO_ROOT, filePath)
      expect(content, `${rel} must not use dangerouslySetInnerHTML`).not.toContain(
        'dangerouslySetInnerHTML'
      )
      expect(content, `${rel} must not use array index keys`).not.toMatch(/key=\{(?:idx|index|i)\}/)
      expect(content, `${rel} must not call selector-less store hooks`).not.toMatch(
        /\buse(Workspace|Chat|ContextMenu|Workbench|Layout|RemoteHost|Handoff)Store\(\s*\)/
      )
    }

    const bundleSrc = readPromptComposerSource()
    expect(bundleSrc).toContain('pushModalEscape')
    expect(bundleSrc).toContain('atRequestSeqRef')
    expect(bundleSrc).toContain('queueEditComposingRef')
    expect(bundleSrc).toContain('composer-stash-bar')
    expect(bundleSrc).toContain('composer-queue-bar')
    expect(bundleSrc).toContain('composer-pinned-skill-strip')
  })

  it('preserves runtime exports across PromptComposer and all composer/ modules', async () => {
    const entryMod = await vi.importActual<{ PromptComposer: unknown }>(
      '../src/renderer/components/PromptComposer'
    )
    const speedCapMod = await vi.importActual<{
      ComposerTokenSpeedCap: unknown
      ComposerContextCap: unknown
      ComposerContextPopover: unknown
      useComposerContextMetrics: unknown
    }>('../src/renderer/components/composer/ComposerTokenSpeedCap')
    const attachmentMod = await vi.importActual<{
      ComposerAttachmentBar: unknown
      ComposerAttachmentLightbox: unknown
      ComposerQuotesBar: unknown
      useComposerAttachmentLightbox: unknown
    }>('../src/renderer/components/composer/ComposerAttachmentBar')
    const queueStashMod = await vi.importActual<{
      ComposerQueueBar: unknown
      ComposerStashBar: unknown
      ComposerCardStrips: unknown
      ComposerQueueStashBar: { QueueBar: unknown; StashBar: unknown; CardStrips: unknown }
    }>('../src/renderer/components/composer/ComposerQueueStashBar')
    const toolbarMod = await vi.importActual<{
      ComposerToolbar: unknown
      ComposerToolbarPopovers: unknown
      useComposerPopovers: unknown
      renderModeIcon: unknown
    }>('../src/renderer/components/composer/ComposerToolbar')
    const completionsMod = await vi.importActual<{
      buildWorkbenchSlashCommands: unknown
      useComposerCompletions: unknown
    }>('../src/renderer/components/composer/useComposerCompletions')
    const draftMod = await vi.importActual<{
      SEND_KEY_PREF_STORAGE: string
      RUNNING_SEND_MODE_STORAGE: string
      readSendOnEnterPref: unknown
      readRunningSendModePref: unknown
      useComposerDraft: unknown
      useComposerCaretLayoutSync: unknown
    }>('../src/renderer/components/composer/useComposerDraft')

    expect(typeof entryMod.PromptComposer).toBe('function')

    expect(speedCapMod.ComposerTokenSpeedCap).toBeDefined()
    expect(typeof speedCapMod.ComposerContextCap).toBe('function')
    expect(typeof speedCapMod.ComposerContextPopover).toBe('function')
    expect(typeof speedCapMod.useComposerContextMetrics).toBe('function')

    expect(typeof attachmentMod.ComposerAttachmentBar).toBe('function')
    expect(typeof attachmentMod.ComposerAttachmentLightbox).toBe('function')
    expect(typeof attachmentMod.ComposerQuotesBar).toBe('function')
    expect(typeof attachmentMod.useComposerAttachmentLightbox).toBe('function')

    expect(typeof queueStashMod.ComposerQueueBar).toBe('function')
    expect(typeof queueStashMod.ComposerStashBar).toBe('function')
    expect(typeof queueStashMod.ComposerCardStrips).toBe('function')
    expect(queueStashMod.ComposerQueueStashBar.QueueBar).toBe(queueStashMod.ComposerQueueBar)
    expect(queueStashMod.ComposerQueueStashBar.StashBar).toBe(queueStashMod.ComposerStashBar)

    expect(typeof toolbarMod.ComposerToolbar).toBe('function')
    expect(typeof toolbarMod.ComposerToolbarPopovers).toBe('function')
    expect(typeof toolbarMod.useComposerPopovers).toBe('function')
    expect(typeof toolbarMod.renderModeIcon).toBe('function')

    expect(typeof completionsMod.buildWorkbenchSlashCommands).toBe('function')
    expect(typeof completionsMod.useComposerCompletions).toBe('function')

    expect(draftMod.SEND_KEY_PREF_STORAGE).toBe('patchbay.composer.sendOnEnter')
    expect(draftMod.RUNNING_SEND_MODE_STORAGE).toBe('patchbay.composer.runningSendMode')
    expect(typeof draftMod.readSendOnEnterPref).toBe('function')
    expect(typeof draftMod.readRunningSendModePref).toBe('function')
    expect(typeof draftMod.useComposerDraft).toBe('function')
    expect(typeof draftMod.useComposerCaretLayoutSync).toBe('function')
  })

  it('useComposerCompletions: buildWorkbenchSlashCommands enforces busy, permission, project, and engine semantics', async () => {
    interface SlashCmdItem {
      id: string
      command: string
      label: string
      description: string
      keywords: string[]
      disabled?: boolean
      action?: 'execute' | 'insert'
      insertText?: string
    }
    const { buildWorkbenchSlashCommands } = await vi.importActual<{
      buildWorkbenchSlashCommands: (params: {
        engine: 'agy' | 'codex'
        projectId: string | null
        hasOpenVcsPanel: boolean
        isSending: boolean
        isCompacting: boolean
        canExport: boolean
        canUseAutoMode: boolean
        autoModeReason: string | null
        canUseTurboMode: boolean
        turboModeReason: string | null
      }) => SlashCmdItem[]
    }>('../src/renderer/components/composer/useComposerCompletions')

    const idleAgy = buildWorkbenchSlashCommands({
      engine: 'agy',
      projectId: 'proj-1',
      hasOpenVcsPanel: true,
      isSending: false,
      isCompacting: false,
      canExport: true,
      canUseAutoMode: true,
      autoModeReason: null,
      canUseTurboMode: true,
      turboModeReason: null
    })

    const byId = (list: typeof idleAgy, id: string) => list.find((item) => item.id === id)

    expect(idleAgy.map((item) => item.id)).toEqual([
      'btw',
      'compact',
      'switch',
      'export',
      'readonly',
      'approve',
      'auto',
      'turbo',
      'usage',
      'new',
      'diff',
      'model',
      'clear',
      'settings'
    ])
    expect(byId(idleAgy, 'btw')?.action).toBe('insert')
    expect(byId(idleAgy, 'btw')?.insertText).toBe('/btw ')
    expect(byId(idleAgy, 'compact')?.disabled).toBe(false)
    expect(byId(idleAgy, 'switch')?.disabled).toBe(false)
    expect(byId(idleAgy, 'switch')?.description).toContain('AGY')
    expect(byId(idleAgy, 'diff')?.disabled).toBe(false)
    expect(byId(idleAgy, 'export')?.disabled).toBe(false)
    expect(byId(idleAgy, 'auto')?.disabled).toBe(false)
    expect(byId(idleAgy, 'turbo')?.disabled).toBe(false)

    const restrictedBusyCodex = buildWorkbenchSlashCommands({
      engine: 'codex',
      projectId: null,
      hasOpenVcsPanel: false,
      isSending: true,
      isCompacting: true,
      canExport: false,
      canUseAutoMode: false,
      autoModeReason: '远端受限：禁止自动模式',
      canUseTurboMode: false,
      turboModeReason: '远端受限：禁止完全权限'
    })

    expect(byId(restrictedBusyCodex, 'compact')?.disabled).toBe(true)
    expect(byId(restrictedBusyCodex, 'compact')?.label).toContain('正在压缩')
    expect(byId(restrictedBusyCodex, 'switch')?.disabled).toBe(true)
    expect(byId(restrictedBusyCodex, 'switch')?.description).toContain('CODEX')
    expect(byId(restrictedBusyCodex, 'export')?.disabled).toBe(true)
    expect(byId(restrictedBusyCodex, 'diff')?.disabled).toBe(true)
    expect(byId(restrictedBusyCodex, 'auto')?.disabled).toBe(true)
    expect(byId(restrictedBusyCodex, 'auto')?.description).toBe('远端受限：禁止自动模式')
    expect(byId(restrictedBusyCodex, 'turbo')?.disabled).toBe(true)
    expect(byId(restrictedBusyCodex, 'turbo')?.description).toBe('远端受限：禁止完全权限')
  })

  it('useComposerDraft: preference readers handle defaults, stored values, invalid inputs, and storage errors safely', async () => {
    const {
      SEND_KEY_PREF_STORAGE,
      RUNNING_SEND_MODE_STORAGE,
      readSendOnEnterPref,
      readRunningSendModePref
    } = await vi.importActual<{
      SEND_KEY_PREF_STORAGE: string
      RUNNING_SEND_MODE_STORAGE: string
      readSendOnEnterPref: () => boolean
      readRunningSendModePref: () => 'steer' | 'enqueue'
    }>('../src/renderer/components/composer/useComposerDraft')

    // Without window (Node test env): safe defaults
    vi.stubGlobal('window', undefined)
    expect(readSendOnEnterPref()).toBe(true)
    expect(readRunningSendModePref()).toBe('steer')

    // With working localStorage
    const store = new Map<string, string>()
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
        setItem: (key: string, val: string) => store.set(key, val)
      }
    })

    expect(readSendOnEnterPref()).toBe(true)
    expect(readRunningSendModePref()).toBe('steer')

    store.set(SEND_KEY_PREF_STORAGE, '0')
    store.set(RUNNING_SEND_MODE_STORAGE, 'enqueue')
    expect(readSendOnEnterPref()).toBe(false)
    expect(readRunningSendModePref()).toBe('enqueue')

    store.set(SEND_KEY_PREF_STORAGE, '1')
    store.set(RUNNING_SEND_MODE_STORAGE, 'unknown-mode')
    expect(readSendOnEnterPref()).toBe(true)
    expect(readRunningSendModePref()).toBe('steer')

    // With throwing localStorage (private mode / quota blocked)
    vi.stubGlobal('window', {
      localStorage: {
        getItem: () => {
          throw new Error('storage denied')
        }
      }
    })
    expect(readSendOnEnterPref()).toBe(true)
    expect(readRunningSendModePref()).toBe('steer')
  })
})
