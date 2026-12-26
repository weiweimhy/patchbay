import fs from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { HandoffFileContent, HandoffFileMeta } from '@shared/types'
import type { PatchbayPaths } from '../paths'

const MAX_HANDOFF_FILENAME_LENGTH = 128

/**
 * Validates that a handoff file name is a safe single-level Markdown filename
 * with zero path traversal or illegal Windows filesystem characters.
 */
export function assertSafeHandoffFileName(fileName: string): string {
  const cleaned = fileName.trim()
  if (!cleaned) {
    throw new Error('交接文件名不能为空')
  }
  if (cleaned.length > MAX_HANDOFF_FILENAME_LENGTH) {
    throw new Error(`交接文件名过长（最大 ${MAX_HANDOFF_FILENAME_LENGTH} 字符）：${cleaned}`)
  }
  if (
    cleaned.includes('/') ||
    cleaned.includes('\\') ||
    cleaned.includes('..') ||
    cleaned.includes('\0') ||
    /[<>:"|?*]/.test(cleaned) ||
    /[\x00-\x1f]/.test(cleaned)
  ) {
    throw new Error(`非法的交接文件名（禁止路径分隔符或非法字符）：${fileName}`)
  }
  if (cleaned.startsWith('.')) {
    throw new Error(`交接文件名不能以点号开头：${fileName}`)
  }
  if (!/\.md$/i.test(cleaned) || cleaned.length <= 3) {
    throw new Error(`交接文件必须使用 .md 后缀：${fileName}`)
  }
  if (path.basename(cleaned) !== cleaned) {
    throw new Error(`交接文件名必须为单层文件名：${fileName}`)
  }
  return cleaned
}

/**
 * Isolated storage for session handoff Markdown files under:
 *   %APPDATA%\patchbay\sessions\<sessionId>\handoff\
 * Shared by P2.1 WorkflowOrchestrator and P2.2 HandoffPackService.
 * Strictly obeys Invariant #1 (never writes into user business repositories).
 */
export class HandoffStore {
  constructor(private readonly paths: PatchbayPaths) {}

  private resolveSafePath(
    sessionId: string,
    fileName: string
  ): { handoffDir: string; fileName: string; filePath: string } {
    const safeName = assertSafeHandoffFileName(fileName)
    const handoffDir = path.resolve(this.paths.sessionHandoffDir(sessionId))
    const resolved = path.resolve(handoffDir, safeName)
    const dirWithSep = handoffDir.endsWith(path.sep) ? handoffDir : `${handoffDir}${path.sep}`
    if (!resolved.startsWith(dirWithSep)) {
      throw new Error(`检测到交接文件路径穿越，已拦截：${fileName}`)
    }
    return { handoffDir, fileName: safeName, filePath: resolved }
  }

  write(
    sessionId: string,
    fileName: string,
    content: string,
    opts?: { exclusive?: boolean }
  ): HandoffFileMeta {
    this.paths.ensureSessionDirs(sessionId)
    const { fileName: safeName, filePath } = this.resolveSafePath(sessionId, fileName)
    fs.writeFileSync(filePath, content, {
      encoding: 'utf8',
      ...(opts?.exclusive ? { flag: 'wx' } : {})
    })
    const stat = fs.statSync(filePath)
    return {
      sessionId,
      fileName: safeName,
      filePath,
      size: stat.size,
      updatedAt: Math.round(stat.mtimeMs)
    }
  }

  list(sessionId: string): HandoffFileMeta[] {
    const handoffDir = path.resolve(this.paths.sessionHandoffDir(sessionId))
    if (!fs.existsSync(handoffDir)) {
      return []
    }
    const entries = fs.readdirSync(handoffDir, { withFileTypes: true })
    const metas: HandoffFileMeta[] = []
    for (const entry of entries) {
      if (!entry.isFile()) continue
      if (!/\.md$/i.test(entry.name) || entry.name.startsWith('.')) continue
      const filePath = path.join(handoffDir, entry.name)
      try {
        const stat = fs.statSync(filePath)
        metas.push({
          sessionId,
          fileName: entry.name,
          filePath,
          size: stat.size,
          updatedAt: Math.round(stat.mtimeMs)
        })
      } catch {
        // Ignore transient vanished files
      }
    }
    metas.sort((a, b) => b.updatedAt - a.updatedAt || a.fileName.localeCompare(b.fileName))
    return metas
  }

  read(sessionId: string, fileName: string): HandoffFileContent {
    const { fileName: safeName, filePath } = this.resolveSafePath(sessionId, fileName)
    if (!fs.existsSync(filePath)) {
      throw new Error(`交接文件不存在：${safeName}`)
    }
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) {
      throw new Error(`目标交接路径不是有效文件：${safeName}`)
    }
    const content = fs.readFileSync(filePath, 'utf8')
    return {
      sessionId,
      fileName: safeName,
      filePath,
      size: stat.size,
      updatedAt: Math.round(stat.mtimeMs),
      content
    }
  }

  async readBoundedAsync(
    sessionId: string,
    fileName: string,
    maxBytes: number
  ): Promise<HandoffFileContent & { bytesTruncated: boolean }> {
    const { fileName: safeName, filePath } = this.resolveSafePath(sessionId, fileName)
    let fh: fs.promises.FileHandle | null = null
    try {
      fh = await fs.promises.open(filePath, 'r')
      const stat = await fh.stat()
      if (!stat.isFile()) {
        throw new Error(`目标交接路径不是有效文件：${safeName}`)
      }
      const limit = Math.max(1, Math.floor(maxBytes))
      const toRead = Math.min(stat.size, limit)
      const buf = Buffer.alloc(toRead)
      let offset = 0
      while (offset < toRead) {
        const { bytesRead } = await fh.read(buf, offset, toRead - offset, offset)
        if (bytesRead <= 0) break
        offset += bytesRead
      }
      const bytesTruncated = stat.size > offset
      const slice = buf.subarray(0, offset)
      const content = bytesTruncated ? new StringDecoder('utf8').write(slice) : slice.toString('utf8')
      return {
        sessionId,
        fileName: safeName,
        filePath,
        size: stat.size,
        updatedAt: Math.round(stat.mtimeMs),
        content,
        bytesTruncated
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new Error(`交接文件不存在：${safeName}`)
      }
      throw err
    } finally {
      await fh?.close().catch(() => {})
    }
  }

  exists(sessionId: string, fileName: string): boolean {
    try {
      const { filePath } = this.resolveSafePath(sessionId, fileName)
      return fs.existsSync(filePath) && fs.statSync(filePath).isFile()
    } catch {
      return false
    }
  }

  delete(sessionId: string, fileName: string): boolean {
    const { filePath } = this.resolveSafePath(sessionId, fileName)
    if (!fs.existsSync(filePath)) return false
    fs.unlinkSync(filePath)
    return true
  }
}
