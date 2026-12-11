import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FileTreeService } from '@core/files/FileTreeService'
import { createPatchbayPaths } from '@core/paths'
import {
  clearSessionAttachmentPreviewCache,
  getCachedSessionAttachmentPreview,
  loadSessionAttachmentPreview,
  primeSessionAttachmentPreview
} from '@renderer/utils/attachmentPreviewCache'
import { copyImageToClipboard } from '@renderer/utils/clipboard'
import {
  extractClipboardImageFiles,
  shouldHideAttachmentChipName,
  type ImageFileLike
} from '@renderer/utils/composerHelpers'
import { normalizeOrderedListMarkdown, renderSafeMarkdownHtml } from '@renderer/utils/safeMarkdown'

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='

describe('Chat image attachments, clipboard deduplication, and ordered markdown lists', () => {
  const tmpRoots: string[] = []

  afterEach(() => {
    clearSessionAttachmentPreviewCache()
    vi.restoreAllMocks()
    for (const dir of tmpRoots.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  describe('1. Session image attachment reading, caching, and clipboard copy', () => {
    it('reads staged raster attachments within the owning session tmp dir and blocks traversal or cross-session reads', () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'patchbay-att-read-'))
      tmpRoots.push(root)
      const paths = createPatchbayPaths(root)
      const files = new FileTreeService(paths)

      const staged = files.stageImageAttachment({
        sessionId: 'sess-a',
        fileName: 'shot.png',
        mimeType: 'image/png',
        base64Data: `data:image/png;base64,${TINY_PNG_BASE64}`
      })

      const loaded = files.readSessionAttachment({
        sessionId: 'sess-a',
        absPath: staged.absPath,
        mimeType: staged.mimeType
      })
      expect(loaded).not.toBeNull()
      expect(loaded?.mimeType).toBe('image/png')
      expect(loaded?.dataUrl).toBe(`data:image/png;base64,${TINY_PNG_BASE64}`)
      expect(loaded?.size).toBe(staged.size)

      // Cross-session access must be denied
      expect(
        files.readSessionAttachment({
          sessionId: 'sess-b',
          absPath: staged.absPath,
          mimeType: staged.mimeType
        })
      ).toBeNull()

      // Path traversal outside sessionTmpDir must be denied
      const secretFile = path.join(root, 'secret.png')
      fs.writeFileSync(secretFile, Buffer.from(TINY_PNG_BASE64, 'base64'))
      expect(
        files.readSessionAttachment({
          sessionId: 'sess-a',
          absPath: secretFile,
          mimeType: 'image/png'
        })
      ).toBeNull()

      // Non-raster files (e.g. .svg) must be rejected even inside session tmp dir
      const svgPath = path.join(paths.sessionTmpDir('sess-a'), 'evil.svg')
      fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8')
      expect(
        files.readSessionAttachment({
          sessionId: 'sess-a',
          absPath: svgPath,
          mimeType: 'image/svg+xml'
        })
      ).toBeNull()
    })

    it('primes and deduplicates concurrent attachment preview loads in LRU cache', async () => {
      primeSessionAttachmentPreview('s1', '/tmp/a.png', 'data:image/png;base64,AAA')
      expect(getCachedSessionAttachmentPreview('s1', '/tmp/a.png')).toBe(
        'data:image/png;base64,AAA'
      )

      const reader = vi.fn(async () => ({
        dataUrl: 'data:image/png;base64,BBB',
        mimeType: 'image/png',
        size: 16
      }))
      const [r1, r2] = await Promise.all([
        loadSessionAttachmentPreview('s1', { absPath: '/tmp/b.png', mimeType: 'image/png' }, reader),
        loadSessionAttachmentPreview('s1', { absPath: '/tmp/b.png', mimeType: 'image/png' }, reader)
      ])
      expect(r1).toBe('data:image/png;base64,BBB')
      expect(r2).toBe('data:image/png;base64,BBB')
      expect(reader).toHaveBeenCalledTimes(1)
    })

    it('copies PNG images via host transport copier when available and rejects invalid URLs', async () => {
      expect(await copyImageToClipboard('')).toBe(false)
      expect(await copyImageToClipboard('https://example.com/a.png')).toBe(false)

      const hostCopier = vi.fn(async () => true)
      const dataUrl = `data:image/png;base64,${TINY_PNG_BASE64}`
      const ok = await copyImageToClipboard(dataUrl, hostCopier)
      expect(ok).toBe(true)
      expect(hostCopier).toHaveBeenCalledWith(dataUrl)
    })
  })

  describe('2. Single-image clipboard paste deduplication and atomic preview state', () => {
    it('deduplicates the same pasted image when items and files have different lastModified timestamps', () => {
      const fromItem: ImageFileLike = {
        name: 'image.png',
        type: 'image/png',
        size: 18432,
        lastModified: 1733564800001
      }
      const fromFiles: ImageFileLike = {
        name: 'image.png',
        type: 'image/png',
        size: 18432,
        lastModified: 1733564800004
      }
      const result = extractClipboardImageFiles({
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => fromItem }],
        files: [fromFiles]
      })
      expect(result).toHaveLength(1)
      expect(result[0]?.name).toBe('image.png')
    })

    it('collapses Windows multi-format generic clipboard mirrors (image.png + image.bmp) to a single highest-priority image', () => {
      const bmpMirror: ImageFileLike = {
        name: 'image.bmp',
        type: 'image/bmp',
        size: 92000,
        lastModified: 100
      }
      const pngMirror: ImageFileLike = {
        name: 'image.png',
        type: 'image/png',
        size: 14500,
        lastModified: 101
      }
      const zeroByteGhost: ImageFileLike = {
        name: 'image.png',
        type: 'image/png',
        size: 0,
        lastModified: 102
      }
      const result = extractClipboardImageFiles({
        items: [
          { kind: 'file', type: 'image/bmp', getAsFile: () => bmpMirror },
          { kind: 'file', type: 'image/png', getAsFile: () => pngMirror },
          { kind: 'file', type: 'image/png', getAsFile: () => zeroByteGhost }
        ],
        files: [pngMirror, bmpMirror]
      })
      expect(result).toHaveLength(1)
      expect(result[0]?.type).toBe('image/png')
    })

    it('still preserves multiple distinct real files copied from Explorer', () => {
      const f1: ImageFileLike = { name: 'diagram-1.png', type: 'image/png', size: 1024 }
      const f2: ImageFileLike = { name: 'diagram-2.png', type: 'image/png', size: 2048 }
      const result = extractClipboardImageFiles({
        items: [
          { kind: 'file', type: 'image/png', getAsFile: () => f1 },
          { kind: 'file', type: 'image/png', getAsFile: () => f2 }
        ],
        files: [f1, f2]
      })
      expect(result.map((f) => f.name)).toEqual(['diagram-1.png', 'diagram-2.png'])
    })

    it('hides attachment filenames whenever a visual thumbnail is ready (including named images) while keeping fallback filenames', () => {
      expect(shouldHideAttachmentChipName('image.png', true)).toBe(true)
      expect(shouldHideAttachmentChipName('IMAGE.WEBP', true)).toBe(true)
      expect(shouldHideAttachmentChipName('paste-1796787095704.png', true)).toBe(true)
      expect(shouldHideAttachmentChipName('6308a3d8bad04bd55a.png', true)).toBe(true)
      expect(shouldHideAttachmentChipName('architecture-diagram.png', true)).toBe(true)
      expect(shouldHideAttachmentChipName('error-screenshot.jpg', true)).toBe(true)
      expect(shouldHideAttachmentChipName('', true)).toBe(true)

      expect(shouldHideAttachmentChipName('image.png', false)).toBe(false)
      expect(shouldHideAttachmentChipName('architecture-diagram.png', false)).toBe(false)
    })

    it('renders staged image remove button positioned at the top-right corner of the thumbnail', () => {
      const composerSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/renderer/components/PromptComposer.tsx'),
        'utf8'
      )
      const stylesSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/renderer/styles.css'),
        'utf8'
      )
      expect(composerSrc).toContain('composer-attachment-remove')
      expect(stylesSrc).toMatch(
        /\.composer-attachment-chip\.is-thumb-only\s+\.composer-attachment-remove\s*\{[\s\S]*?position:\s*absolute;[\s\S]*?top:\s*-\d+px;[\s\S]*?right:\s*-\d+px;/
      )
    })

    it('keeps composer attachment files and previewUrls in atomic state without stale effect pruning', () => {
      const hookSrc = fs.readFileSync(
        path.resolve(__dirname, '../src/renderer/hooks/useSessionComposer.ts'),
        'utf8'
      )
      expect(hookSrc).toContain('setAttachmentState')
      expect(hookSrc).not.toContain('useEffect(() => {\n    setPreviewUrls')
    })
  })

  describe('3. Ordered markdown list rendering (1 2 3 lists)', () => {
    it('renders standard, no-space, mixed, CJK punctuation, and Unicode-whitespace 1/2/3 lists as <ol>', () => {
      const standardHtml = renderSafeMarkdownHtml('1. 第一项\n2. 第二项\n3. 第三项')
      expect(standardHtml).toContain('<ol>')
      expect(standardHtml).toContain('<li>第一项</li>')
      expect(standardHtml).toContain('<li>第二项</li>')
      expect(standardHtml).toContain('<li>第三项</li>')

      const tightHtml = renderSafeMarkdownHtml('1.第一项\n2.第二项\n3.第三项')
      expect(tightHtml).toContain('<ol>')
      expect(tightHtml).toContain('<li>第一项</li>')
      expect(tightHtml).toContain('<li>第二项</li>')
      expect(tightHtml).toContain('<li>第三项</li>')

      const mixedHtml = renderSafeMarkdownHtml('1. 第一项\n2.第二项\n3. 第三项')
      expect(mixedHtml).toContain('<ol>')
      expect(mixedHtml).toContain('<li>第一项</li>')
      expect(mixedHtml).toContain('<li>第二项</li>')
      expect(mixedHtml).toContain('<li>第三项</li>')

      const dunhaoHtml = renderSafeMarkdownHtml('1、第一项\n2、第二项\n3、第三项')
      expect(dunhaoHtml).toContain('<ol>')
      expect(dunhaoHtml).toContain('<li>第一项</li>')
      expect(dunhaoHtml).toContain('<li>第三项</li>')

      const fullwidthDotHtml = renderSafeMarkdownHtml('1．第一项\n2．第二项\n3．第三项')
      expect(fullwidthDotHtml).toContain('<ol>')
      expect(fullwidthDotHtml).toContain('<li>第二项</li>')

      const nbspHtml = renderSafeMarkdownHtml('1.\u00a0Alpha\n2.\u3000Beta\n3.\u00a0Gamma')
      expect(nbspHtml).toContain('<ol>')
      expect(nbspHtml).toContain('<li>Alpha</li>')
      expect(nbspHtml).toContain('<li>Beta</li>')
      expect(nbspHtml).toContain('<li>Gamma</li>')

      const nonOneAfterPara = renderSafeMarkdownHtml('注意事项：\n2. 第二步\n3. 第三步')
      expect(nonOneAfterPara).toContain('<p>注意事项：</p>')
      expect(nonOneAfterPara).toContain('<ol start="2">')
      expect(nonOneAfterPara).toContain('<li>第二步</li>')
      expect(nonOneAfterPara).toContain('<li>第三步</li>')
    })

    it('never mutates fenced code blocks, decimals, semver versions, or standalone filenames', () => {
      const fenced = '```txt\n1.alpha\n2.beta\n1、gamma\n2、delta\n```'
      expect(normalizeOrderedListMarkdown(fenced)).toBe(fenced)

      expect(normalizeOrderedListMarkdown('版本 1.0.0 升级到 2.5')).toBe('版本 1.0.0 升级到 2.5')
      expect(normalizeOrderedListMarkdown('1.5\n2.5')).toBe('1.5\n2.5')
      expect(normalizeOrderedListMarkdown('1.png')).toBe('1.png')
    })
  })
})
