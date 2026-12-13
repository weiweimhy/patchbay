import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  FileTreeService,
  getPreviewableImageMimeType,
  MAX_IMAGE_PREVIEW_BYTES,
  MAX_SVG_IMAGE_PREVIEW_BYTES
} from '@core/files/FileTreeService'
import { createPatchbayPaths } from '@core/paths'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// Minimal valid 1x1 transparent PNG bytes
const MINI_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
)

describe('Image file preview backend (FileTreeService)', () => {
  it('detects supported browser-previewable image MIME types case-insensitively', () => {
    expect(getPreviewableImageMimeType('assets/avatar.PNG')).toBe('image/png')
    expect(getPreviewableImageMimeType('photos/banner.jpg')).toBe('image/jpeg')
    expect(getPreviewableImageMimeType('photos/banner.jpeg')).toBe('image/jpeg')
    expect(getPreviewableImageMimeType('ui/anim.gif')).toBe('image/gif')
    expect(getPreviewableImageMimeType('ui/hero.webp')).toBe('image/webp')
    expect(getPreviewableImageMimeType('ui/old.bmp')).toBe('image/bmp')
    expect(getPreviewableImageMimeType('resources/icon.ico')).toBe('image/x-icon')
    expect(getPreviewableImageMimeType('ui/modern.avif')).toBe('image/avif')
    expect(getPreviewableImageMimeType('icons/logo.svg')).toBe('image/svg+xml')
    expect(getPreviewableImageMimeType('docs/manual.pdf')).toBeNull()
    expect(getPreviewableImageMimeType('src/index.ts')).toBeNull()
  })

  it('returns bounded imagePreview data URL for workspace raster images including CJK paths', async () => {
    const dataDir = makeTempDir('patchbay-img-data-')
    const projectRoot = makeTempDir('patchbay-img-proj-')
    const pngRel = 'assets/图标/avatar-01.png'
    const pngAbs = path.join(projectRoot, pngRel)
    fs.mkdirSync(path.dirname(pngAbs), { recursive: true })
    fs.writeFileSync(pngAbs, MINI_PNG_BYTES)

    const svc = new FileTreeService(createPatchbayPaths(dataDir))
    const res = await svc.readFile(projectRoot, pngRel)

    expect(res.isBinary).toBe(true)
    expect(res.encoding).toBe('binary')
    expect(res.content).toBe('')
    expect(res.imagePreview).toEqual({
      dataUrl: `data:image/png;base64,${MINI_PNG_BYTES.toString('base64')}`,
      mimeType: 'image/png',
      bytes: MINI_PNG_BYTES.length,
      tooLarge: false,
      maxBytes: MAX_IMAGE_PREVIEW_BYTES,
      isSvg: false
    })
  })

  it('handles 0-byte images, oversized images (>10MB), and non-image binary files safely', async () => {
    const dataDir = makeTempDir('patchbay-img-guard-data-')
    const projectRoot = makeTempDir('patchbay-img-guard-proj-')
    const emptyPng = path.join(projectRoot, 'empty.png')
    const hugePng = path.join(projectRoot, 'huge.png')
    const pdfFile = path.join(projectRoot, 'doc.pdf')

    fs.writeFileSync(emptyPng, Buffer.alloc(0))
    fs.writeFileSync(hugePng, Buffer.alloc(MAX_IMAGE_PREVIEW_BYTES + 128, 0x89))
    fs.writeFileSync(pdfFile, Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x01]))

    const svc = new FileTreeService(createPatchbayPaths(dataDir))

    const emptyRes = await svc.readFile(projectRoot, 'empty.png')
    expect(emptyRes.isBinary).toBe(true)
    expect(emptyRes.imagePreview).toEqual({
      dataUrl: null,
      mimeType: 'image/png',
      bytes: 0,
      tooLarge: false,
      maxBytes: MAX_IMAGE_PREVIEW_BYTES,
      isSvg: false
    })

    const hugeRes = await svc.readFile(projectRoot, 'huge.png')
    expect(hugeRes.isBinary).toBe(true)
    expect(hugeRes.imagePreview).toEqual({
      dataUrl: null,
      mimeType: 'image/png',
      bytes: MAX_IMAGE_PREVIEW_BYTES + 128,
      tooLarge: true,
      maxBytes: MAX_IMAGE_PREVIEW_BYTES,
      isSvg: false
    })

    const pdfRes = await svc.readFile(projectRoot, 'doc.pdf')
    expect(pdfRes.isBinary).toBe(true)
    expect(pdfRes.imagePreview).toBeUndefined()
  })

  it('returns both source text and isolated imagePreview data URL for SVG files', async () => {
    const dataDir = makeTempDir('patchbay-svg-data-')
    const projectRoot = makeTempDir('patchbay-svg-proj-')
    const svgText = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>\n'
    fs.writeFileSync(path.join(projectRoot, 'badge.svg'), svgText, 'utf8')

    const svc = new FileTreeService(createPatchbayPaths(dataDir))
    const res = await svc.readFile(projectRoot, 'badge.svg')

    expect(res.isBinary).toBe(false)
    expect(res.content).toBe(svgText)
    expect(res.imagePreview).toEqual({
      dataUrl: `data:image/svg+xml;base64,${Buffer.from(svgText, 'utf8').toString('base64')}`,
      mimeType: 'image/svg+xml',
      bytes: Buffer.byteLength(svgText, 'utf8'),
      tooLarge: false,
      maxBytes: MAX_SVG_IMAGE_PREVIEW_BYTES,
      isSvg: true
    })

    // Oversized SVG (>6MB) skips Base64 imagePreview to stay within remote WS 16MB maxPayload while keeping truncated source text
    const hugeSvgPath = path.join(projectRoot, 'huge.svg')
    const hugeSvgBody = `<svg xmlns="http://www.w3.org/2000/svg">${'a'.repeat(MAX_SVG_IMAGE_PREVIEW_BYTES + 64)}</svg>`
    fs.writeFileSync(hugeSvgPath, hugeSvgBody, 'utf8')
    const hugeSvgRes = await svc.readFile(projectRoot, 'huge.svg')
    expect(hugeSvgRes.isBinary).toBe(false)
    expect(hugeSvgRes.truncated).toBe(true)
    expect(hugeSvgRes.content.length).toBeGreaterThan(0)
    expect(hugeSvgRes.imagePreview).toEqual({
      dataUrl: null,
      mimeType: 'image/svg+xml',
      bytes: Buffer.byteLength(hugeSvgBody, 'utf8'),
      tooLarge: true,
      maxBytes: MAX_SVG_IMAGE_PREVIEW_BYTES,
      isSvg: true
    })
  })

  it('supports imagePreview in readExternalFile and opens tab in workbenchStore even when openTabWhenBinary=false', async () => {
    const dataDir = makeTempDir('patchbay-ext-img-data-')
    const extDir = makeTempDir('patchbay-ext-img-files-')
    const extPng = path.join(extDir, 'shot.png')
    const extPdf = path.join(extDir, 'spec.pdf')
    fs.writeFileSync(extPng, MINI_PNG_BYTES)
    fs.writeFileSync(extPdf, Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x02]))

    const svc = new FileTreeService(createPatchbayPaths(dataDir))
    const extPngRes = await svc.readExternalFile(extPng)
    expect(extPngRes.isExternal).toBe(true)
    expect(extPngRes.isBinary).toBe(true)
    expect(extPngRes.imagePreview?.dataUrl).toBe(
      `data:image/png;base64,${MINI_PNG_BYTES.toString('base64')}`
    )

    const extPdfRes = await svc.readExternalFile(extPdf)
    expect(extPdfRes.isExternal).toBe(true)
    expect(extPdfRes.isBinary).toBe(true)
    expect(extPdfRes.imagePreview).toBeUndefined()

    const storeModule = '../src/renderer/stores/workbenchStore'
    const { createWorkbenchStore } = await import(storeModule)
    const readExternalFile = vi.fn(async (href: string) =>
      href.endsWith('.png') ? extPngRes : extPdfRes
    )
    const store = createWorkbenchStore({
      listDirectory: async () => [],
      readProjectFile: vi.fn(),
      readExternalFile,
      getFileDiff: vi.fn(),
      getVcsKind: async () => 'none',
      getVcsStatus: async () => [],
      getVcsLog: async () => [],
      getVcsCommitDiff: async () => [],
      getVcsBlame: async () => [],
      listTerminals: async () => [],
      createTerminal: vi.fn(),
      closeTerminal: vi.fn()
    })

    store.getState().ensureProject('p1')

    // Previewable external image opens a workbench tab even when openTabWhenBinary is false
    await store.getState().openExternalFilePreview('p1', extPng, { openTabWhenBinary: false })
    expect(
      store
        .getState()
        .byProject['p1']?.tabs.some((t: { id: string }) => t.id === `preview:ext:${extPngRes.relPath}`)
    ).toBe(true)

    // Non-image external binary still skips opening a tab when openTabWhenBinary is false
    await store.getState().openExternalFilePreview('p1', extPdf, { openTabWhenBinary: false })
    expect(
      store
        .getState()
        .byProject['p1']?.tabs.some((t: { id: string }) => t.id === `preview:ext:${extPdfRes.relPath}`)
    ).toBe(false)
  })

  it('enforces preview cache byte budget in workbenchStore when opening multiple large images', async () => {
    const storeModule = '../src/renderer/stores/workbenchStore'
    const { createWorkbenchStore } = await import(storeModule)
    const bigDataUrl = `data:image/png;base64,${'A'.repeat(12 * 1024 * 1024)}`
    const readProjectFile = vi.fn(async (_pid: string, relPath: string) => ({
      relPath,
      absPath: `D:\\proj\\${relPath}`,
      content: '',
      encoding: 'binary' as const,
      lineEnding: 'LF' as const,
      isBinary: true,
      truncated: false,
      lineCount: 0,
      mtimeMs: Date.now(),
      imagePreview: {
        dataUrl: bigDataUrl,
        mimeType: 'image/png',
        bytes: 9 * 1024 * 1024,
        tooLarge: false,
        maxBytes: MAX_IMAGE_PREVIEW_BYTES,
        isSvg: false
      }
    }))
    const store = createWorkbenchStore({
      listDirectory: async () => [],
      readProjectFile,
      getFileDiff: vi.fn(),
      getVcsKind: async () => 'none',
      getVcsStatus: async () => [],
      getVcsLog: async () => [],
      getVcsCommitDiff: async () => [],
      getVcsBlame: async () => [],
      listTerminals: async () => [],
      createTerminal: vi.fn(),
      closeTerminal: vi.fn()
    })
    store.getState().ensureProject('p1')
    for (const name of ['a.png', 'b.png', 'c.png', 'd.png']) {
      await store.getState().openFilePreview('p1', name)
    }
    const cachedKeys = Object.keys(store.getState().byProject['p1']?.fileContentByPath ?? {})
    // 4 x 12MB = 48MB exceeds the 32MB preview byte budget, so older entries are evicted
    expect(cachedKeys).toContain('d.png')
    expect(cachedKeys.length).toBeLessThanOrEqual(2)
  })
})

