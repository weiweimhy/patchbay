import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileTreeService } from '@core/files/FileTreeService'
import {
  analyzeQuickEditBuffer,
  computeSha256Hex,
  decodeTextBuffer,
  detectExactEolKind,
  encodeQuickEditContent,
  isQuickEditSensitiveRelPath,
  MAX_QUICK_EDIT_BYTES,
  normalizeContentToLf,
  UTF8_BOM_BYTES,
  validateQuickEditEditorContent
} from '@core/files/QuickEditCodec'
import { createPatchbayPaths } from '@core/paths'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    // Ensure any chmod 0o444 test files inside dir are writable before recursive deletion on Windows
    try {
      const stack = [dir]
      while (stack.length > 0) {
        const cur = stack.pop()!
        const entries = fs.readdirSync(cur, { withFileTypes: true })
        for (const entry of entries) {
          const full = path.join(cur, entry.name)
          if (entry.isSymbolicLink()) continue
          if (entry.isDirectory()) {
            stack.push(full)
          } else {
            try {
              fs.chmodSync(full, 0o666)
            } catch {
              // ignore
            }
          }
        }
      }
    } catch {
      // ignore
    }
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('P14.1 QuickEditCodec — exact EOL classification', () => {
  it('distinguishes none, LF, CRLF, CR, and mixed line endings accurately', () => {
    expect(detectExactEolKind('')).toBe('none')
    expect(detectExactEolKind('single line without newline')).toBe('none')

    expect(detectExactEolKind('a\nb')).toBe('LF')
    expect(detectExactEolKind('a\nb\n')).toBe('LF')
    expect(detectExactEolKind('\n')).toBe('LF')

    expect(detectExactEolKind('a\r\nb')).toBe('CRLF')
    expect(detectExactEolKind('a\r\nb\r\n')).toBe('CRLF')
    expect(detectExactEolKind('\r\n')).toBe('CRLF')

    expect(detectExactEolKind('a\rb')).toBe('CR')
    expect(detectExactEolKind('a\rb\r')).toBe('CR')
    expect(detectExactEolKind('trailing-cr\r')).toBe('CR')

    expect(detectExactEolKind('a\r\nb\nc')).toBe('mixed')
    expect(detectExactEolKind('a\nb\r\nc')).toBe('mixed')
    expect(detectExactEolKind('a\rb\nc')).toBe('mixed')
    expect(detectExactEolKind('a\r\nb\rc')).toBe('mixed')
    expect(detectExactEolKind('\r\r\n')).toBe('mixed')
    expect(detectExactEolKind('a\nb\r')).toBe('mixed')
  })
})

