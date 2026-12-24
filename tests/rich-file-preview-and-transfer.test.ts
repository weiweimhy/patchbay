import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import WebSocket from 'ws'
import { afterEach, describe, expect, it } from 'vitest'
import { ZeroDepZipWriter } from '@core/diagnostics/ZeroDepZipWriter'

function createZipBuffer(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const writer = new ZeroDepZipWriter()
  for (const e of entries) {
    writer.addEntry(e.name, e.data)
  }
  return writer.build()
}
import { FileTreeService } from '@core/files/FileTreeService'
import { decodeTextBuffer } from '@core/files/QuickEditCodec'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import type { GatewayServerFrame } from '@shared/gateway'
import type { FileTransferTicketResult } from '@shared/types'

const tempDirs: string[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (cores.length > 0) {
    const c = cores.pop()!
    await c.dispose().catch(() => {})
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function httpRequestRaw(
  port: number,
  urlPath: string,
  opts?: { method?: string; headers?: Record<string, string>; body?: string }
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: urlPath,
        method: opts?.method ?? 'GET',
        headers: opts?.headers
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(c as Buffer))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks)
          })
        })
      }
    )
    req.on('error', reject)
    if (opts?.body) req.write(opts.body)
    req.end()
  })
}

async function openPairedWs(core: PatchbayCore, port: number) {
  const ticket = core.createPairingCode({ allowedKind: 'mobile' })
  const pairRes = await httpRequestRaw(port, '/api/pair/exchange', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: ticket.code, deviceName: 'Phone', deviceKind: 'mobile-pwa' })
  })
  expect(pairRes.status).toBe(200)
  const parsed = JSON.parse(pairRes.body.toString('utf8')) as { deviceId: string; token: string }
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
  const queue: GatewayServerFrame[] = []
  const waiters: Array<(f: GatewayServerFrame) => void> = []
  ws.on('message', (raw) => {
    const frame = JSON.parse(raw.toString()) as GatewayServerFrame
    const w = waiters.shift()
    if (w) w(frame)
    else queue.push(frame)
  })
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  const nextFrame = () =>
    queue.length > 0
      ? Promise.resolve(queue.shift()!)
      : new Promise<GatewayServerFrame>((resolve) => waiters.push(resolve))
  ws.send(JSON.stringify({ type: 'auth.hello', token: parsed.token, clientKind: 'mobile-pwa' }))
  const auth = await nextFrame()
  expect(auth.type).toBe('auth.ok')
  let seq = 0
  const rpc = async (method: string, args: unknown[] = []) => {
    const id = `r-${++seq}`
    ws.send(JSON.stringify({ type: 'rpc.req', id, method, args }))
    while (true) {
      const f = await nextFrame()
      if (f.type === 'rpc.res' && f.id === id) return f
    }
  }
  const close = () =>
    new Promise<void>((resolve) => {
      if (ws.readyState === WebSocket.CLOSED) return resolve()
      ws.once('close', () => resolve())
      ws.close()
    })
  return { deviceId: parsed.deviceId, rpc, close }
}