describe('ImageFilePreview helpers and workbench wiring', () => {
  it('steps zoom levels within bounded range and formats MIME labels cleanly', async () => {
    const imgModPath = '../src/renderer/components/workbench/ImageFilePreview'
    const { stepImagePreviewZoom, formatImageFormatLabel } = await vi.importActual<{
      stepImagePreviewZoom: (current: 'fit' | number, direction: 'in' | 'out') => number
      formatImageFormatLabel: (mimeType: string) => string
    }>(imgModPath)

    expect(stepImagePreviewZoom('fit', 'in')).toBe(125)
    expect(stepImagePreviewZoom('fit', 'out')).toBe(75)
    expect(stepImagePreviewZoom(25, 'out')).toBe(25)
    expect(stepImagePreviewZoom(400, 'in')).toBe(400)
    expect(stepImagePreviewZoom(100, 'in')).toBe(125)
    expect(stepImagePreviewZoom(150, 'out')).toBe(125)

    expect(formatImageFormatLabel('image/png')).toBe('PNG')
    expect(formatImageFormatLabel('image/jpeg')).toBe('JPG')
    expect(formatImageFormatLabel('image/svg+xml')).toBe('SVG')
    expect(formatImageFormatLabel('image/x-icon')).toBe('ICO')
    expect(formatImageFormatLabel('image/webp')).toBe('WEBP')
  })

  it('wires ImageFilePreview into RightWorkbench and safe <img> SVG preview into ReadOnlyCodePreview', () => {
    const repoRoot = path.resolve(__dirname, '..')
    const rwSrc = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/components/RightWorkbench.tsx'),
      'utf8'
    )
    const previewSrc = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/components/workbench/ReadOnlyCodePreview.tsx'),
      'utf8'
    )
    const imgCompSrc = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/components/workbench/ImageFilePreview.tsx'),
      'utf8'
    )

    expect(rwSrc).toContain('file.imagePreview')
    expect(rwSrc).toContain('<ImageFilePreview')
    expect(previewSrc).toContain('<ImagePreviewCanvas')
    expect(previewSrc).toContain('aria-label="SVG 视图模式"')
    expect(imgCompSrc).not.toContain('dangerouslySetInnerHTML')
    expect(imgCompSrc).toContain('copyToClipboard')
    expect(imgCompSrc).not.toContain('navigator.clipboard')
    expect(imgCompSrc).toContain('passive: false')
  })
})