describe('P14.1 QuickEditCodec — UTF-8 / BOM / EOL lossless round-trip', () => {
  const roundTripCases: Array<{
    name: string
    raw: Buffer
    expectedEncoding: 'utf-8' | 'utf-8-bom'
    expectedHasBom: boolean
    expectedEol: 'LF' | 'CRLF' | 'none'
    expectedEditorContent: string
  }> = [
    {
      name: 'UTF-8 + LF with trailing newline',
      raw: Buffer.from('alpha\nbeta\n你好世界\n', 'utf8'),
      expectedEncoding: 'utf-8',
      expectedHasBom: false,
      expectedEol: 'LF',
      expectedEditorContent: 'alpha\nbeta\n你好世界\n'
    },
    {
      name: 'UTF-8 + LF without trailing newline',
      raw: Buffer.from('alpha\nbeta', 'utf8'),
      expectedEncoding: 'utf-8',
      expectedHasBom: false,
      expectedEol: 'LF',
      expectedEditorContent: 'alpha\nbeta'
    },
    {
      name: 'UTF-8 + CRLF with trailing newline',
      raw: Buffer.from('alpha\r\nbeta\r\n🚀𠮷\r\n', 'utf8'),
      expectedEncoding: 'utf-8',
      expectedHasBom: false,
      expectedEol: 'CRLF',
      expectedEditorContent: 'alpha\nbeta\n🚀𠮷\n'
    },
    {
      name: 'UTF-8 + CRLF without trailing newline',
      raw: Buffer.from('line1\r\nline2', 'utf8'),
      expectedEncoding: 'utf-8',
      expectedHasBom: false,
      expectedEol: 'CRLF',
      expectedEditorContent: 'line1\nline2'
    },
    {
      name: 'UTF-8 BOM + LF (single BOM preserved without duplication)',
      raw: Buffer.concat([UTF8_BOM_BYTES, Buffer.from('bom-lf\nsecond\n', 'utf8')]),
      expectedEncoding: 'utf-8-bom',
      expectedHasBom: true,
      expectedEol: 'LF',
      expectedEditorContent: 'bom-lf\nsecond\n'
    },
    {
      name: 'UTF-8 BOM + CRLF without trailing newline',
      raw: Buffer.concat([UTF8_BOM_BYTES, Buffer.from('bom-crlf\r\n中文行', 'utf8')]),
      expectedEncoding: 'utf-8-bom',
      expectedHasBom: true,
      expectedEol: 'CRLF',
      expectedEditorContent: 'bom-crlf\n中文行'
    },
    {
      name: 'empty file (0 bytes)',
      raw: Buffer.alloc(0),
      expectedEncoding: 'utf-8',
      expectedHasBom: false,
      expectedEol: 'none',
      expectedEditorContent: ''
    },
    {
      name: 'BOM-only file (3 bytes)',
      raw: Buffer.from([0xef, 0xbb, 0xbf]),
      expectedEncoding: 'utf-8-bom',
      expectedHasBom: true,
      expectedEol: 'none',
      expectedEditorContent: ''
    },
    {
      name: 'single-line file without trailing newline',
      raw: Buffer.from('only one line', 'utf8'),
      expectedEncoding: 'utf-8',
      expectedHasBom: false,
      expectedEol: 'none',
      expectedEditorContent: 'only one line'
    },
    {
      name: 'double UTF-8 BOM preserves inner U+FEFF losslessly',
      raw: Buffer.concat([UTF8_BOM_BYTES, UTF8_BOM_BYTES, Buffer.from('body\n', 'utf8')]),
      expectedEncoding: 'utf-8-bom',
      expectedHasBom: true,
      expectedEol: 'LF',
      expectedEditorContent: '\uFEFFbody\n'
    }
  ]

  for (const tc of roundTripCases) {
    it(`round-trips ${tc.name} byte-for-byte`, () => {
      const analyzed = analyzeQuickEditBuffer(tc.raw)
      expect(analyzed.isBinary).toBe(false)
      expect(analyzed.encoding).toBe(tc.expectedEncoding)
      expect(analyzed.hasBom).toBe(tc.expectedHasBom)
      expect(analyzed.eolKind).toBe(tc.expectedEol)
      expect(analyzed.sha256).toBe(sha256(tc.raw))
      expect(analyzed.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(analyzed.editorContent).toBe(tc.expectedEditorContent)
      expect(analyzed.contentEditability).toEqual({ allowed: true })

      const encoded = encodeQuickEditContent(analyzed.editorContent!, {
        hasBom: analyzed.hasBom,
        eolKind: analyzed.eolKind!
      })
      expect(encoded.ok).toBe(true)
      if (!encoded.ok) return
      expect(encoded.buffer.equals(tc.raw)).toBe(true)
      expect(encoded.sha256).toBe(analyzed.sha256)
      expect(encoded.encoding).toBe(tc.expectedEncoding)
      expect(encoded.eolKind).toBe(tc.expectedEol)
    })
  }

  it('defaults newly added newlines to LF on eolKind=none files and never forces trailing newline', () => {
    const bomOnly = encodeQuickEditContent('first\nsecond', {
      hasBom: true,
      eolKind: 'none'
    })
    expect(bomOnly.ok).toBe(true)
    if (!bomOnly.ok) return
    expect(
      bomOnly.buffer.equals(Buffer.concat([UTF8_BOM_BYTES, Buffer.from('first\nsecond', 'utf8')]))
    ).toBe(true)
    expect(bomOnly.eolKind).toBe('LF')
    expect(bomOnly.encoding).toBe('utf-8-bom')

    const noNewline = encodeQuickEditContent('still single line', {
      hasBom: false,
      eolKind: 'none'
    })
    expect(noNewline.ok).toBe(true)
    if (!noNewline.ok) return
    expect(noNewline.buffer.toString('utf8')).toBe('still single line')
    expect(noNewline.eolKind).toBe('none')
  })

  it('keeps single BOM when editing a UTF-8 BOM file and normalizes CRLF helper cleanly', () => {
    const raw = Buffer.concat([UTF8_BOM_BYTES, Buffer.from('old\r\nvalue', 'utf8')])
    const analyzed = analyzeQuickEditBuffer(raw)
    expect(normalizeContentToLf(analyzed.content)).toBe('old\nvalue')

    const encoded = encodeQuickEditContent('new\nvalue', {
      hasBom: analyzed.hasBom,
      eolKind: analyzed.eolKind!
    })
    expect(encoded.ok).toBe(true)
    if (!encoded.ok) return
    const expected = Buffer.concat([UTF8_BOM_BYTES, Buffer.from('new\r\nvalue', 'utf8')])
    expect(encoded.buffer.equals(expected)).toBe(true)
    // Verify BOM is not duplicated
    expect(encoded.buffer.subarray(0, 3).equals(UTF8_BOM_BYTES)).toBe(true)
    expect(encoded.buffer.subarray(3, 6).equals(UTF8_BOM_BYTES)).toBe(false)
  })
})

describe('P14.1 QuickEditCodec — size, encoding, EOL, truncation, and content validation gates', () => {
  it('enforces exact 1 MiB (1,048,576 bytes) input and encoded output limits', () => {
    const exactBuf = Buffer.alloc(MAX_QUICK_EDIT_BYTES, 0x61) // 'a' * 1 MiB
    const exactAnalysis = analyzeQuickEditBuffer(exactBuf)
    expect(exactAnalysis.contentEditability).toEqual({ allowed: true })
    expect(exactAnalysis.sha256).toBe(computeSha256Hex(exactBuf))

    const exactEncode = encodeQuickEditContent(exactAnalysis.editorContent!, {
      hasBom: false,
      eolKind: 'none'
    })
    expect(exactEncode.ok).toBe(true)

    // 1 MiB + 1 byte is rejected as too-large (not truncated)
    const overBuf = Buffer.alloc(MAX_QUICK_EDIT_BYTES + 1, 0x61)
    const overAnalysis = analyzeQuickEditBuffer(overBuf)
    expect(overAnalysis.contentEditability).toEqual({ allowed: false, reason: 'too-large' })
    expect(overAnalysis.sha256).toBe(computeSha256Hex(overBuf))
    expect(overAnalysis.eolKind).toBe('none')

    // BOM + body exact 1 MiB succeeds, +1 byte fails
    const exactBomBody = 'a'.repeat(MAX_QUICK_EDIT_BYTES - 3)
    expect(
      encodeQuickEditContent(exactBomBody, { hasBom: true, eolKind: 'none' }).ok
    ).toBe(true)
    const overBom = encodeQuickEditContent(`${exactBomBody}b`, {
      hasBom: true,
      eolKind: 'none'
    })
    expect(overBom).toMatchObject({
      ok: false,
      code: 'TOO_LARGE',
      reason: 'too-large',
      byteLength: MAX_QUICK_EDIT_BYTES + 1,
      maxBytes: MAX_QUICK_EDIT_BYTES
    })

    // CRLF expansion pushing LF content over 1 MiB is rejected on output gate
    const crlfPushContent = `${'a'.repeat(MAX_QUICK_EDIT_BYTES - 2)}\n\n` // LF length = 1 MiB, CRLF length = 1 MiB + 2
    const overCrlf = encodeQuickEditContent(crlfPushContent, {
      hasBom: false,
      eolKind: 'CRLF'
    })
    expect(overCrlf).toMatchObject({
      ok: false,
      code: 'TOO_LARGE',
      reason: 'too-large',
      byteLength: MAX_QUICK_EDIT_BYTES + 2,
      maxBytes: MAX_QUICK_EDIT_BYTES
    })
  })

  it('blocks mixed-eol, CR-only, GB18030, binary, and truncated buffers accurately', () => {
    const mixedBuf = Buffer.from('a\r\nb\nc', 'utf8')
    const mixed = analyzeQuickEditBuffer(mixedBuf)
    expect(mixed.eolKind).toBe('mixed')
    expect(mixed.sha256).toBe(sha256(mixedBuf))
    expect(mixed.contentEditability).toEqual({ allowed: false, reason: 'mixed-eol' })
    expect(encodeQuickEditContent('a\nb', { hasBom: false, eolKind: 'mixed' })).toMatchObject({
      ok: false,
      code: 'NOT_EDITABLE',
      reason: 'mixed-eol'
    })

    const crBuf = Buffer.from('a\rb\rc', 'utf8')
    const cr = analyzeQuickEditBuffer(crBuf)
    expect(cr.eolKind).toBe('CR')
    expect(cr.sha256).toBe(sha256(crBuf))
    expect(cr.contentEditability).toEqual({ allowed: false, reason: 'mixed-eol' })
    expect(encodeQuickEditContent('a\nb', { hasBom: false, eolKind: 'CR' })).toMatchObject({
      ok: false,
      code: 'NOT_EDITABLE',
      reason: 'mixed-eol'
    })

    // GB18030 ("你好\n")
    const gbBuf = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a])
    const gb = analyzeQuickEditBuffer(gbBuf)
    expect(gb.isBinary).toBe(false)
    expect(gb.encoding).toBe('gb18030')
    expect(gb.content).toBe('你好\n')
    expect(gb.eolKind).toBe('LF')
    expect(gb.sha256).toBe(sha256(gbBuf))
    expect(gb.contentEditability).toEqual({ allowed: false, reason: 'unsupported-encoding' })

    // Binary (NUL byte)
    const binBuf = Buffer.from([0x61, 0x00, 0x62])
    const bin = analyzeQuickEditBuffer(binBuf)
    expect(bin.isBinary).toBe(true)
    expect(bin.encoding).toBe('binary')
    expect(bin.sha256).toBeUndefined()
    expect(bin.eolKind).toBeUndefined()
    expect(bin.contentEditability).toEqual({ allowed: false, reason: 'binary' })

    // Truncated text omits sha256 and eolKind
    const trunc = analyzeQuickEditBuffer(Buffer.from('partial\ntext', 'utf8'), {
      truncated: true,
      fileSize: 3 * 1024 * 1024
    })
    expect(trunc.isBinary).toBe(false)
    expect(trunc.sha256).toBeUndefined()
    expect(trunc.eolKind).toBeUndefined()
    expect(trunc.contentEditability).toEqual({ allowed: false, reason: 'truncated' })
  })

  it('rejects NUL, unnormalized CR, and lone UTF-16 surrogates while accepting valid surrogate pairs', () => {
    expect(validateQuickEditEditorContent('hello\n🚀𠮷\nworld')).toEqual({ ok: true })

    expect(validateQuickEditEditorContent('a\0b')).toMatchObject({
      ok: false,
      code: 'INVALID_INPUT'
    })
    expect(validateQuickEditEditorContent('a\rb')).toMatchObject({
      ok: false,
      code: 'INVALID_INPUT'
    })
    expect(validateQuickEditEditorContent('a\r\nb')).toMatchObject({
      ok: false,
      code: 'INVALID_INPUT'
    })
    expect(validateQuickEditEditorContent('bad\uD800high')).toMatchObject({
      ok: false,
      code: 'INVALID_INPUT'
    })
    expect(validateQuickEditEditorContent('trailing\uD800')).toMatchObject({
      ok: false,
      code: 'INVALID_INPUT'
    })
    expect(validateQuickEditEditorContent('bad\uDC00low')).toMatchObject({
      ok: false,
      code: 'INVALID_INPUT'
    })

    expect(encodeQuickEditContent('a\r\nb', { hasBom: false, eolKind: 'CRLF' })).toMatchObject({
      ok: false,
      code: 'INVALID_INPUT'
    })
    expect(encodeQuickEditContent('x\uD800', { hasBom: false, eolKind: 'LF' })).toMatchObject({
      ok: false,
      code: 'INVALID_INPUT'
    })
  })

  it('keeps decodeTextBuffer backward-compatible on single BOM and BOM-only buffers', () => {
    expect(decodeTextBuffer(Buffer.concat([UTF8_BOM_BYTES, Buffer.from('abc', 'utf8')]))).toEqual({
      isBinary: false,
      encoding: 'utf-8-bom',
      content: 'abc'
    })
    expect(decodeTextBuffer(UTF8_BOM_BYTES)).toEqual({
      isBinary: false,
      encoding: 'utf-8-bom',
      content: ''
    })
  })
})

