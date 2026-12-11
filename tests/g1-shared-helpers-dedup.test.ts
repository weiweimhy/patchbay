import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  completeGatewayBaseUrl,
  formatPairingCodeDisplay,
  formatPairingCodeInput,
  isValidPairingCode,
  normalizePairingCode,
  parsePairingQrPayload
} from '@shared/pairing'
import {
  asRecord,
  asRecordOrNull,
  formatBytes,
  inferImageMimeType,
  mapUsageRecord,
  pad2,
  sortKeysDeep,
  splitRelPath,
  toNonEmptyString,
  toNum,
  toPositiveInt
} from '@shared/runtimeGuards'
import {
  getBrowserStorage,
  resolveBrowserStorage,
  type BrowserStorageLike
} from '../src/renderer/utils/browserStorage'
import { clearModalEscapeStack, pushModalEscape } from '../src/renderer/utils/modalEscapeStack'
import {
  BLOCKING_MODAL_SELECTOR,
  hasBlockingModalOpen
} from '../src/renderer/utils/modalOverlay'
import {
  exchangePairingCode as exchangePairingClient,
  PAIRING_EXCHANGE_TIMEOUT_MS
} from '../src/renderer/utils/pairingClient'
import * as remoteHostHelpers from '../src/renderer/utils/remoteHostHelpers'

const SAMPLE_PAIR_RESPONSE = {
  deviceId: 'dev_1',
  deviceName: 'My Device',
  token: 'pb_dev_secret_token_123456',
  hostEpochId: 'epoch_1',
  policy: {
    allowAutoMode: false,
    allowTurboMode: false,
    allowDiscardOrRevert: false,
    allowVcsCommit: false,
    allowTerminal: false,
    allowExternalIde: false,
    allowHostSettings: false,
    allowHostProjects: false,
    allowDeleteResources: false,
    allowHostExportSave: false
  }
}

function listTsFiles(rootDir: string): string[] {
  const results: string[] = []
  const stack = [rootDir]
  while (stack.length > 0) {
    const current = stack.pop()!
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name)
      if (entry.isDirectory()) {
        if (fullPath.replace(/\\/g, '/').endsWith('src/core/adapters/codex/generated')) {
          continue
        }
        stack.push(fullPath)
      } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
        results.push(fullPath)
      }
    }
  }
  return results
}