describe('Phase D + E + F: Built-in rich previews (UTF-16 / PDF / Media / ZIP / Office / Hex) & HTTP Range file transfer', () => {
  it('decodes UTF-16 LE/BE BOM text as read-only preview without altering shared decodeTextBuffer', async () => {
    const root = makeTempDir('pb-utf16-')
    const files = new FileTreeService(createPatchbayPaths(makeTempDir('pb-utf16-data-')))

    const text = '你好 Patchbay\r\nLine 2'
    const leBody = Buffer.from(text, 'utf16le')
    const leBuf = Buffer.concat([Buffer.from([0xff, 0xfe]), leBody])
    fs.writeFileSync(path.join(root, 'utf16le.txt'), leBuf)

    const beBody = Buffer.alloc(leBody.length)
    for (let i = 0; i < leBody.length; i += 2) {
      beBody[i] = leBody[i + 1]!
      beBody[i + 1] = leBody[i]!
    }
    const beBuf = Buffer.concat([Buffer.from([0xfe, 0xff]), beBody])
    fs.writeFileSync(path.join(root, 'utf16be.txt'), beBuf)

    // Shared Diff/QuickEdit decoder remains unchanged (treats NUL bytes as binary)
    expect(decodeTextBuffer(leBuf).isBinary).toBe(true)

    const resLe = await files.readFile(root, 'utf16le.txt')
    expect(resLe.isBinary).toBe(false)
    expect(resLe.encoding).toBe('utf-16le')
    expect(resLe.content).toBe(text)
    expect(resLe.editability).toEqual({ allowed: false, reason: 'unsupported-encoding' })

    const resBe = await files.readFile(root, 'utf16be.txt')
    expect(resBe.isBinary).toBe(false)
    expect(resBe.encoding).toBe('utf-16be')
    expect(resBe.content).toBe(text)
    expect(resBe.editability).toEqual({ allowed: false, reason: 'unsupported-encoding' })
  })

  it('produces built-in richPreview for PDF, audio, video, ZIP, DOCX, XLSX, PPTX, and unknown binary Hex', async () => {
    const root = makeTempDir('pb-rich-')
    const files = new FileTreeService(createPatchbayPaths(makeTempDir('pb-rich-data-')))

    // PDF
    fs.writeFileSync(path.join(root, 'spec.pdf'), Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n'))
    const pdfRes = await files.readFile(root, 'spec.pdf')
    expect(pdfRes.isBinary).toBe(true)
    expect(pdfRes.richPreview?.kind).toBe('pdf')
    expect(pdfRes.richPreview?.kind === 'pdf' && pdfRes.richPreview.dataUrl).toMatch(
      /^data:application\/pdf;base64,/
    )

    // Audio & Video
    fs.writeFileSync(path.join(root, 'clip.mp3'), Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]))
    const audioRes = await files.readFile(root, 'clip.mp3')
    expect(audioRes.richPreview?.kind).toBe('audio')

    fs.writeFileSync(path.join(root, 'demo.mp4'), Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]))
    const videoRes = await files.readFile(root, 'demo.mp4')
    expect(videoRes.richPreview?.kind).toBe('video')

    // ZIP
    const zipBuf = createZipBuffer([
      { name: 'docs/readme.txt', data: Buffer.from('hello zip', 'utf8') },
      { name: 'src/index.ts', data: Buffer.from('export const a = 1', 'utf8') }
    ])
    fs.writeFileSync(path.join(root, 'bundle.zip'), zipBuf)
    const zipRes = await files.readFile(root, 'bundle.zip')
    expect(zipRes.richPreview?.kind).toBe('archive')
    if (zipRes.richPreview?.kind === 'archive') {
      expect(zipRes.richPreview.totalEntries).toBe(2)
      expect(zipRes.richPreview.entries.map((e) => e.name)).toEqual(['docs/readme.txt', 'src/index.ts'])
    }

    // DOCX
    const docxBuf = createZipBuffer([
      {
        name: 'word/document.xml',
        data: Buffer.from(
          '<w:document><w:body><w:p><w:r><w:t>Hello &amp; 你好</w:t></w:r></w:p><w:p><w:r><w:t>Second line</w:t></w:r></w:p></w:body></w:document>',
          'utf8'
        )
      }
    ])
    fs.writeFileSync(path.join(root, 'report.docx'), docxBuf)
    const docxRes = await files.readFile(root, 'report.docx')
    expect(docxRes.richPreview?.kind).toBe('office')
    if (docxRes.richPreview?.kind === 'office') {
      expect(docxRes.richPreview.format).toBe('docx')
      expect(docxRes.richPreview.paragraphs).toEqual(['Hello & 你好', 'Second line'])
    }

    // XLSX
    const xlsxBuf = createZipBuffer([
      {
        name: 'xl/workbook.xml',
        data: Buffer.from('<workbook><sheets><sheet name="销售表" sheetId="1"/></sheets></workbook>', 'utf8')
      },
      {
        name: 'xl/sharedStrings.xml',
        data: Buffer.from('<sst><si><t>产品</t></si><si><t>Patchbay</t></si></sst>', 'utf8')
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        data: Buffer.from(
          '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>2026</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>99</v></c></row></sheetData></worksheet>',
          'utf8'
        )
      }
    ])
    fs.writeFileSync(path.join(root, 'data.xlsx'), xlsxBuf)
    const xlsxRes = await files.readFile(root, 'data.xlsx')
    expect(xlsxRes.richPreview?.kind).toBe('office')
    if (xlsxRes.richPreview?.kind === 'office') {
      expect(xlsxRes.richPreview.format).toBe('xlsx')
      expect(xlsxRes.richPreview.sheets?.[0]?.name).toBe('销售表')
      expect(xlsxRes.richPreview.sheets?.[0]?.rows).toEqual([
        ['产品', '2026'],
        ['Patchbay', '99']
      ])
    }

    // PPTX
    const pptxBuf = createZipBuffer([
      {
        name: 'ppt/slides/slide1.xml',
        data: Buffer.from('<p:sld><a:t>封面标题</a:t><a:t>副标题说明</a:t></p:sld>', 'utf8')
      }
    ])
    fs.writeFileSync(path.join(root, 'deck.pptx'), pptxBuf)
    const pptxRes = await files.readFile(root, 'deck.pptx')
    expect(pptxRes.richPreview?.kind).toBe('office')
    if (pptxRes.richPreview?.kind === 'office') {
      expect(pptxRes.richPreview.format).toBe('pptx')
      expect(pptxRes.richPreview.slides).toEqual([{ index: 1, texts: ['封面标题', '副标题说明'] }])
    }

    // Generic unknown binary -> Hex + ASCII dump
    fs.writeFileSync(path.join(root, 'firmware.bin'), Buffer.from([0x00, 0x41, 0x42, 0x43, 0xff, 0x00, 0x7e]))
    const binRes = await files.readFile(root, 'firmware.bin')
    expect(binRes.isBinary).toBe(true)
    expect(binRes.richPreview?.kind).toBe('binary-hex')
    if (binRes.richPreview?.kind === 'binary-hex') {
      expect(binRes.richPreview.inspectedBytes).toBe(7)
      expect(binRes.richPreview.hexLines[0]?.ascii).toContain('.ABC..~')
    }
  })

  it('blocks XML DTD/XXE and high-ratio Zip Bombs safely during OOXML parsing', async () => {
    const root = makeTempDir('pb-ooxml-sec-')
    const files = new FileTreeService(createPatchbayPaths(makeTempDir('pb-ooxml-sec-data-')))

    // DTD / XXE attempt
    const xxeDocx = createZipBuffer([
      {
        name: 'word/document.xml',
        data: Buffer.from(
          '<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><w:document><w:p><w:t>&xxe;</w:t></w:p></w:document>',
          'utf8'
        )
      }
    ])
    fs.writeFileSync(path.join(root, 'xxe.docx'), xxeDocx)
    const xxeRes = await files.readFile(root, 'xxe.docx')
    expect(xxeRes.richPreview?.kind).toBe('office')
    if (xxeRes.richPreview?.kind === 'office') {
      expect(xxeRes.richPreview.error).toContain('DTD')
    }

    // High compression ratio Zip Bomb (200 KB of zeros compresses to ~210 bytes -> ratio > 900x)
    const bombDocx = createZipBuffer([
      {
        name: 'word/document.xml',
        data: Buffer.alloc(200 * 1024, 0x41)
      }
    ])
    fs.writeFileSync(path.join(root, 'bomb.docx'), bombDocx)
    const bombRes = await files.readFile(root, 'bomb.docx')
    expect(bombRes.richPreview?.kind).toBe('office')
    if (bombRes.richPreview?.kind === 'office') {
      expect(bombRes.richPreview.error).toContain('压缩比')
    }
  })

  it('serves short-lived HTTP Range streams & single-use downloads, blocks sensitive files & HTML XSS, detects file mutation, and revokes on device revocation', async () => {
    const sandbox = makeTempDir('pb-transfer-')
    const repoDir = path.join(sandbox, 'repo')
    fs.mkdirSync(repoDir, { recursive: true })
    fs.writeFileSync(path.join(repoDir, 'video.mp4'), Buffer.from('0123456789ABCDEF', 'ascii'))
    fs.writeFileSync(path.join(repoDir, 'page.html'), '<script>alert(1)</script>', 'utf8')
    fs.writeFileSync(path.join(repoDir, '.env'), 'SECRET=1\n', 'utf8')

    const core = new PatchbayCore({ dataRoot: path.join(sandbox, 'data') })
    cores.push(core)
    const project = core.createProject({ name: 'TransferProj', rootPath: repoDir })
    const status = await core.gateway.start({ port: 0 })
    const port = status.port!
    const client = await openPairedWs(core, port)

    try {
      // 1. Sensitive file ticket is rejected
      const envTicket = await client.rpc('createFileTransferTicket', [
        { projectId: project.id, relPath: '.env', purpose: 'download' }
      ])
      expect(envTicket.ok).toBe(false)

      // 2. Single-use download ticket works once with attachment headers, then returns 404 on replay
      const dlRes = await client.rpc('createFileTransferTicket', [
        { projectId: project.id, relPath: 'video.mp4', purpose: 'download' }
      ])
      expect(dlRes.ok).toBe(true)
      const dlTicket = (dlRes.ok ? dlRes.data : null) as FileTransferTicketResult
      const httpDl1 = await httpRequestRaw(port, dlTicket.streamPath)
      expect(httpDl1.status).toBe(200)
      expect(httpDl1.body.toString('ascii')).toBe('0123456789ABCDEF')
      expect(httpDl1.headers['content-disposition']).toContain('attachment')
      expect(httpDl1.headers['cache-control']).toBe('private, no-store')
      expect(httpDl1.headers['x-content-type-options']).toBe('nosniff')

      const httpDl2 = await httpRequestRaw(port, dlTicket.streamPath)
      expect(httpDl2.status).toBe(404)

      // 3. Stream ticket supports HTTP 206 Range requests & 416 out-of-range
      const streamRes = await client.rpc('createFileTransferTicket', [
        { projectId: project.id, relPath: 'video.mp4', purpose: 'stream' }
      ])
      expect(streamRes.ok).toBe(true)
      const streamTicket = (streamRes.ok ? streamRes.data : null) as FileTransferTicketResult

      const rangeOk = await httpRequestRaw(port, streamTicket.streamPath, {
        headers: { Range: 'bytes=2-5' }
      })
      expect(rangeOk.status).toBe(206)
      expect(rangeOk.headers['content-type']).toBe('video/mp4')
      expect(rangeOk.headers['content-range']).toBe('bytes 2-5/16')
      expect(rangeOk.body.toString('ascii')).toBe('2345')

      const rangeBad = await httpRequestRaw(port, streamTicket.streamPath, {
        headers: { Range: 'bytes=100-200' }
      })
      expect(rangeBad.status).toBe(416)

      // 4. Non-whitelisted HTML requested as 'stream' is forced to attachment octet-stream (prevents same-origin XSS)
      const htmlRes = await client.rpc('createFileTransferTicket', [
        { projectId: project.id, relPath: 'page.html', purpose: 'stream' }
      ])
      expect(htmlRes.ok).toBe(true)
      const htmlTicket = (htmlRes.ok ? htmlRes.data : null) as FileTransferTicketResult
      const htmlHttp = await httpRequestRaw(port, htmlTicket.streamPath)
      expect(htmlHttp.status).toBe(200)
      expect(htmlHttp.headers['content-type']).toBe('application/octet-stream')
      expect(htmlHttp.headers['content-disposition']).toContain('attachment')

      // 5. Mutating disk file invalidates active ticket with 409 Conflict
      fs.writeFileSync(path.join(repoDir, 'video.mp4'), Buffer.from('MUTATED_CONTENT_LONGER', 'ascii'))
      const mutatedHttp = await httpRequestRaw(port, streamTicket.streamPath)
      expect(mutatedHttp.status).toBe(409)

      // 6. Revoking paired device immediately invalidates outstanding tickets
      const beforeRevoke = await client.rpc('createFileTransferTicket', [
        { projectId: project.id, relPath: 'video.mp4', purpose: 'download' }
      ])
      expect(beforeRevoke.ok).toBe(true)
      const revokeTicket = (beforeRevoke.ok ? beforeRevoke.data : null) as FileTransferTicketResult
      core.revokePairedDevice(client.deviceId)
      const afterRevoke = await httpRequestRaw(port, revokeTicket.streamPath)
      expect(afterRevoke.status).toBe(404)
    } finally {
      await client.close()
    }
  })
})