describe('P14.1 QuickEditCodec — sensitive path rules', () => {
  it('blocks VCS metadata, credentials, keys, ADS, and .env secrets while allowing .env templates', () => {
    const blocked = [
      '.git/config',
      '.git./config',
      '.svn/wc.db',
      '.env',
      '.env.local',
      '.env.production',
      '.ENV ',
      'config/.env.secret',
      '.ssh/config',
      'keys/id_rsa',
      'certs/server.pem',
      'certs/private.key',
      'auth.json',
      'oauth_creds.json',
      '.npmrc',
      'gh/hosts.yml',
      'notes.txt:ads',
      '.git/.env.example',
      '.ssh/.env.template'
    ]
    for (const rel of blocked) {
      expect(isQuickEditSensitiveRelPath(rel), `expected sensitive: ${rel}`).toBe(true)
    }

    const allowed = [
      'src/index.ts',
      'README.md',
      '.env.example',
      '.env.sample',
      '.env.template',
      'config/.env.example',
      'docs/notes.md'
    ]
    for (const rel of allowed) {
      expect(isQuickEditSensitiveRelPath(rel), `expected non-sensitive: ${rel}`).toBe(false)
    }
  })
})

describe('P14.1 FileTreeService — readFile & readExternalFile snapshot metadata and editability', () => {
  it('populates sha256, eolKind, and editability for editable UTF-8/BOM/empty/SVG/.env.example files', async () => {
    const root = makeTempDir('pb-p14-tree-')
    const paths = createPatchbayPaths(makeTempDir('pb-p14-appdata-'))
    const svc = new FileTreeService(paths)

    const lfBytes = Buffer.from('const x = 1\nconst y = 2\n', 'utf8')
    const crlfBomBytes = Buffer.concat([UTF8_BOM_BYTES, Buffer.from('a = 1\r\nb = 2', 'utf8')])
    const emptyBytes = Buffer.alloc(0)
    const bomOnlyBytes = Buffer.from([0xef, 0xbb, 0xbf])
    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>', 'utf8')
    const envExampleBytes = Buffer.from('API_URL=http://localhost\n', 'utf8')

    fs.writeFileSync(path.join(root, 'lf.ts'), lfBytes)
    fs.writeFileSync(path.join(root, 'crlf-bom.txt'), crlfBomBytes)
    fs.writeFileSync(path.join(root, 'empty.txt'), emptyBytes)
    fs.writeFileSync(path.join(root, 'bom-only.txt'), bomOnlyBytes)
    fs.writeFileSync(path.join(root, 'icon.svg'), svgBytes)
    fs.writeFileSync(path.join(root, '.env.example'), envExampleBytes)

    const lfRes = await svc.readFile(root, 'lf.ts')
    expect(lfRes.encoding).toBe('utf-8')
    expect(lfRes.lineEnding).toBe('LF')
    expect(lfRes.eolKind).toBe('LF')
    expect(lfRes.sha256).toBe(sha256(lfBytes))
    expect(lfRes.editability).toEqual({ allowed: true })

    const crlfBomRes = await svc.readFile(root, 'crlf-bom.txt')
    expect(crlfBomRes.encoding).toBe('utf-8-bom')
    expect(crlfBomRes.lineEnding).toBe('CRLF')
    expect(crlfBomRes.eolKind).toBe('CRLF')
    expect(crlfBomRes.sha256).toBe(sha256(crlfBomBytes))
    expect(crlfBomRes.editability).toEqual({ allowed: true })

    const emptyRes = await svc.readFile(root, 'empty.txt')
    expect(emptyRes.content).toBe('')
    expect(emptyRes.eolKind).toBe('none')
    expect(emptyRes.sha256).toBe(sha256(emptyBytes))
    expect(emptyRes.editability).toEqual({ allowed: true })

    const bomOnlyRes = await svc.readFile(root, 'bom-only.txt')
    expect(bomOnlyRes.encoding).toBe('utf-8-bom')
    expect(bomOnlyRes.content).toBe('')
    expect(bomOnlyRes.eolKind).toBe('none')
    expect(bomOnlyRes.sha256).toBe(sha256(bomOnlyBytes))
    expect(bomOnlyRes.editability).toEqual({ allowed: true })

    const svgRes = await svc.readFile(root, 'icon.svg')
    expect(svgRes.imagePreview?.isSvg).toBe(true)
    expect(svgRes.eolKind).toBe('none')
    expect(svgRes.sha256).toBe(sha256(svgBytes))
    expect(svgRes.editability).toEqual({ allowed: true })

    const envExRes = await svc.readFile(root, '.env.example')
    expect(envExRes.editability).toEqual({ allowed: true })
  })

  it('distinguishes 1 MiB editable, 1 MiB+1 too-large, >2 MiB truncated, mixed-eol, GB18030, and binary/raster', async () => {
    const root = makeTempDir('pb-p14-limits-')
    const paths = createPatchbayPaths(makeTempDir('pb-p14-appdata-'))
    const svc = new FileTreeService(paths)

    const exact1MiB = Buffer.alloc(MAX_QUICK_EDIT_BYTES, 0x78) // 'x'
    const over1MiB = Buffer.alloc(MAX_QUICK_EDIT_BYTES + 1, 0x78)
    const over2MiB = Buffer.alloc(2 * 1024 * 1024 + 1, 0x78)
    const mixedBytes = Buffer.from('a\r\nb\nc', 'utf8')
    const crBytes = Buffer.from('a\rb', 'utf8')
    const gbBytes = Buffer.from([0xc4, 0xe3, 0xba, 0xc3])
    const binBytes = Buffer.from([0x00, 0x01, 0x02, 0x03])
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
    ])

    fs.writeFileSync(path.join(root, 'exact-1m.txt'), exact1MiB)
    fs.writeFileSync(path.join(root, 'over-1m.txt'), over1MiB)
    fs.writeFileSync(path.join(root, 'over-2m.txt'), over2MiB)
    fs.writeFileSync(path.join(root, 'mixed.txt'), mixedBytes)
    fs.writeFileSync(path.join(root, 'cr.txt'), crBytes)
    fs.writeFileSync(path.join(root, 'gb.txt'), gbBytes)
    fs.writeFileSync(path.join(root, 'raw.bin'), binBytes)
    fs.writeFileSync(path.join(root, 'pic.png'), pngBytes)

    const r1 = await svc.readFile(root, 'exact-1m.txt')
    expect(r1.truncated).toBe(false)
    expect(r1.sha256).toBe(sha256(exact1MiB))
    expect(r1.eolKind).toBe('none')
    expect(r1.editability).toEqual({ allowed: true })

    const rOver1 = await svc.readFile(root, 'over-1m.txt')
    expect(rOver1.truncated).toBe(false)
    expect(rOver1.sha256).toBe(sha256(over1MiB))
    expect(rOver1.eolKind).toBe('none')
    expect(rOver1.editability).toEqual({ allowed: false, reason: 'too-large' })

    const rOver2 = await svc.readFile(root, 'over-2m.txt')
    expect(rOver2.truncated).toBe(true)
    expect(rOver2.sha256).toBeUndefined()
    expect(rOver2.eolKind).toBeUndefined()
    expect(rOver2.editability).toEqual({ allowed: false, reason: 'truncated' })

    const rMixed = await svc.readFile(root, 'mixed.txt')
    expect(rMixed.eolKind).toBe('mixed')
    expect(rMixed.sha256).toBe(sha256(mixedBytes))
    expect(rMixed.editability).toEqual({ allowed: false, reason: 'mixed-eol' })

    const rCr = await svc.readFile(root, 'cr.txt')
    expect(rCr.eolKind).toBe('CR')
    expect(rCr.editability).toEqual({ allowed: false, reason: 'mixed-eol' })

    const rGb = await svc.readFile(root, 'gb.txt')
    expect(rGb.encoding).toBe('gb18030')
    expect(rGb.sha256).toBe(sha256(gbBytes))
    expect(rGb.editability).toEqual({ allowed: false, reason: 'unsupported-encoding' })

    const rBin = await svc.readFile(root, 'raw.bin')
    expect(rBin.isBinary).toBe(true)
    expect(rBin.sha256).toBeUndefined()
    expect(rBin.eolKind).toBeUndefined()
    expect(rBin.editability).toEqual({ allowed: false, reason: 'binary' })

    const rPng = await svc.readFile(root, 'pic.png')
    expect(rPng.isBinary).toBe(true)
    expect(rPng.sha256).toBeUndefined()
    expect(rPng.eolKind).toBeUndefined()
    expect(rPng.editability).toEqual({ allowed: false, reason: 'binary' })
  })

  it('flags sensitive, symlink/junction, hardlink, read-only, outside-project, and external files', async () => {
    const repoRoot = makeTempDir('pb-p14-repo-')
    const projectRoot = path.join(repoRoot, 'subpkg')
    const outsideDir = makeTempDir('pb-p14-external-')
    const paths = createPatchbayPaths(makeTempDir('pb-p14-appdata-'))
    const svc = new FileTreeService(paths)

    // Create enclosing .git root + nested subdir project (without its own .git)
    const nestedSubpkgRoot = path.join(repoRoot, 'nested-subpkg')
    fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true })
    fs.mkdirSync(projectRoot, { recursive: true })
    fs.mkdirSync(nestedSubpkgRoot, { recursive: true })
    fs.writeFileSync(path.join(repoRoot, 'ROOT_README.md'), 'repo root doc\n', 'utf8')

    // Sensitive files inside projectRoot
    fs.mkdirSync(path.join(projectRoot, '.git'), { recursive: true })
    fs.writeFileSync(path.join(projectRoot, '.git', 'config'), '[core]\n', 'utf8')
    fs.writeFileSync(path.join(projectRoot, '.env'), 'SECRET=1\n', 'utf8')
    fs.writeFileSync(path.join(projectRoot, 'cert.pem'), '-----BEGIN-----\n', 'utf8')

    // Read-only file
    const roPath = path.join(projectRoot, 'readonly.txt')
    fs.writeFileSync(roPath, 'cannot edit\n', 'utf8')
    fs.chmodSync(roPath, 0o444)

    // Hardlink pair
    const hlOrig = path.join(projectRoot, 'hl-orig.txt')
    const hlCopy = path.join(projectRoot, 'hl-copy.txt')
    fs.writeFileSync(hlOrig, 'shared inode\n', 'utf8')
    fs.linkSync(hlOrig, hlCopy)

    // In-project directory junction / symlink
    const realDir = path.join(projectRoot, 'real-dir')
    const linkDir = path.join(projectRoot, 'link-dir')
    fs.mkdirSync(realDir, { recursive: true })
    fs.writeFileSync(path.join(realDir, 'note.txt'), 'via link\n', 'utf8')
    fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')

    // External file
    const externalFile = path.join(outsideDir, 'outside.txt')
    fs.writeFileSync(externalFile, 'external content\n', 'utf8')

    expect((await svc.readFile(projectRoot, '.env')).editability).toEqual({
      allowed: false,
      reason: 'sensitive'
    })
    expect((await svc.readFile(projectRoot, '.git/config')).editability).toEqual({
      allowed: false,
      reason: 'sensitive'
    })
    expect((await svc.readFile(projectRoot, 'cert.pem')).editability).toEqual({
      allowed: false,
      reason: 'sensitive'
    })
    expect((await svc.readFile(projectRoot, 'readonly.txt')).editability).toEqual({
      allowed: false,
      reason: 'read-only'
    })
    expect((await svc.readFile(projectRoot, 'hl-copy.txt')).editability).toEqual({
      allowed: false,
      reason: 'hardlink'
    })
    expect((await svc.readFile(projectRoot, 'link-dir/note.txt')).editability).toEqual({
      allowed: false,
      reason: 'symlink'
    })

    // Enclosing VCS root fallback is readable for preview but blocked from quick edit as outside-project
    const enclosingRes = await svc.readFile(nestedSubpkgRoot, '../ROOT_README.md')
    expect(enclosingRes.content).toBe('repo root doc\n')
    expect(enclosingRes.editability).toEqual({
      allowed: false,
      reason: 'outside-project'
    })

    // External file is readable for preview but blocked as external
    const extRes = await svc.readExternalFile(externalFile)
    expect(extRes.isExternal).toBe(true)
    expect(extRes.content).toBe('external content\n')
    expect(extRes.editability).toEqual({
      allowed: false,
      reason: 'external'
    })
  })
})