describe('G1.3 shared helper deduplication', () => {
  afterEach(() => {
    clearModalEscapeStack()
    vi.restoreAllMocks()
  })

  describe('pairing protocol unification (src/shared/pairing.ts + pairingClient.ts)', () => {
    it('re-exports the exact same pure pairing helpers across mobile and desktop entrypoints', async () => {
      const mobileCredentials = await vi.importActual<Record<string, unknown>>(
        '@renderer/mobile/mobileCredentials'
      )

      expect(mobileCredentials.normalizePairingCode).toBe(normalizePairingCode)
      expect(mobileCredentials.isValidPairingCode).toBe(isValidPairingCode)
      expect(mobileCredentials.formatPairingCodeDisplay).toBe(formatPairingCodeDisplay)
      expect(mobileCredentials.formatPairingCodeInput).toBe(formatPairingCodeInput)
      expect(mobileCredentials.parsePairingQrPayload).toBe(parsePairingQrPayload)
      expect(mobileCredentials.completeGatewayBaseUrl).toBe(completeGatewayBaseUrl)
      expect(mobileCredentials.exchangePairingCode).toBe(exchangePairingClient)
      expect(mobileCredentials.PAIRING_EXCHANGE_TIMEOUT_MS).toBe(PAIRING_EXCHANGE_TIMEOUT_MS)

      expect(remoteHostHelpers.normalizePairingCode).toBe(normalizePairingCode)
      expect(remoteHostHelpers.isValidPairingCode).toBe(isValidPairingCode)
      expect(remoteHostHelpers.formatPairingCodeDisplay).toBe(formatPairingCodeDisplay)
      expect(remoteHostHelpers.formatPairingCodeInput).toBe(formatPairingCodeInput)
      expect(remoteHostHelpers.parsePairingQrPayload).toBe(parsePairingQrPayload)
      expect(remoteHostHelpers.completeRemoteHostBaseUrl).toBe(completeGatewayBaseUrl)
      expect(remoteHostHelpers.PAIR_EXCHANGE_TIMEOUT_MS).toBe(PAIRING_EXCHANGE_TIMEOUT_MS)
    })

    it('normalizes, validates, formats pairing codes and completes gateway URLs consistently', () => {
      expect(normalizePairingCode(' abcd-2345 ')).toBe('ABCD2345')
      expect(isValidPairingCode('abcd-2345')).toBe(true)
      expect(isValidPairingCode('ABCD-01IO')).toBe(false)
      expect(formatPairingCodeDisplay('abcd2345')).toBe('ABCD-2345')
      expect(formatPairingCodeDisplay('abc')).toBe('ABC')
      expect(formatPairingCodeInput('ab cd - 23 45 99')).toBe('ABCD-2345')
      expect(formatPairingCodeInput('abcd')).toBe('ABCD')

      expect(completeGatewayBaseUrl('')).toBe('')
      expect(completeGatewayBaseUrl('localhost:4789')).toBe('http://localhost:4789')
      expect(completeGatewayBaseUrl('::1:4789')).toBe('http://[::1]:4789')
      expect(completeGatewayBaseUrl('patchbay.example.com')).toBe('https://patchbay.example.com')
      expect(completeGatewayBaseUrl('https://host.ts.net')).toBe('https://host.ts.net')
    })

    it('parses valid QR payloads and rejects malformed, insecure, or expired payloads', () => {
      const ok = parsePairingQrPayload(
        JSON.stringify({
          v: 1,
          baseUrl: 'https://host.tailnet.ts.net/',
          code: 'ab cd-2345',
          expiresAt: 2000
        }),
        1000
      )
      expect(ok).toEqual({
        ok: true,
        payload: {
          v: 1,
          baseUrl: 'https://host.tailnet.ts.net',
          code: 'ABCD2345',
          expiresAt: 2000
        }
      })

      expect(parsePairingQrPayload('   ').ok).toBe(false)
      expect(parsePairingQrPayload('{bad-json').ok).toBe(false)
      expect(parsePairingQrPayload('[]').ok).toBe(false)
      expect(parsePairingQrPayload(JSON.stringify({ v: 2, baseUrl: 'https://h.ts.net', code: 'ABCD2345' })).ok).toBe(false)
      expect(parsePairingQrPayload(JSON.stringify({ v: 1, baseUrl: 'https://h.ts.net', code: 'BAD01' })).ok).toBe(false)
      expect(
        parsePairingQrPayload(
          JSON.stringify({ v: 1, baseUrl: 'https://h.ts.net', code: 'ABCD2345', expiresAt: 500 }),
          500
        ).ok
      ).toBe(false)
    })

    it('preserves mobile-pwa vs remote-desktop defaults and enforces timeout/error handling', async () => {
      const seenBodies: Array<Record<string, unknown>> = []
      const fakeFetch: typeof fetch = vi.fn(async (_url, init) => {
        seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return new Response(JSON.stringify(SAMPLE_PAIR_RESPONSE), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      })

      const mobileRes = await exchangePairingClient({
        baseUrl: 'https://host.ts.net',
        code: 'abcd-2345',
        deviceName: 'iPhone',
        fetchImpl: fakeFetch
      })
      expect(mobileRes.deviceId).toBe('dev_1')
      expect(seenBodies[0]?.deviceKind).toBe('mobile-pwa')

      const desktopRes = await remoteHostHelpers.exchangePairingCode({
        baseUrl: 'https://host.ts.net',
        code: 'abcd-2345',
        deviceName: 'Workstation',
        fetchImpl: fakeFetch
      })
      expect(desktopRes.deviceId).toBe('dev_1')
      expect(seenBodies[1]?.deviceKind).toBe('remote-desktop')

      await expect(
        exchangePairingClient({
          baseUrl: 'https://host.ts.net',
          code: 'INVALID',
          deviceName: 'Phone',
          fetchImpl: fakeFetch
        })
      ).rejects.toThrow(/8 位配对码/)

      await expect(
        exchangePairingClient({
          baseUrl: 'https://host.ts.net',
          code: 'ABCD2345',
          deviceName: '   ',
          fetchImpl: fakeFetch
        })
      ).rejects.toThrow(/设备名称/)

      await expect(
        exchangePairingClient(
          {
            baseUrl: 'https://host.ts.net',
            code: 'ABCD2345',
            deviceName: 'Phone',
            timeoutMs: 20
          },
          () => new Promise<Response>(() => {})
        )
      ).rejects.toThrow(/配对请求超时/)
    })
  })

  describe('runtimeGuards boundary behavior (src/shared/runtimeGuards.ts)', () => {
    it('guards records, numbers, strings, padding, and byte formatting', () => {
      const obj = { a: 1 }
      expect(asRecord(obj)).toBe(obj)
      expect(asRecord(null)).toEqual({})
      expect(asRecord([1, 2])).toEqual({})
      expect(asRecord('str')).toEqual({})

      expect(asRecordOrNull(obj)).toBe(obj)
      expect(asRecordOrNull(null)).toBeNull()
      expect(asRecordOrNull(undefined)).toBeNull()
      expect(asRecordOrNull([1, 2])).toBeNull()

      expect(toNum(42)).toBe(42)
      expect(toNum(-3.5)).toBe(-3.5)
      expect(toNum(Number.NaN)).toBe(0)
      expect(toNum(Number.POSITIVE_INFINITY, -1)).toBe(-1)
      expect(toNum('123')).toBe(0)

      expect(toPositiveInt(12.6)).toBe(13)
      expect(toPositiveInt(0)).toBe(0)
      expect(toPositiveInt(-5)).toBe(0)
      expect(toPositiveInt(Number.NaN)).toBe(0)

      expect(pad2(0)).toBe('00')
      expect(pad2(7)).toBe('07')
      expect(pad2(12)).toBe('12')

      expect(toNonEmptyString('  hello  ')).toBe('hello')
      expect(toNonEmptyString('   ')).toBeUndefined()
      expect(toNonEmptyString(123)).toBeUndefined()

      expect(formatBytes(0)).toBe('0 B')
      expect(formatBytes(512)).toBe('512 B')
      expect(formatBytes(1536)).toBe('1.5 KB')
      expect(formatBytes(2 * 1024 * 1024)).toBe('2.00 MB')
      expect(formatBytes(2 * 1024 * 1024 * 1024)).toBe('2.00 GB')
      expect(formatBytes(2 * 1024 * 1024 * 1024, { includeGb: false })).toBe('2048.00 MB')
      expect(formatBytes(-1)).toBe('0 B')
      expect(formatBytes(null, { invalidFallback: '未知大小' })).toBe('未知大小')
      expect(formatBytes(12.6, { roundBytes: true })).toBe('13 B')
    })

    it('sorts keys deeply, splits relative paths, infers image MIME types, and maps usage rows', () => {
      const sortedKeep = sortKeysDeep({ b: 1, a: undefined, c: [{ y: 2, x: 1 }] }) as Record<
        string,
        unknown
      >
      expect(Object.keys(sortedKeep)).toEqual(['a', 'b', 'c'])
      expect(Object.keys((sortedKeep.c as Array<Record<string, unknown>>)[0]!)).toEqual(['x', 'y'])

      const sortedOmit = sortKeysDeep(
        { b: 1, a: undefined, nested: { z: 1, u: undefined, m: 2 } },
        { omitUndefined: true }
      ) as Record<string, unknown>
      expect(Object.keys(sortedOmit)).toEqual(['b', 'nested'])
      expect(Object.keys(sortedOmit.nested as Record<string, unknown>)).toEqual(['m', 'z'])

      expect(splitRelPath('src\\renderer\\App.tsx')).toEqual({
        fileName: 'App.tsx',
        dir: 'src/renderer'
      })
      expect(splitRelPath('README.md')).toEqual({ fileName: 'README.md', dir: '' })

      expect(inferImageMimeType({ type: 'image/svg+xml', name: 'x.png' })).toBe('image/svg+xml')
      expect(inferImageMimeType({ type: '', name: 'photo.JPG' })).toBe('image/jpeg')
      expect(inferImageMimeType({ type: 'application/octet-stream', name: 'anim.webp' })).toBe(
        'image/webp'
      )
      expect(inferImageMimeType({ name: 'favicon.ico' })).toBe('image/x-icon')
      expect(inferImageMimeType({ name: 'scan.tiff' })).toBe('image/tiff')
      expect(inferImageMimeType({ name: 'unknown.bin' })).toBe('image/png')

      expect(
        mapUsageRecord({
          id: 'u1',
          session_id: 's1',
          project_id: 'p1',
          engine: 'codex',
          model: 'gpt-5',
          turn_id: 't1',
          input_tokens: 100,
          output_tokens: 50,
          cached_read_tokens: 20,
          cached_write_tokens: 5,
          reasoning_tokens: 10,
          total_tokens: 150,
          context_used: 1200,
          context_window: 200000,
          duration_ms: 840,
          created_at: 1700000000000
        })
      ).toEqual({
        id: 'u1',
        sessionId: 's1',
        projectId: 'p1',
        engine: 'codex',
        model: 'gpt-5',
        turnId: 't1',
        inputTokens: 100,
        outputTokens: 50,
        cachedReadTokens: 20,
        cachedWriteTokens: 5,
        reasoningTokens: 10,
        totalTokens: 150,
        contextUsed: 1200,
        contextWindow: 200000,
        durationMs: 840,
        createdAt: 1700000000000
      })
    })
  })

  describe('browserStorage graceful degradation (src/renderer/utils/browserStorage.ts)', () => {
    const savedWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const savedLocalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')

    afterEach(() => {
      if (savedWindowDescriptor) {
        Object.defineProperty(globalThis, 'window', savedWindowDescriptor)
      } else {
        delete (globalThis as Record<string, unknown>).window
      }
      if (savedLocalStorageDescriptor) {
        Object.defineProperty(globalThis, 'localStorage', savedLocalStorageDescriptor)
      } else {
        delete (globalThis as Record<string, unknown>).localStorage
      }
    })

    it('returns explicit custom storage or null without touching global storage', () => {
      const mock: BrowserStorageLike = {
        getItem: () => null,
        setItem: () => {}
      }
      expect(resolveBrowserStorage(mock)).toBe(mock)
      expect(resolveBrowserStorage(null)).toBeNull()
    })

    it('degrades cleanly to null when window.localStorage throws SecurityError', () => {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        get: () => ({
          get localStorage() {
            throw new Error('SecurityError: storage blocked')
          }
        })
      })
      expect(getBrowserStorage()).toBeNull()
      expect(resolveBrowserStorage()).toBeNull()
    })

    it('falls back to globalThis.localStorage when window.localStorage is unavailable', () => {
      const fallbackStorage: BrowserStorageLike = {
        getItem: () => 'ok',
        setItem: () => {}
      }
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {}
      })
      Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        value: fallbackStorage
      })
      expect(getBrowserStorage()).toBe(fallbackStorage)
      expect(resolveBrowserStorage()).toBe(fallbackStorage)
    })
  })

  describe('hasBlockingModalOpen unified semantics (src/renderer/utils/modalOverlay.ts)', () => {
    it('evaluates extraOpen, escape stack depth, ownEscapeLayerCount, and DOM selector consistently', () => {
      const emptyDoc = { querySelector: vi.fn(() => null) }
      const modalDoc = { querySelector: vi.fn((sel: string) => (sel === BLOCKING_MODAL_SELECTOR ? {} : null)) }

      expect(hasBlockingModalOpen({ doc: emptyDoc })).toBe(false)
      expect(hasBlockingModalOpen({ doc: emptyDoc, extraOpen: true })).toBe(true)
      expect(hasBlockingModalOpen({ doc: modalDoc })).toBe(true)
      expect(hasBlockingModalOpen({ doc: null })).toBe(false)

      const pop1 = pushModalEscape(() => {})
      expect(hasBlockingModalOpen({ doc: emptyDoc })).toBe(true)
      expect(hasBlockingModalOpen({ doc: emptyDoc, ownEscapeLayerCount: 1 })).toBe(false)
      expect(hasBlockingModalOpen({ doc: emptyDoc, checkEscapeStack: false })).toBe(false)
      expect(hasBlockingModalOpen({ doc: modalDoc, checkEscapeStack: false })).toBe(true)

      const pop2 = pushModalEscape(() => {})
      expect(hasBlockingModalOpen({ doc: emptyDoc, ownEscapeLayerCount: 1 })).toBe(true)
      pop2()
      pop1()
      expect(hasBlockingModalOpen({ doc: emptyDoc })).toBe(false)
    })
  })

  describe('static deduplication & shared-layer purity guards', () => {
    it('keeps src/shared/pairing.ts and src/shared/runtimeGuards.ts free of Node/Electron/DOM imports', () => {
      for (const rel of ['src/shared/pairing.ts', 'src/shared/runtimeGuards.ts']) {
        const content = fs.readFileSync(path.resolve(rel), 'utf8')
        expect(content).not.toMatch(/from\s+['"](?:node:|electron\b)/)
        expect(content).not.toMatch(/\b(?:window|document|localStorage)\b/)
      }
    })

    it('prevents duplicate helper definitions from returning across src/', () => {
      const files = listTsFiles(path.resolve('src'))
      const singleHomeChecks: Array<{ pattern: RegExp; allowed: Set<string>; label: string }> = [
        {
          label: 'asRecord',
          pattern: /\bfunction\s+asRecord\b/,
          allowed: new Set(['src/shared/runtimeGuards.ts'])
        },
        {
          label: 'toNum',
          pattern: /\bfunction\s+toNum\b/,
          allowed: new Set(['src/shared/runtimeGuards.ts'])
        },
        {
          label: 'pad2',
          pattern: /\bfunction\s+pad2\b/,
          allowed: new Set(['src/shared/runtimeGuards.ts'])
        },
        {
          label: 'toNonEmptyString',
          pattern: /\bfunction\s+toNonEmptyString\b/,
          allowed: new Set(['src/shared/runtimeGuards.ts'])
        },
        {
          label: 'sortKeysDeep',
          pattern: /\bfunction\s+sortKeysDeep\b/,
          allowed: new Set(['src/shared/runtimeGuards.ts'])
        },
        {
          label: 'splitRelPath',
          pattern: /\bfunction\s+splitRelPath\b/,
          allowed: new Set(['src/shared/runtimeGuards.ts'])
        },
        {
          label: 'inferImageMimeType',
          pattern: /\bfunction\s+inferImageMimeType\b/,
          allowed: new Set(['src/shared/runtimeGuards.ts'])
        },
        {
          label: 'mapUsageRecord',
          pattern: /\bfunction\s+mapUsageRecord\b/,
          allowed: new Set(['src/shared/runtimeGuards.ts'])
        },
        {
          label: 'storage lookup helpers',
          pattern: /\bfunction\s+(?:resolveStorage|getBrowserStorage|getDefaultStorage|resolveBrowserStorage)\b/,
          allowed: new Set(['src/renderer/utils/browserStorage.ts'])
        },
        {
          label: 'hasBlockingModalOverlay',
          pattern: /\bfunction\s+hasBlockingModalOverlay\b/,
          allowed: new Set()
        },
        {
          label: 'pure pairing helpers',
          pattern: /\bfunction\s+(?:normalizePairingCode|isValidPairingCode|formatPairingCodeDisplay|formatPairingCodeInput|parsePairingQrPayload)\b/,
          allowed: new Set(['src/shared/pairing.ts'])
        }
      ]

      const violations: string[] = []
      for (const file of files) {
        const rel = path.relative(process.cwd(), file).replace(/\\/g, '/')
        const content = fs.readFileSync(file, 'utf8')
        for (const check of singleHomeChecks) {
          if (check.pattern.test(content) && !check.allowed.has(rel)) {
            violations.push(`${check.label} duplicated in ${rel}`)
          }
        }
      }
      expect(violations).toEqual([])
    })
  })
})
