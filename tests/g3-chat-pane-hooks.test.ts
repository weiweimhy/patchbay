import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '@shared/types'
import { readChatPaneSource } from './helpers/readComponentBundle'

const REPO_ROOT = path.resolve(__dirname, '..')
const CHAT_DIR = path.join(REPO_ROOT, 'src/renderer/components/chat')

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8').replace(/\r\n/g, '\n')
}

describe('G3.4 ChatPane Phase C: 5 domain hooks convergence, exports & guardrails', () => {
  const DOMAIN_HOOK_FILES = [
    'useChatScrollAndVirtualizer.ts',
    'useChatStreamingRender.ts',
    'useChatApprovalFlow.ts',
    'useChatMessageActions.ts',
    'useChatShortcuts.ts'
  ] as const

  it('converges ChatPane.tsx shell hooks and lines into the 5 domain hooks under chat/', () => {
    const entrySrc = readRepoFile('src/renderer/components/ChatPane.tsx')
    const lineCount = entrySrc.split('\n').length
    expect(lineCount).toBeLessThanOrEqual(1650)

    const primitiveHookMatches =
      entrySrc.match(/\buse(?:State|Ref|Effect|LayoutEffect|Memo|Callback)\b/g) ?? []
    expect(primitiveHookMatches.length).toBeLessThanOrEqual(40)

    // Backward-compatible exports & 5 domain hook wirings
    expect(entrySrc).toContain('export const ChatPane')
    expect(entrySrc).toContain('export type { MessageLightboxItem }')
    expect(entrySrc).toContain('export type { ApprovalRowCardProps }')
    expect(entrySrc).toContain("from './chat/useChatScrollAndVirtualizer'")
    expect(entrySrc).toContain("from './chat/useChatStreamingRender'")
    expect(entrySrc).toContain("from './chat/useChatApprovalFlow'")
    expect(entrySrc).toContain("from './chat/useChatMessageActions'")
    expect(entrySrc).toContain("from './chat/useChatShortcuts'")
    expect(entrySrc).toContain('useChatScrollAndVirtualizer(')
    expect(entrySrc).toContain('useChatStreamingRender(')
    expect(entrySrc).toContain('useChatApprovalFlow(')
    expect(entrySrc).toContain('useChatMessageActions(')
    expect(entrySrc).toContain('useChatShortcuts(')

    // Inline hook/helper logic must no longer live in ChatPane.tsx
    expect(entrySrc).not.toContain('function useThrottledStreamingText(')
    expect(entrySrc).not.toContain('function estimateMessageCardHeight(')
    expect(entrySrc).not.toContain('createFollowUpDrainController(')
    expect(entrySrc).not.toContain('useVariableVirtualList(')
    expect(entrySrc).not.toContain('shouldCaptureChatSearchShortcut(')
    expect(entrySrc).not.toContain('setInterval')

    for (const fileName of DOMAIN_HOOK_FILES) {
      const fullPath = path.join(CHAT_DIR, fileName)
      expect(fs.existsSync(fullPath), `${fileName} must exist`).toBe(true)
      const content = fs.readFileSync(fullPath, 'utf8')
      expect(content, `${fileName} must not use selector-less store hooks`).not.toMatch(
        /\buse(Workspace|Chat|ContextMenu|Workbench|Layout|RemoteHost|Handoff|SubagentPanel|SideChat|GlobalSearch|FollowUpQueue|PromptStash|DiffReviewComments)Store\(\s*\)/
      )
      expect(content, `${fileName} must not use console.log`).not.toContain('console.log')
      expect(content, `${fileName} must not use setInterval`).not.toContain('setInterval')
      expect(content, `${fileName} must not use explicit any`).not.toMatch(/:\s*any\b|\bas\s+any\b/)
      expect(content, `${fileName} must not use ts-ignore/ts-expect-error`).not.toMatch(
        /@ts-(?:ignore|expect-error)/
      )
    }

    // Critical race guards & EventEnvelope sequential consumption remain intact
    const shortcutsSrc = readRepoFile('src/renderer/components/chat/useChatShortcuts.ts')
    expect(shortcutsSrc).toContain('let cancelled = false')
    expect(shortcutsSrc).toContain('setSessionHydratedForId(targetSid)')
    expect(shortcutsSrc).toContain('shouldCaptureChatSearchShortcut')
    expect(shortcutsSrc).toContain('hasBlockingModalOpen')
    expect(shortcutsSrc).toContain('pushModalEscape(() => closeSearch())')

    const actionsSrc = readRepoFile('src/renderer/components/chat/useChatMessageActions.ts')
    expect(actionsSrc).toContain('controller.handleSessionEnvelope(env)')
    expect(actionsSrc).toContain('subscribeSnapshotSync')
    expect(actionsSrc).toContain('subscribeTransportChange')

    const bundleSrc = readChatPaneSource()
    expect(bundleSrc).toContain('useChatScrollAndVirtualizer')
    expect(bundleSrc).toContain('useChatStreamingRender')
    expect(bundleSrc).toContain('useChatApprovalFlow')
    expect(bundleSrc).toContain('useChatMessageActions')
    expect(bundleSrc).toContain('useChatShortcuts')
  })

  it('exports all 5 domain hook functions cleanly at runtime and preserves core pure boundaries', async () => {
    const scrollMod = await vi.importActual<{
      useChatScrollAndVirtualizer: unknown
      estimateMessageCardHeight: (msg: ChatMessage) => number
      CHAT_MESSAGE_GAP: number
      SEARCH_PULSE_DURATION_MS: number
    }>('../src/renderer/components/chat/useChatScrollAndVirtualizer')
    const streamMod = await vi.importActual<{
      useChatStreamingRender: unknown
      useThrottledStreamingText: unknown
      renderMarkdownHtml: (md: string, opts?: { streaming?: boolean }) => string
      STREAMING_RENDER_THROTTLE_MS: number
    }>('../src/renderer/components/chat/useChatStreamingRender')
    const approvalMod = await vi.importActual<{
      useChatApprovalFlow: unknown
      resolveRecoverableErrorKindLabel: (
        err: {
          code?: string
          message: string
          recoverable: boolean
          occurredAt: number
        } | null
      ) => string
    }>('../src/renderer/components/chat/useChatApprovalFlow')
    const actionsMod = await vi.importActual<{ useChatMessageActions: unknown }>(
      '../src/renderer/components/chat/useChatMessageActions'
    )
    const shortcutsMod = await vi.importActual<{ useChatShortcuts: unknown }>(
      '../src/renderer/components/chat/useChatShortcuts'
    )

    expect(typeof scrollMod.useChatScrollAndVirtualizer).toBe('function')
    expect(typeof scrollMod.estimateMessageCardHeight).toBe('function')
    expect(typeof streamMod.useChatStreamingRender).toBe('function')
    expect(typeof streamMod.useThrottledStreamingText).toBe('function')
    expect(typeof streamMod.renderMarkdownHtml).toBe('function')
    expect(typeof approvalMod.useChatApprovalFlow).toBe('function')
    expect(typeof approvalMod.resolveRecoverableErrorKindLabel).toBe('function')
    expect(typeof actionsMod.useChatMessageActions).toBe('function')
    expect(typeof shortcutsMod.useChatShortcuts).toBe('function')

    // Virtualizer constants & message card height estimation
    expect(scrollMod.CHAT_MESSAGE_GAP).toBe(18)
    expect(scrollMod.SEARCH_PULSE_DURATION_MS).toBe(1500)
    expect(streamMod.STREAMING_RENDER_THROTTLE_MS).toBe(80)

    const base: ChatMessage = {
      id: 'm1',
      sessionId: 's1',
      role: 'assistant',
      content: 'hi',
      createdAt: 1
    }
    expect(
      scrollMod.estimateMessageCardHeight({
        ...base,
        role: 'checkpoint',
        content: 'x'.repeat(2000)
      })
    ).toBe(88)
    expect(scrollMod.estimateMessageCardHeight(base)).toBe(70)

    const rich: ChatMessage = {
      ...base,
      content: 'line\n'.repeat(5),
      thinking: 'pondering',
      warnings: ['warn'],
      toolCalls: [{ callId: 'c1', name: 'read_file', argsPreview: '{}', status: 'done' }],
      steps: [
        { title: 'step 1', status: 'done' },
        { title: 'step 2', status: 'in_progress' }
      ],
      attachments: [
        {
          id: 'a1',
          fileName: 'img.png',
          absPath: '/tmp/img.png',
          mimeType: 'image/png',
          size: 100
        }
      ]
    }
    expect(scrollMod.estimateMessageCardHeight(rich)).toBe(434)
    expect(scrollMod.estimateMessageCardHeight({ ...base, content: 'x'.repeat(50000) })).toBe(928)

    // Streaming safeMarkdown fence protection & XSS neutralization
    const html = streamMod.renderMarkdownHtml('```ts\nconst x = 1\n// unclosed streaming fence', {
      streaming: true
    })
    expect(html).toContain('const x = 1')
    expect(html).toContain('<pre>')

    const xss = streamMod.renderMarkdownHtml('Check <script>alert(1)</script> and [bad](javascript:alert(2))')
    expect(xss).not.toContain('<script>')
    expect(xss).not.toContain('javascript:')
    expect(xss).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')

    // Recoverable error code label mapping
    expect(approvalMod.resolveRecoverableErrorKindLabel(null)).toBe('会话错误')
    expect(
      approvalMod.resolveRecoverableErrorKindLabel({
        code: 'process-exited',
        message: 'exit',
        recoverable: true,
        occurredAt: 1
      })
    ).toBe('CLI 进程异常退出')
    expect(
      approvalMod.resolveRecoverableErrorKindLabel({
        code: 'heartbeat-timeout',
        message: 'timeout',
        recoverable: true,
        occurredAt: 1
      })
    ).toBe('CLI 响应心跳超时')
    expect(
      approvalMod.resolveRecoverableErrorKindLabel({
        code: 'rate-limit-5h',
        message: '5h',
        recoverable: true,
        occurredAt: 1
      })
    ).toBe('触达 5 小时滚动限额')
    expect(
      approvalMod.resolveRecoverableErrorKindLabel({
        code: 'context-window',
        message: 'full',
        recoverable: true,
        occurredAt: 1
      })
    ).toBe('上下文窗口已满')
    expect(
      approvalMod.resolveRecoverableErrorKindLabel({
        code: 'unknown',
        message: 'fatal',
        recoverable: false,
        occurredAt: 1
      })
    ).toBe('不可恢复错误')
  })
})
