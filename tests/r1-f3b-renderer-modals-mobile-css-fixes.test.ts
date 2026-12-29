import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PatchbayCore } from '../src/core/services/PatchbayCore'
import { validatePluginEntryInput } from '../src/renderer/utils/pluginDockHelpers'
import { exchangePairingCode, PAIR_EXCHANGE_TIMEOUT_MS } from '../src/renderer/utils/remoteHostHelpers'
import {
  clearPersistedDrafts,
  DRAFT_STORAGE_KEY,
  PERSISTED_BUSINESS_STORAGE_KEYS,
  setActiveHostStorageNamespace,
  writePersistedDrafts
} from '../src/renderer/utils/composerHelpers'
import {
  createFollowUpQueueStore,
  FOLLOW_UP_QUEUE_STORAGE_KEY
} from '../src/renderer/utils/followUpQueueStore'
import {
  createPromptStashStore,
  PROMPT_STASH_STORAGE_KEY
} from '../src/renderer/utils/promptStashStore'
import {
  createSideChatStore,
  SIDE_CHAT_THREADS_STORAGE_KEY
} from '../src/renderer/utils/sideChatStore'
import {
  createDiffReviewCommentsStore,
  DIFF_REVIEW_COMMENTS_STORAGE_KEY
} from '../src/renderer/utils/diffReviewCommentsStore'
import { listRendererStyleModules, readRendererStyles } from './helpers/readRendererStyles'

const mobileViewport = await vi.importActual<{
  bindMobileVisualViewportHeight(
    win?: { visualViewport?: { height: number; addEventListener(type: 'resize' | 'scroll', fn: () => void): void; removeEventListener(type: 'resize' | 'scroll', fn: () => void): void } | null } | null,
    root?: { style: { setProperty(name: string, val: string): void; removeProperty(name: string): void } } | null
  ): () => void
}>('@renderer/mobile/mobileViewport')

const repoRoot = path.resolve(__dirname, '..')
const readFile = (rel: string) => fs.readFileSync(path.join(repoRoot, rel), 'utf8')

