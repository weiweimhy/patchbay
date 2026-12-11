import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { readChatPaneSource } from './helpers/readComponentBundle'

const REPO_ROOT = path.resolve(__dirname, '..')
const CHAT_DIR = path.join(REPO_ROOT, 'src/renderer/components/chat')

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8').replace(/\r\n/g, '\n')
}

describe('G3.3 ChatPane Phase B UI section split, exports, and streaming warning key stability', () => {
  it('extracts all 6 UI section modules into chat/ and removes their inline JSX/state from ChatPane.tsx', () => {
    const entrySrc = readRepoFile('src/renderer/components/ChatPane.tsx')
    const lineCount = entrySrc.split('\n').length
    expect(lineCount).toBeLessThanOrEqual(7000)

    expect(entrySrc).toContain("from './chat/ChatHeaderBar'")
    expect(entrySrc).toContain("from './chat/ChatEmptyState'")
    expect(entrySrc).toContain("from './chat/ChatSearchBar'")
    expect(entrySrc).toContain("from './chat/ChatApprovalBanner'")
    expect(entrySrc).toContain("from './chat/ChatSubagentPanel'")
    expect(entrySrc).toContain("from './chat/ChatImageLightbox'")

    expect(entrySrc).toContain('<ChatHeaderBar')
    expect(entrySrc).toContain('<ChatEmptyState')
    expect(entrySrc).toContain('<ChatSearchBar')
    expect(entrySrc).toContain('<ChatApprovalBanner')
    expect(entrySrc).toContain('<ChatSubagentPanel')
    expect(entrySrc).toContain('<ChatImageLightbox')
    expect(entrySrc).toContain('useChatSubagentActivity(')

    // Extracted inline JSX / helpers must no longer live directly in ChatPane.tsx
    expect(entrySrc).not.toContain('const STARTER_PROMPTS =')
    expect(entrySrc).not.toContain('className="chat-header-group"')
    expect(entrySrc).not.toContain('className="chat-search-bar"')
    expect(entrySrc).not.toContain('className="approval-banner"')
    expect(entrySrc).not.toContain('className="chat-empty-scroll"')
    expect(entrySrc).not.toContain('cardClassName="composer-lightbox-card"')
    expect(entrySrc).not.toContain('<SessionActivityPopover')

    // L8207 fix: streaming.warnings uses stable semantic collision-free keys, zero bare index keys in ChatPane.tsx
    expect(entrySrc).toContain('streamingKeyedWarnings')
    expect(entrySrc).toContain('key={item.key}')
    expect(entrySrc).not.toMatch(/key=\{(?:idx|index|i)\}/)

    const phaseBFiles = [
      'ChatHeaderBar.tsx',
      'ChatEmptyState.tsx',
      'ChatSearchBar.tsx',
      'ChatApprovalBanner.tsx',
      'ChatSubagentPanel.tsx',
      'ChatImageLightbox.tsx'
    ]
    for (const fileName of phaseBFiles) {
      expect(fs.existsSync(path.join(CHAT_DIR, fileName)), `${fileName} must exist`).toBe(true)
      const content = fs.readFileSync(path.join(CHAT_DIR, fileName), 'utf8')
      expect(content, `${fileName} must not use selector-less store hooks`).not.toMatch(
        /\buse(Workspace|Chat|ContextMenu|Workbench|Layout|RemoteHost|Handoff|SubagentPanel|SideChat)Store\(\s*\)/
      )
      expect(content, `${fileName} must not use console.log`).not.toContain('console.log')
      expect(content, `${fileName} must not use bare array index keys`).not.toMatch(
        /key=\{(?:idx|index|i)\}/
      )
    }

    // Key behavioral invariants preserved across the split bundle
    const bundleSrc = readChatPaneSource()
    expect(bundleSrc).toContain('globalProcessCollapsed')
    expect(bundleSrc).toContain('resolveSearchAutoExpandPatch')
    expect(bundleSrc).toContain('handleAddQuoteToMainChat')
    expect(bundleSrc).toContain('handleForceStopSession')
    expect(bundleSrc).toContain('全部拒绝')
    expect(bundleSrc).not.toContain('全部允许')
  })

  it('preserves runtime exports and React.memo wrapping across all 6 Phase B chat/ modules', async () => {
    const headerMod = await vi.importActual<{ ChatHeaderBar: unknown }>(
      '../src/renderer/components/chat/ChatHeaderBar'
    )
    const emptyMod = await vi.importActual<{
      ChatEmptyState: unknown
      STARTER_PROMPTS: readonly unknown[]
    }>('../src/renderer/components/chat/ChatEmptyState')
    const searchMod = await vi.importActual<{ ChatSearchBar: unknown }>(
      '../src/renderer/components/chat/ChatSearchBar'
    )
    const approvalMod = await vi.importActual<{ ChatApprovalBanner: unknown }>(
      '../src/renderer/components/chat/ChatApprovalBanner'
    )
    const subagentMod = await vi.importActual<{
      ChatSubagentPanel: unknown
      useChatSubagentActivity: unknown
    }>('../src/renderer/components/chat/ChatSubagentPanel')
    const lightboxMod = await vi.importActual<{ ChatImageLightbox: unknown }>(
      '../src/renderer/components/chat/ChatImageLightbox'
    )

    expect(Array.isArray(emptyMod.STARTER_PROMPTS)).toBe(true)
    expect(emptyMod.STARTER_PROMPTS.length).toBe(4)
    expect(typeof subagentMod.useChatSubagentActivity).toBe('function')

    const memoComponents = [
      ['ChatHeaderBar', headerMod.ChatHeaderBar],
      ['ChatEmptyState', emptyMod.ChatEmptyState],
      ['ChatSearchBar', searchMod.ChatSearchBar],
      ['ChatApprovalBanner', approvalMod.ChatApprovalBanner],
      ['ChatSubagentPanel', subagentMod.ChatSubagentPanel],
      ['ChatImageLightbox', lightboxMod.ChatImageLightbox]
    ] as const

    for (const [name, comp] of memoComponents) {
      expect(comp, `${name} must be exported`).toBeDefined()
      expect(typeof comp, `${name} must be React.memo wrapped`).toBe('object')
      expect(typeof (comp as { type?: unknown }).type, `${name}.type must be a function`).toBe(
        'function'
      )
    }
  })
})
