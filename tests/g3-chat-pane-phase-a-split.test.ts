import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { readChatPaneSource } from './helpers/readComponentBundle'

const REPO_ROOT = path.resolve(__dirname, '..')
const CHAT_DIR = path.join(REPO_ROOT, 'src/renderer/components/chat')

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8').replace(/\r\n/g, '\n')
}

describe('G3.2 ChatPane Phase A split architecture, exports, and key stability guards', () => {
  it('migrates all 6 inline subcomponent modules to chat/ and preserves ChatPane backward-compatible exports', () => {
    const entrySrc = readRepoFile('src/renderer/components/ChatPane.tsx')
    const lineCount = entrySrc.split('\n').length
    expect(lineCount).toBeLessThanOrEqual(7750)

    expect(entrySrc).toContain('export const ChatPane')
    expect(entrySrc).toContain('export type { MessageLightboxItem }')
    expect(entrySrc).toContain("from './chat/ApprovalRowCard'")
    expect(entrySrc).toContain("from './chat/ChatMessageCard'")
    expect(entrySrc).toContain("from './chat/MessageAttachmentsGallery'")
    expect(entrySrc).toContain("from './chat/ThinkingFold'")
    expect(entrySrc).toContain("from './chat/ToolCallItemView'")
    expect(entrySrc).toContain("from './chat/ToolCallsFold'")

    // Migrated inline definitions must no longer live inside ChatPane.tsx
    expect(entrySrc).not.toContain('const ApprovalRowCard:')
    expect(entrySrc).not.toContain('const ToolCallItemView:')
    expect(entrySrc).not.toContain('const ToolCallsFold:')
    expect(entrySrc).not.toContain('const ThinkingFold:')
    expect(entrySrc).not.toContain('const MessageAttachmentsGallery:')
    expect(entrySrc).not.toContain('const ChatMessageCard:')
    expect(entrySrc).not.toContain('const TurnElapsedBadge:')
    expect(entrySrc).not.toContain('const RelativeTimeLabel:')
    expect(entrySrc).not.toContain('const ForkArrowIcon:')

    const expectedChatFiles = [
      'ApprovalRowCard.tsx',
      'ToolCallItemView.tsx',
      'ToolCallsFold.tsx',
      'ThinkingFold.tsx',
      'MessageAttachmentsGallery.tsx',
      'ChatMessageCard.tsx'
    ]
    for (const fileName of expectedChatFiles) {
      expect(fs.existsSync(path.join(CHAT_DIR, fileName)), `${fileName} must exist`).toBe(true)
    }

    for (const fileName of expectedChatFiles) {
      const content = fs.readFileSync(path.join(CHAT_DIR, fileName), 'utf8')
      expect(content, `${fileName} must not use selector-less store hooks`).not.toMatch(
        /\buse(Workspace|Chat|ContextMenu|Workbench|Layout|RemoteHost|Handoff)Store\(\s*\)/
      )
      expect(content, `${fileName} must not use console.log`).not.toContain('console.log')
      expect(content, `${fileName} must not use bare array index keys`).not.toMatch(
        /key=\{(?:idx|index|i)\}/
      )
    }

    // L1888 fix: msg.warnings uses semantic collision-free key rather than bare index
    const messageCardSrc = readRepoFile('src/renderer/components/chat/ChatMessageCard.tsx')
    expect(messageCardSrc).toContain('keyedWarnings')
    expect(messageCardSrc).toContain('key={item.key}')
    expect(messageCardSrc).not.toMatch(/msg\.warnings\.map\([^)]*\)\s*=>\s*\(\s*<div\s+key=\{(?:idx|index|i)\}/)

    const bundleSrc = readChatPaneSource()
    expect(bundleSrc).toContain('export const ApprovalRowCard')
    expect(bundleSrc).toContain('export const ToolCallItemView')
    expect(bundleSrc).toContain('export const ToolCallsFold')
    expect(bundleSrc).toContain('export const ThinkingFold')
    expect(bundleSrc).toContain('export const MessageAttachmentsGallery')
    expect(bundleSrc).toContain('export const ChatMessageCard')
  })

  it('preserves runtime exports and React.memo wrapping across ChatPane and all 6 chat/ modules', async () => {
    const entryMod = await vi.importActual<{ ChatPane: unknown }>(
      '../src/renderer/components/ChatPane'
    )
    const approvalMod = await vi.importActual<{ ApprovalRowCard: unknown }>(
      '../src/renderer/components/chat/ApprovalRowCard'
    )
    const toolItemMod = await vi.importActual<{ ToolCallItemView: unknown }>(
      '../src/renderer/components/chat/ToolCallItemView'
    )
    const toolFoldMod = await vi.importActual<{ ToolCallsFold: unknown }>(
      '../src/renderer/components/chat/ToolCallsFold'
    )
    const thinkingMod = await vi.importActual<{ ThinkingFold: unknown }>(
      '../src/renderer/components/chat/ThinkingFold'
    )
    const galleryMod = await vi.importActual<{ MessageAttachmentsGallery: unknown }>(
      '../src/renderer/components/chat/MessageAttachmentsGallery'
    )
    const cardMod = await vi.importActual<{
      ChatMessageCard: unknown
      TurnElapsedBadge: unknown
      RelativeTimeLabel: unknown
      ForkArrowIcon: unknown
    }>('../src/renderer/components/chat/ChatMessageCard')

    expect(typeof entryMod.ChatPane).toBe('function')
    expect(typeof cardMod.ForkArrowIcon).toBe('function')

    // React.memo components expose an object wrapper with `type` function
    const memoComponents = [
      ['ApprovalRowCard', approvalMod.ApprovalRowCard],
      ['ToolCallItemView', toolItemMod.ToolCallItemView],
      ['ToolCallsFold', toolFoldMod.ToolCallsFold],
      ['ThinkingFold', thinkingMod.ThinkingFold],
      ['MessageAttachmentsGallery', galleryMod.MessageAttachmentsGallery],
      ['ChatMessageCard', cardMod.ChatMessageCard],
      ['TurnElapsedBadge', cardMod.TurnElapsedBadge],
      ['RelativeTimeLabel', cardMod.RelativeTimeLabel]
    ] as const

    for (const [name, comp] of memoComponents) {
      expect(comp, `${name} must be exported`).toBeDefined()
      expect(typeof comp, `${name} must remain React.memo wrapped`).toBe('object')
      expect(typeof (comp as { type?: unknown }).type, `${name}.type must be a function`).toBe(
        'function'
      )
    }
  })
})