describe('R1.F3b Renderer Modals / Plugin / Remote / Mobile / CSS Regression Fixes', () => {
  const tempRoots: string[] = []
  const cores: PatchbayCore[] = []

  afterEach(async () => {
    setActiveHostStorageNamespace('')
    for (const core of cores.splice(0)) {
      await core.dispose()
    }
    for (const dir of tempRoots.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  describe('RV-085 (P0): pluginDockHelpers URIError / file://// UNC & GlobalPluginDock locks', () => {
    it('never throws URIError on malformed percent encodings in file:// URLs and rejects UNC file://// variants', () => {
      for (const badPercent of [
        'file:///C:/100%.html',
        'file:///C:/plugins/%E0%A4%A/panel.html',
        'file:///tmp/bad%2.htm'
      ]) {
        const res = validatePluginEntryInput(badPercent)
        expect(res.valid, badPercent).toBe(false)
        expect(res.error).toContain('百分号')
      }

      for (const uncVariant of [
        'file:////192.168.1.10/share/panel.html',
        'file://///fileserver/public/index.html',
        'file:///\\\\192.168.1.10\\share\\panel.html',
        'file:///%5C%5Cserver%5Cshare%5Cpanel.html'
      ]) {
        const res = validatePluginEntryInput(uncVariant)
        expect(res.valid, uncVariant).toBe(false)
        expect(res.error).toMatch(/UNC|远程/)
      }

      expect(validatePluginEntryInput('file:///C:/Users/demo/panel.html')).toMatchObject({
        valid: true,
        kind: 'local-html'
      })
      expect(validatePluginEntryInput('file:///C:/Users/demo/my%20panel.html')).toMatchObject({
        valid: true,
        kind: 'local-html'
      })
    })

    it('guards GlobalPluginDock manage modal actions with sync lock, error handling, and dirty check on wake', () => {
      const manageModalSrc = readFile('src/renderer/components/plugins/PluginManageModal.tsx')
      expect(manageModalSrc).toContain('actionInFlightRef')
      expect(manageModalSrc).toContain('handleWakePlugin')
      expect(manageModalSrc).toContain('handleRowAction')
      expect(manageModalSrc).toContain('setIdleSaving')
      // Wake button must go through handleWakePlugin (which checks isFormDirty) instead of raw onClose()
      expect(manageModalSrc).toContain('onClick={() => void handleWakePlugin(plugin.id)}')
    })
  })

  describe('RV-084: SettingsModal Doctor loop, read-only SVN quick-verify & dirty/IME/seq guards', () => {
    it('supports read-only svnPathOverride in PatchbayCore.probeEnvironment without mutating persisted settings', async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-r1f3b-svn-'))
      tempRoots.push(root)
      const core = new PatchbayCore({ dataRoot: root })
      cores.push(core)

      core.updateSettings({ svnPath: 'C:\\persisted\\svn.exe' })
      const probeSpy = vi.spyOn(core.probe, 'probeAll').mockResolvedValue({
        agy: { name: 'agy', available: false, version: null, executablePath: null, message: 'n/a' },
        codex: { name: 'codex', available: false, version: null, executablePath: null, message: 'n/a' },
        git: { name: 'git', available: true, version: '2.45', executablePath: 'git', message: 'ok' },
        svn: {
          name: 'svn',
          available: true,
          version: '1.14.3',
          executablePath: 'D:\\candidate\\svn.exe',
          message: 'ok'
        },
        checkedAt: Date.now()
      })

      const res = await core.probeEnvironment({ svnPathOverride: 'D:\\candidate\\svn.exe' })
      expect(probeSpy).toHaveBeenCalledWith({ svnPath: 'D:\\candidate\\svn.exe' })
      expect(res.svn.executablePath).toBe('D:\\candidate\\svn.exe')
      // Persisted settings.json MUST NOT have been mutated!
      expect(core.getSettings().svnPath).toBe('C:\\persisted\\svn.exe')

      // Gateway strips remote args on probeEnvironment and redacts local paths before returning
      const gatewaySrc = readFile('src/core/gateway/LocalGatewayServer.ts')
      expect(gatewaySrc).toMatch(
        /else if \(method === 'probeEnvironment'\)\s*\{\s*data = policyGuard\.redactProbeResult\(await core\.probeEnvironment\(\),\s*core\.getSettings\(\)\)/
      )
    })

    it('breaks Doctor auto-retry loop, removes settings write in handleQuickVerifySvn, and guards dirty/IME/locks', () => {
      const settingsDraftSrc = readFile('src/renderer/components/settings/SettingsDraftContext.tsx')
      const agentTabSrc = readFile('src/renderer/components/settings/AgentSettingsTab.tsx')
      const workbenchTabSrc = readFile('src/renderer/components/settings/WorkbenchSettingsTab.tsx')
      const cacheBackupTabSrc = readFile('src/renderer/components/settings/CacheBackupSettingsTab.tsx')
      expect(workbenchTabSrc).toContain('doctorAttemptedRef')
      expect(workbenchTabSrc).toContain('!doctorReport && !doctorLoading && !doctorError && !doctorAttemptedRef.current')
      expect(workbenchTabSrc).toContain('transport.probeEnvironment({ svnPathOverride: candidateSvnPath })')
      expect(workbenchTabSrc).not.toContain('transport.updateSettings({ svnPath: candidateSvnPath })')
      expect(settingsDraftSrc).toContain('remoteGatewayDirty || isProjectDefaultsDirty')
      expect(settingsDraftSrc).toContain('handleOpenOnboardingWizard')
      expect(settingsDraftSrc).toContain('handleOpenCliHistoryImport')
      expect(agentTabSrc).toContain('ruleComposingRef')
      expect(cacheBackupTabSrc).toContain('cacheStatsSeqRef')
      expect(cacheBackupTabSrc).toContain('backupSeqRef')
      expect(workbenchTabSrc).toContain('ideSeqRef')
      expect(workbenchTabSrc).toContain('doctorSeqRef')
      expect(settingsDraftSrc).toContain('saveInFlightRef')
      expect(cacheBackupTabSrc).toContain('cleanupInFlightRef')
    })
  })

  describe('RV-086 & RV-087: RemoteGatewaySettings & RemoteHostConnectView concurrency, timeout & IME guards', () => {
    it('aborts and rejects exchangePairingCode on timeout for both fetch and desktopPair paths', async () => {
      expect(PAIR_EXCHANGE_TIMEOUT_MS).toBe(12_000)

      let aborted = false
      const hangingFetch = ((_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true
            reject(new Error('Aborted'))
          })
        })) as unknown as typeof fetch

      await expect(
        exchangePairingCode({
          baseUrl: 'https://host.tailnet.ts.net',
          code: 'ABCD2345',
          deviceName: 'Test Laptop',
          fetchImpl: hangingFetch,
          timeoutMs: 25
        })
      ).rejects.toThrow(/超时/)
      expect(aborted).toBe(true)

      const hangingDesktopPair = () => new Promise<Response>(() => {})
      await expect(
        exchangePairingCode(
          {
            baseUrl: 'https://host.tailnet.ts.net',
            code: 'ABCD2345',
            deviceName: 'Test Laptop',
            timeoutMs: 25
          },
          hangingDesktopPair
        )
      ).rejects.toThrow(/超时/)
    })

    it('wires reactive remote mode, field-level sync, stop-before-persist, and sync locks in RemoteGatewaySettings & RemoteHostConnectView', () => {
      const gwSrc = readFile('src/renderer/components/RemoteGatewaySettings.tsx')
      expect(gwSrc).toContain('useRemoteCapabilities().isRemote')
      expect(gwSrc).not.toContain('getTransportMode()')
      expect(gwSrc).toContain('prevCfgRef')
      expect(gwSrc).toContain('refreshSeqRef')
      expect(gwSrc).toContain('tunnelSeqRef')
      expect(gwSrc).toContain('auditSeqRef')
      expect(gwSrc).toContain('actionInFlightRef')
      // Stopping gateway must call stopGateway() BEFORE writing enabled: false
      const stopIdx = gwSrc.indexOf('const stopped = await transport.stopGateway()')
      const disableIdx = gwSrc.indexOf('enabled: false', stopIdx)
      expect(stopIdx).toBeGreaterThan(-1)
      expect(disableIdx).toBeGreaterThan(stopIdx)
      expect(gwSrc).not.toContain('--tone-warning-')

      const connectSrc = readFile('src/renderer/components/RemoteHostConnectView.tsx')
      expect(connectSrc).toContain('submitInFlightRef')
      expect(connectSrc).toContain('removeInFlightRef')
      expect(connectSrc).toContain('switchInFlightRef')
      expect(connectSrc).toContain('renameComposingRef')
      expect(connectSrc).toContain('pushModalEscape')
      expect(connectSrc).toContain('e.keyCode === 229')
    })
  })

  describe('RV-088: MobileChatTab pure-image send / waiting-approval Force Stop, MobileChangesTab diffLoading & zero-residue sign-out', () => {
    it('matches all 5 canonical store storage keys 1:1 without drift (RV-088 R2)', () => {
      const storeExportedKeys = [
        DRAFT_STORAGE_KEY,
        FOLLOW_UP_QUEUE_STORAGE_KEY,
        PROMPT_STASH_STORAGE_KEY,
        SIDE_CHAT_THREADS_STORAGE_KEY,
        DIFF_REVIEW_COMMENTS_STORAGE_KEY
      ]
      expect([...PERSISTED_BUSINESS_STORAGE_KEYS]).toEqual(storeExportedKeys)
      expect(storeExportedKeys).toEqual([
        'patchbay.composer.drafts.v1',
        'patchbay.composer.followupQueue.v1',
        'patchbay.composer.promptStash.v1',
        'patchbay.sideChat.threads.v1',
        'patchbay.diffReviewComments.v1'
      ])
    })

    it('clears all 5 real store-written business keys across local and multi-host namespaces on clearPersistedDrafts() (RV-088 R2)', () => {
      const store = new Map<string, string>()
      const mockStorage = {
        get length() {
          return store.size
        },
        key(index: number) {
          return [...store.keys()][index] ?? null
        },
        getItem(key: string) {
          return store.get(key) ?? null
        },
        setItem(key: string, value: string) {
          store.set(key, value)
        },
        removeItem(key: string) {
          store.delete(key)
        }
      }

      const namespaces = ['', 'https://host-a.example', 'https://host-b.example'] as const
      for (const ns of namespaces) {
        setActiveHostStorageNamespace(ns)
        writePersistedDrafts({ [`s-${ns || 'local'}`]: { text: 'draft body', updatedAt: 100 } }, mockStorage)
        const queueStore = createFollowUpQueueStore({ storage: mockStorage })
        queueStore.getState().enqueue(`s-${ns || 'local'}`, { text: 'queued follow-up' })
        const stashStore = createPromptStashStore({ storage: mockStorage })
        stashStore.getState().stash(`s-${ns || 'local'}`, { text: 'stashed prompt' })
        const sideStore = createSideChatStore({ storage: mockStorage, persist: true })
        sideStore.getState().bindSideSession(`main-${ns || 'local'}`, `side-${ns || 'local'}`, 2, 'read-only')
        const commentsStore = createDiffReviewCommentsStore(mockStorage)
        commentsStore.getState().addComment({
          projectId: `proj-${ns || 'local'}`,
          filePath: 'src/app.ts',
          startLine: 1,
          endLine: 2,
          lineSnippet: 'const a = 1',
          comment: 'review note'
        })
      }
      store.set('unrelated.preference', 'keep-me')

      const realKeys = [
        DRAFT_STORAGE_KEY,
        FOLLOW_UP_QUEUE_STORAGE_KEY,
        PROMPT_STASH_STORAGE_KEY,
        SIDE_CHAT_THREADS_STORAGE_KEY,
        DIFF_REVIEW_COMMENTS_STORAGE_KEY
      ]
      for (const baseKey of realKeys) {
        expect(store.has(baseKey), `seeded local ${baseKey}`).toBe(true)
        expect(store.has(`${baseKey}::https://host-a.example`), `seeded hostA ${baseKey}`).toBe(true)
        expect(store.has(`${baseKey}::https://host-b.example`), `seeded hostB ${baseKey}`).toBe(true)
      }

      // Sign out while scoped to host-a: must wipe base, active host-a, AND historical host-b keys
      setActiveHostStorageNamespace('https://host-a.example')
      clearPersistedDrafts(mockStorage)

      for (const baseKey of realKeys) {
        expect(store.has(baseKey), `cleared local ${baseKey}`).toBe(false)
        expect(store.has(`${baseKey}::https://host-a.example`), `cleared hostA ${baseKey}`).toBe(false)
        expect(store.has(`${baseKey}::https://host-b.example`), `cleared hostB ${baseKey}`).toBe(false)
      }
      expect(store.get('unrelated.preference')).toBe('keep-me')
    })

    it('clears all 5 real base and active host-scoped keys even on non-enumerable StorageLike (RV-088 R2)', () => {
      const store = new Map<string, string>()
      const minimalStorage = {
        getItem(key: string) {
          return store.get(key) ?? null
        },
        setItem(key: string, value: string) {
          store.set(key, value)
        },
        removeItem(key: string) {
          store.delete(key)
        }
      }
      const realKeys = [
        DRAFT_STORAGE_KEY,
        FOLLOW_UP_QUEUE_STORAGE_KEY,
        PROMPT_STASH_STORAGE_KEY,
        SIDE_CHAT_THREADS_STORAGE_KEY,
        DIFF_REVIEW_COMMENTS_STORAGE_KEY
      ]
      for (const baseKey of realKeys) {
        store.set(baseKey, '{"local":true}')
        store.set(`${baseKey}::https://host-active.example`, '{"remote":true}')
      }
      store.set('unrelated.preference', 'keep-me')

      setActiveHostStorageNamespace('https://host-active.example')
      clearPersistedDrafts(minimalStorage)

      for (const baseKey of realKeys) {
        expect(store.has(baseKey), `minimal cleared local ${baseKey}`).toBe(false)
        expect(store.has(`${baseKey}::https://host-active.example`), `minimal cleared active ${baseKey}`).toBe(false)
      }
      expect(store.get('unrelated.preference')).toBe('keep-me')
    })

    it('wires pure-image send, waiting-approval Force Stop, sync locks, diffLoading reset, and pairing submit lock', () => {
      const chatSrc = readFile('src/renderer/mobile/MobileChatTab.tsx')
      expect(chatSrc).toContain('disabled={(!draft.trim() && attachments.length === 0) || readOnlyDegraded}')
      expect(chatSrc).toContain("activeSession?.status === 'waiting-approval'")
      expect(chatSrc).toContain('canStopTurn')
      expect(chatSrc).toContain('sendInFlightRef')
      expect(chatSrc).toContain('approvalInFlightRef')
      expect(chatSrc).toContain('abortInFlightRef')
      expect(chatSrc).toContain('forceStopInFlightRef')
      expect(chatSrc).toContain('forkInFlightRef')
      expect(chatSrc).toContain('e.keyCode === 229')

      const changesSrc = readFile('src/renderer/mobile/MobileChangesTab.tsx')
      // Both scope-switch reset effect and collapse branch must reset diffLoading(false)
      const resetMatches = changesSrc.match(/diffReqCounter\.current\+\+[\s\S]{0,120}setDiffLoading\(false\)/g) ?? []
      expect(resetMatches.length).toBeGreaterThanOrEqual(2)

      const shellSrc = readFile('src/renderer/mobile/MobilePwaShell.tsx')
      expect(shellSrc).toContain('selectSession(sessionId).catch(')
      expect(shellSrc).toContain('bindMobileVisualViewportHeight()')

      const gateSrc = readFile('src/renderer/mobile/RemotePairingGate.tsx')
      expect(gateSrc).toContain('submittingRef')
      expect(gateSrc).toContain('clearPersistedDrafts()')
    })
  })

  describe('RV-089 & RV-093: CSS variable completeness, z-index/specificity guards, visualViewport & PWA manifest', () => {
    it('has zero undefined CSS custom properties (without fallback) across styles.css and mobile.css', () => {
      const stylesCss = readRendererStyles()
      const mobileCss = readFile('src/renderer/mobile/mobile.css')
      const combined = `${stylesCss}\n${mobileCss}`
      const defined = new Set([...combined.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]))
      const undefinedVars = new Set<string>()
      for (const match of combined.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)\s*(,|\))/g)) {
        const name = match[1]
        const hasFallback = match[2] === ','
        if (!defined.has(name) && !hasFallback) {
          undefinedVars.add(name)
        }
      }
      expect([...undefinedVars]).toEqual([])
    })

    it('keeps modular styles manifest ordered, orphan-free, and free of hardcoded dark-only surfaces/text', () => {
      const modules = listRendererStyleModules()
      expect(modules.length).toBeGreaterThanOrEqual(10)
      expect(modules[0]?.file).toBe('00-tokens.css')
      expect(modules[modules.length - 1]?.file).toBe('99-theme-light-and-overrides.css')

      const diskFiles = fs
        .readdirSync(path.resolve(__dirname, '../src/renderer/styles'))
        .filter((f) => f.endsWith('.css'))
        .sort()
      const importedFiles = modules.map((m) => m.file).sort()
      expect(importedFiles).toEqual(diskFiles)

      const forbiddenDarkBgRe =
        /(?:^|\s)(?:background(?:-color)?|--sidebar-row-bg|--wb-row-bg)\s*:\s*(?:#(?:0[0-9a-f]{5}|1[0-9a-f]{5}|2[0-4][0-9a-f]{4})\b|rgba\(\s*(?:[01]?\d|2[0-4])\s*,\s*(?:[01]?\d|2[0-9])\s*,\s*(?:[012]?\d|3[0-9])\s*,\s*0?\.[4-9])/i
      const forbiddenLightTextRe =
        /(?:^|\s)color\s*:\s*#(?:d1d5dc|ebedf2|c5cbd6|f4f6f9|f2f4f8|e4e7ee|d5dce8|eaedf2|cdd2dc|b7c0ce|e2e7f0|93c5fd|6ee7b7|fcd34d|fde68a|fca5a5|fecaca|c4b5fd|ddd6fe|fdba74)\b/i

      const violations: string[] = []
      for (const mod of modules) {
        if (mod.file === '00-tokens.css' || mod.file === '99-theme-light-and-overrides.css') continue
        const lines = mod.content.split(/\r?\n/)
        lines.forEach((line, idx) => {
          if (forbiddenDarkBgRe.test(line)) {
            violations.push(`${mod.file}:${idx + 1} hardcoded dark background -> ${line.trim()}`)
          }
          if (forbiddenLightTextRe.test(line)) {
            violations.push(`${mod.file}:${idx + 1} hardcoded light-only text -> ${line.trim()}`)
          }
        })
      }
      expect(violations).toEqual([])
    })

    it('enforces cross-module cascade order and light-mode token/override integrity', () => {
      const stylesCss = readRendererStyles()
      const modules = listRendererStyleModules()
      const tokensCss = modules.find((m) => m.file === '00-tokens.css')?.content ?? ''
      const tailCss = modules.find((m) => m.file === '99-theme-light-and-overrides.css')?.content ?? ''

      // 1. Critical cross-module cascade invariants (base before modifier/variant)
      const railHiddenIdx = stylesCss.indexOf('.plugin-dock.is-rail-hidden')
      const embeddedDockIdx = stylesCss.indexOf('.plugin-dock.is-embedded {')
      expect(railHiddenIdx).toBeGreaterThan(-1)
      expect(embeddedDockIdx).toBeGreaterThan(railHiddenIdx)
      expect(stylesCss).toContain('.plugin-dock.is-rail-hidden:not(.is-embedded)')

      const modalCardIdx = stylesCss.indexOf('.modal-card {')
      const confirmCardIdx = stylesCss.indexOf('.confirm-dialog-card {')
      const settingsModalCardIdx = stylesCss.indexOf('.settings-modal-card {')
      expect(modalCardIdx).toBeGreaterThan(-1)
      expect(confirmCardIdx).toBeGreaterThan(modalCardIdx)
      expect(settingsModalCardIdx).toBeGreaterThan(modalCardIdx)

      const sendBtnIdx = stylesCss.indexOf('.composer-send-btn {')
      const splitMainIdx = stylesCss.indexOf('.composer-send-btn.is-split-main {')
      expect(sendBtnIdx).toBeGreaterThan(-1)
      expect(splitMainIdx).toBeGreaterThan(sendBtnIdx)

      // 2. Inverted send button & CodeMirror diff colors must use dual-theme tokens (no black-on-black or !important shadowing)
      for (const token of [
        '--send-btn-bg:',
        '--send-btn-fg:',
        '--send-btn-hover-bg:',
        '--send-btn-divider:',
        '--cm-active-line:',
        '--cm-changed-line:',
        '--cm-changed-text:',
        '--cm-deleted-chunk:',
        '--cm-deleted-del:'
      ]) {
        const occurrences = tokensCss.split(token).length - 1
        expect(occurrences, `expected ${token} in both :root and :root[data-theme='light']`).toBeGreaterThanOrEqual(2)
      }
      expect(stylesCss).toMatch(/\.composer-send-btn\s*\{[\s\S]*background:\s*var\(--send-btn-bg\);[\s\S]*color:\s*var\(--send-btn-fg\);/)
      expect(stylesCss).toMatch(/\.composer-send-split-caret\s*\{[\s\S]*background:\s*var\(--send-btn-bg\);[\s\S]*color:\s*var\(--send-btn-fg\);/)

      // 3. Light-mode tail overrides must not be silently shadowed by earlier !important rules on the same selector/property
      const baseWithoutTail = modules
        .filter((m) => m.file !== '99-theme-light-and-overrides.css')
        .map((m) => m.content)
        .join('\n')
      const importantBgSelectors = new Set<string>()
      for (const m of baseWithoutTail.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
        const body = m[2]
        if (/background(?:-color)?\s*:[^;]*!important/i.test(body)) {
          for (const sel of m[1].split(',')) {
            importantBgSelectors.add(sel.replace(/\s+/g, ' ').trim())
          }
        }
      }
      const shadowedOverrides: string[] = []
      for (const m of tailCss.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
        const body = m[2]
        if (!/background(?:-color)?\s*:/i.test(body) || /background(?:-color)?\s*:[^;]*!important/i.test(body)) {
          continue
        }
        for (const rawSel of m[1].split(',')) {
          const normalized = rawSel.replace(/\s+/g, ' ').trim()
          const stripped = normalized.replace(/^:root\[data-theme=['"]light['"]\]\s+/, '')
          if (importantBgSelectors.has(stripped)) {
            shadowedOverrides.push(normalized)
          }
        }
      }
      expect(shadowedOverrides).toEqual([])

      // 4. Light-mode file-kind overrides target class names shared by markdown links & session-changes-strip
      expect(tailCss).toContain(":root[data-theme='light'] .md-file-kind-js")
      expect(tailCss).toContain(":root[data-theme='light'] .md-file-kind-json")
      expect(tailCss).toContain(":root[data-theme='light'] .md-file-kind-shell")
      expect(tailCss).not.toContain(".session-changes-file-icon[data-file-kind=")
      expect(tailCss).toContain(":root[data-theme='light'] .composer-frame.has-queue .composer-card:focus-within")
    })

    it('fixes composer stacking context, model-picker-submenu z-index, force-stop armed specificity, and mobile PWA styles', () => {
      const stylesCss = readRendererStyles()
      const mobileCss = readFile('src/renderer/mobile/mobile.css')

      expect(stylesCss).toMatch(/\.composer-dock\s*\{[\s\S]*z-index:\s*calc\(var\(--z-popover\)\s*\+\s*2\);/)
      expect(stylesCss).toMatch(/\.model-picker-submenu\s*\{[\s\S]*z-index:\s*calc\(var\(--z-popover\)\s*\+\s*15\);/)
      expect(stylesCss).not.toMatch(/\.model-picker-submenu\s*\{[\s\S]*z-index:\s*9999;/)
      expect(stylesCss).toContain('button.mobile-force-stop-btn.is-armed,')
      expect(stylesCss).toContain('button.mobile-force-stop-btn.is-armed:hover:not(:disabled)')
      expect(stylesCss).toMatch(/\.modal-backdrop\s*\{[\s\S]*env\(safe-area-inset-top\)/)

      expect(mobileCss).toContain('height: var(--mobile-vvh, 100dvh);')
      expect(mobileCss).toMatch(/\.mobile-chat-header-sub\s*\{[\s\S]*flex-wrap:\s*wrap;/)
      expect(mobileCss).toContain('.mobile-shell.is-tabbar-hidden .mobile-composer')
      expect(mobileCss).toContain('button.mobile-net-retry-btn:hover:not(:disabled)')
      expect(mobileCss).toContain('button.mobile-scroll-bottom-btn:hover:not(:disabled)')

      const manifest = JSON.parse(readFile('src/renderer/public/manifest.webmanifest'))
      expect(manifest.orientation).toBe('any')
      expect(manifest.icons.some((i: { purpose?: string }) => String(i.purpose).includes('maskable'))).toBe(true)
    })

    it('binds visualViewport height into --mobile-vvh and cleans up on unmount', () => {
      const listeners: Record<string, Array<() => void>> = { resize: [], scroll: [] }
      let height = 740
      const fakeVv = {
        get height() {
          return height
        },
        addEventListener(type: 'resize' | 'scroll', fn: () => void) {
          listeners[type].push(fn)
        },
        removeEventListener(type: 'resize' | 'scroll', fn: () => void) {
          listeners[type] = listeners[type].filter((f) => f !== fn)
        }
      }
      const props = new Map<string, string>()
      const fakeRoot = {
        style: {
          setProperty(name: string, val: string) {
            props.set(name, val)
          },
          removeProperty(name: string) {
            props.delete(name)
          }
        }
      }

      const cleanup = mobileViewport.bindMobileVisualViewportHeight({ visualViewport: fakeVv }, fakeRoot)
      expect(props.get('--mobile-vvh')).toBe('740px')
      height = 420
      listeners.resize.forEach((fn) => fn())
      expect(props.get('--mobile-vvh')).toBe('420px')
      cleanup()
      expect(props.has('--mobile-vvh')).toBe(false)
      expect(listeners.resize).toHaveLength(0)
      expect(listeners.scroll).toHaveLength(0)
    })
  })

  describe('RV-091 & RV-092: UsageReportModal, CliHistoryImportModal & OnboardingWizardModal hardening', () => {
    it('decouples UsageReportModal quotas from ledger via Promise.allSettled, resets on host switch, and locks export', () => {
      const usageSrc = readFile('src/renderer/components/UsageReportModal.tsx')
      expect(usageSrc).toContain('Promise.allSettled([')
      expect(usageSrc).toContain('quotasLoadedRef')
      expect(usageSrc).toContain('hostSessionKey')
      expect(usageSrc).toContain('exportInFlightRef')
      expect(usageSrc).toMatch(/if \(dateRangeError\)\s*\{\s*requestSeqRef\.current \+= 1/)
    })

    it('aligns CliHistoryImportModal visible submission scope and hardens OnboardingWizardModal IDE race & skip flow', () => {
      const importSrc = readFile('src/renderer/components/CliHistoryImportModal.tsx')
      expect(importSrc).toContain('visibleImportable.filter((c) => selectedHashes.has(c.importSourceHash))')
      expect(importSrc).toContain('pickInFlightRef')
      expect(importSrc).toContain('importInFlightRef')
      expect(importSrc).toContain('const refreshSeq = ++scanSeqRef.current')

      const onboardingSrc = readFile('src/renderer/components/OnboardingWizardModal.tsx')
      expect(onboardingSrc).toContain('ideSeqRef')
      expect(onboardingSrc).toContain('ideTouchedRef')
      expect(onboardingSrc).toContain("id: 'cursor'")
      expect(onboardingSrc).toContain('busy={saving || probing}')
      expect(onboardingSrc).toContain('const skipped = await handleSkip()')
      expect(onboardingSrc).toContain('设置 → 审阅与终端')
    })
  })
})
