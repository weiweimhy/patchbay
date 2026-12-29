import fs from 'node:fs'
import path from 'node:path'
import type {
  FileContentResult,
  FileEditBlockReason,
  FileImagePreview,
  Project,
  WriteProjectFileErrorCode,
  WriteProjectFileInput,
  WriteProjectFileResult
} from '@shared/types'
import { WorkspaceFileLock } from '../utils/WorkspaceFileLock'
import {
  detectLineEnding,
  escapesRoot,
  getPreviewableImageMimeType,
  MAX_SVG_IMAGE_PREVIEW_BYTES,
  normalizeRelPath
} from './FileTreeService'
import {
  analyzeQuickEditBuffer,
  encodeQuickEditContent,
  hasSensitiveAbsoluteDirSegment,
  isFileWritableForQuickEditAsync,
  isQuickEditSensitiveRelPath,
  MAX_QUICK_EDIT_BYTES,
  validateQuickEditEditorContent,
  type QuickEditBufferAnalysis
} from './QuickEditCodec'

const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const WINDOWS_RESERVED_DEVICE_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9'
])

export interface QuickEditFileHandle {
  stat(): Promise<fs.Stats>
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number | null
  ): Promise<{ bytesRead: number; buffer: Buffer }>
  write(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number | null
  ): Promise<{ bytesWritten: number; buffer: Buffer }>
  truncate(len?: number): Promise<void>
  datasync(): Promise<void>
  close(): Promise<void>
}

export interface QuickEditFsOps {
  stat(targetPath: string): Promise<fs.Stats>
  lstat(targetPath: string): Promise<fs.Stats>
  realpath(targetPath: string): Promise<string>
  open(targetPath: string, flags: string): Promise<QuickEditFileHandle>
  isWritable(absPath: string, st: fs.Stats): Promise<boolean>
}

export interface QuickEditProjectResolver {
  getProject(projectId: string): Project | null | undefined
  resolveProjectWorkRoot(project: Project, worktreePath?: string | null): Promise<string>
}

export interface QuickEditServiceOptions {
  /** Shared WorkspaceFileLock injected from PatchbayCore. */
  fileLock: WorkspaceFileLock
  /** Optional filesystem overrides for deterministic failure/recovery tests. */
  fsOps?: Partial<QuickEditFsOps>
}

const DEFAULT_FS_OPS: QuickEditFsOps = {
  stat: (targetPath) => fs.promises.stat(targetPath),
  lstat: (targetPath) => fs.promises.lstat(targetPath),
  realpath: (targetPath) => fs.promises.realpath(targetPath),
  open: (targetPath, flags) => fs.promises.open(targetPath, flags),
  isWritable: (absPath, st) => isFileWritableForQuickEditAsync(absPath, st)
}

function fail(
  code: WriteProjectFileErrorCode,
  message: string,
  reason?: FileEditBlockReason
): WriteProjectFileResult {
  return reason !== undefined ? { ok: false, code, reason, message } : { ok: false, code, message }
}

function getErrnoCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined
  const code = (err as NodeJS.ErrnoException).code
  return typeof code === 'string' ? code : undefined
}

function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isWindowsReservedDeviceSegment(seg: string): boolean {
  const cleaned = seg.replace(/[.\s]+$/g, '').toLowerCase()
  if (!cleaned) return false
  if (WINDOWS_RESERVED_DEVICE_NAMES.has(cleaned)) return true
  const base = cleaned.split('.')[0] ?? ''
  return WINDOWS_RESERVED_DEVICE_NAMES.has(base)
}

export type ValidatedWritePath =
  | { ok: true; normalizedRel: string; segments: string[]; absPath: string; resolvedRoot: string }
  | { ok: false; code: 'PATH_DENIED'; reason: 'outside-project' | 'sensitive'; message: string }

/**
 * Strictly validates a project-relative write target within `projectRoot`.
 * Never falls back to enclosing VCS roots; rejects absolute paths, `..`, `.`,
 * UNC / device namespaces, Windows drive letters, NTFS ADS (`:`), reserved device
 * names, and sensitive VCS / credential paths.
 */
export function validateWriteRelPath(projectRoot: string, rawRelPath: string): ValidatedWritePath {
  if (typeof rawRelPath !== 'string' || !rawRelPath.trim()) {
    return {
      ok: false,
      code: 'PATH_DENIED',
      reason: 'outside-project',
      message: '写入路径不能为空'
    }
  }
  if (CONTROL_CHAR_RE.test(rawRelPath)) {
    return {
      ok: false,
      code: 'PATH_DENIED',
      reason: 'outside-project',
      message: '写入路径包含非法控制字符'
    }
  }
  if (
    rawRelPath.startsWith('\\\\') ||
    rawRelPath.startsWith('//') ||
    rawRelPath.startsWith('/') ||
    rawRelPath.startsWith('\\') ||
    /^[a-z]:/i.test(rawRelPath) ||
    path.isAbsolute(rawRelPath) ||
    rawRelPath.includes(':')
  ) {
    return {
      ok: false,
      code: 'PATH_DENIED',
      reason: 'outside-project',
      message: '写入路径必须是项目根内的纯相对路径（禁止绝对路径、UNC、设备命名空间或 NTFS 流）'
    }
  }
  if (rawRelPath.endsWith('/') || rawRelPath.endsWith('\\')) {
    return {
      ok: false,
      code: 'PATH_DENIED',
      reason: 'outside-project',
      message: '写入路径不能指向目录'
    }
  }

  const segments = rawRelPath.split(/[/\\]/)
  if (segments.length === 0) {
    return {
      ok: false,
      code: 'PATH_DENIED',
      reason: 'outside-project',
      message: '写入路径无效'
    }
  }
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      return {
        ok: false,
        code: 'PATH_DENIED',
        reason: 'outside-project',
        message: '写入路径禁止包含空段、当前目录段或上级目录穿越 (..)'
      }
    }
    if (isWindowsReservedDeviceSegment(seg)) {
      return {
        ok: false,
        code: 'PATH_DENIED',
        reason: 'outside-project',
        message: `写入路径包含系统保留设备名：${seg}`
      }
    }
  }

  const normalizedRel = segments.join('/')
  const resolvedRoot = path.resolve(projectRoot)
  const absPath = path.resolve(resolvedRoot, normalizedRel)
  const lexicalRel = normalizeRelPath(path.relative(resolvedRoot, absPath))
  if (!lexicalRel || escapesRoot(lexicalRel)) {
    return {
      ok: false,
      code: 'PATH_DENIED',
      reason: 'outside-project',
      message: '写入路径超出项目根目录边界'
    }
  }

  if (isQuickEditSensitiveRelPath(normalizedRel)) {
    return {
      ok: false,
      code: 'PATH_DENIED',
      reason: 'sensitive',
      message: '安全策略禁止快速编辑敏感凭证或 VCS 元数据路径'
    }
  }

  return { ok: true, normalizedRel, segments, absPath, resolvedRoot }
}

async function readBoundedHandleBytes(
  fh: QuickEditFileHandle,
  maxBytes: number,
  hintSize?: number
): Promise<{ buf: Buffer; tooLarge: boolean }> {
  const limit = maxBytes + 1
  const chunks: Buffer[] = []
  let total = 0
  const chunkSize = Math.max(
    4096,
    Math.min(hintSize && hintSize > 0 ? hintSize + 1 : 64 * 1024, 256 * 1024)
  )
  while (total < limit) {
    const remaining = limit - total
    const allocLen = Math.min(chunkSize, remaining)
    const chunk = Buffer.allocUnsafe(allocLen)
    const { bytesRead } = await fh.read(chunk, 0, allocLen, total)
    if (bytesRead <= 0) break
    total += bytesRead
    if (total > maxBytes) {
      return { buf: Buffer.alloc(0), tooLarge: true }
    }
    chunks.push(bytesRead === allocLen ? chunk : chunk.subarray(0, bytesRead))
  }
  const buf =
    chunks.length === 0
      ? Buffer.alloc(0)
      : chunks.length === 1
        ? chunks[0]!
        : Buffer.concat(chunks, total)
  return { buf, tooLarge: false }
}

async function writeAllToHandle(
  fh: QuickEditFileHandle,
  data: Buffer,
  onMutated?: () => void
): Promise<void> {
  let written = 0
  while (written < data.length) {
    const { bytesWritten } = await fh.write(data, written, data.length - written, written)
    if (bytesWritten <= 0) {
      throw new Error('写入返回 0 字节，无法继续写回')
    }
    onMutated?.()
    written += bytesWritten
  }
}

async function tryRestoreOriginalBytes(
  fh: QuickEditFileHandle,
  originalBytes: Buffer
): Promise<boolean> {
  try {
    await writeAllToHandle(fh, originalBytes)
    await fh.truncate(originalBytes.length)
    await fh.datasync()
    const verify = await readBoundedHandleBytes(fh, Math.max(originalBytes.length, 1), originalBytes.length)
    return !verify.tooLarge && verify.buf.equals(originalBytes)
  } catch {
    return false
  }
}

function buildQuickEditFileContentResult(params: {
  absPath: string
  relPath: string
  rawBytes: Buffer
  stat: fs.Stats
  analyzed: QuickEditBufferAnalysis
}): FileContentResult {
  const { absPath, relPath, rawBytes, stat, analyzed } = params
  const content = analyzed.content
  const lineEnding = detectLineEnding(content)
  const lineCount = content.length === 0 ? 0 : content.split(/\r\n|\n/).length

  let imagePreview: FileImagePreview | undefined
  if (getPreviewableImageMimeType(absPath) === 'image/svg+xml') {
    imagePreview = {
      dataUrl:
        rawBytes.length > 0 ? `data:image/svg+xml;base64,${rawBytes.toString('base64')}` : null,
      mimeType: 'image/svg+xml',
      bytes: rawBytes.length,
      tooLarge: false,
      maxBytes: MAX_SVG_IMAGE_PREVIEW_BYTES,
      isSvg: true
    }
  }

  return {
    relPath,
    absPath,
    content,
    encoding: analyzed.encoding,
    lineEnding,
    isBinary: false,
    truncated: false,
    lineCount,
    mtimeMs: stat.mtimeMs,
    ...(analyzed.sha256 !== undefined ? { sha256: analyzed.sha256 } : {}),
    ...(analyzed.eolKind !== undefined ? { eolKind: analyzed.eolKind } : {}),
    editability: analyzed.contentEditability.allowed
      ? { allowed: true }
      : analyzed.contentEditability,
    ...(imagePreview ? { imagePreview } : {})
  }
}

function mapFsIoError(err: unknown, contextLabel: string): WriteProjectFileResult {
  const code = getErrnoCode(err)
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return fail('FILE_NOT_FOUND', `${contextLabel}：目标文件不存在`)
  }
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    return fail('PERMISSION_DENIED', `${contextLabel}：文件无写入权限或为只读`, 'read-only')
  }
  if (code === 'EBUSY' || code === 'ETXTBSY' || code === 'EMFILE' || code === 'ENFILE') {
    return fail('FILE_BUSY', `${contextLabel}：文件正被其他进程占用或句柄繁忙，请稍后重试`)
  }
  if (code === 'EISDIR') {
    return fail('NOT_EDITABLE', `${contextLabel}：目标是目录而非普通文件`, 'not-regular-file')
  }
  return fail('WRITE_FAILED', `${contextLabel}：${formatErrorMessage(err)}`)
}

/**
 * Safe in-place Quick Edit writer (P14.2).
 *
 * Security & concurrency invariants:
 * - Zero temporary files inside user repositories (`r+` in-place write + `truncate` + `datasync`).
 * - Shares `PatchbayCore`'s `WorkspaceFileLock` with DiffService & VcsService.
 * - Independent project-root containment (never falls back to enclosing VCS roots).
 * - Segment-by-segment `lstat` rejects symlinks/junctions, non-regular files, and hardlinks.
 * - Handle-level `fstat` identity check + full-byte `expectedSha256` optimistic lock (no `force` bypass).
 * - Lossless UTF-8 / UTF-8 BOM & LF / CRLF preservation with rollback / `WRITE_INDETERMINATE` reporting.
 */
export interface QuickEditFileSavedEvent {
  projectId: string
  worktreePath: string | null
  relPath: string
  sha256?: string
  mtimeMs: number
  sourceTag?: string
}

export class QuickEditService {
  private readonly fileLock: WorkspaceFileLock
  private readonly fsOps: QuickEditFsOps
  private readonly fileSavedListeners = new Set<(event: QuickEditFileSavedEvent) => void>()

  constructor(options: QuickEditServiceOptions) {
    this.fileLock = options.fileLock
    this.fsOps = { ...DEFAULT_FS_OPS, ...options.fsOps }
  }

  subscribeFileSaved(listener: (event: QuickEditFileSavedEvent) => void): () => void {
    this.fileSavedListeners.add(listener)
    return () => {
      this.fileSavedListeners.delete(listener)
    }
  }

  async writeProjectFile(
    input: WriteProjectFileInput,
    resolver: QuickEditProjectResolver,
    opts?: { sourceTag?: string }
  ): Promise<WriteProjectFileResult> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return fail('INVALID_INPUT', '写入参数无效')
    }
    if (typeof input.projectId !== 'string' || !input.projectId.trim()) {
      return fail('INVALID_INPUT', '缺少有效的项目 ID')
    }
    if (
      input.worktreePath !== null &&
      input.worktreePath !== undefined &&
      typeof input.worktreePath !== 'string'
    ) {
      return fail('INVALID_INPUT', 'worktreePath 参数类型无效')
    }
    if (typeof input.relPath !== 'string' || !input.relPath.trim()) {
      return fail('INVALID_INPUT', '缺少有效的文件相对路径')
    }
    if (typeof input.expectedSha256 !== 'string' || !SHA256_HEX_RE.test(input.expectedSha256)) {
      return fail('INVALID_INPUT', '缺少有效的 64 位十六进制 expectedSha256 摘要')
    }
    if (typeof input.content !== 'string') {
      return fail('INVALID_INPUT', '写入正文必须是字符串')
    }
    const contentCheck = validateQuickEditEditorContent(input.content)
    if (!contentCheck.ok) {
      return fail('INVALID_INPUT', contentCheck.message)
    }

    const project = resolver.getProject(input.projectId)
    if (!project) {
      return fail('PROJECT_NOT_FOUND', `项目不存在：${input.projectId}`)
    }

    const requestedWorktree =
      typeof input.worktreePath === 'string' && input.worktreePath.trim()
        ? input.worktreePath.trim()
        : null

    let effectiveRoot: string
    try {
      effectiveRoot = await resolver.resolveProjectWorkRoot(project, requestedWorktree)
    } catch (err) {
      return fail(
        'WORKTREE_UNAVAILABLE',
        `目标 Worktree 不可用或未注册：${formatErrorMessage(err)}`
      )
    }

    try {
      const rootStat = await this.fsOps.stat(effectiveRoot)
      if (!rootStat.isDirectory()) {
        return requestedWorktree
          ? fail('WORKTREE_UNAVAILABLE', '目标 Worktree 路径不是有效目录')
          : fail('FILE_NOT_FOUND', '项目根目录不是有效目录')
      }
    } catch {
      return requestedWorktree
        ? fail('WORKTREE_UNAVAILABLE', '目标 Worktree 目录不存在或已被外部删除')
        : fail('FILE_NOT_FOUND', '项目根目录不存在')
    }

    const result = await this.writeFile(
      effectiveRoot,
      input.relPath,
      input.expectedSha256,
      input.content
    )
    if (result.ok && result.changed && this.fileSavedListeners.size > 0) {
      const event: QuickEditFileSavedEvent = {
        projectId: input.projectId,
        worktreePath: requestedWorktree,
        relPath: result.file.relPath,
        ...(result.file.sha256 ? { sha256: result.file.sha256 } : {}),
        mtimeMs: result.file.mtimeMs,
        ...(opts?.sourceTag ? { sourceTag: opts.sourceTag } : {})
      }
      for (const listener of this.fileSavedListeners) {
        try {
          listener(event)
        } catch {
          // Never break save completion on listener failure
        }
      }
    }
    return result
  }

  async writeFile(
    projectRoot: string,
    relPath: string,
    expectedSha256: string,
    content: string
  ): Promise<WriteProjectFileResult> {
    if (typeof expectedSha256 !== 'string' || !SHA256_HEX_RE.test(expectedSha256)) {
      return fail('INVALID_INPUT', '缺少有效的 64 位十六进制 expectedSha256 摘要')
    }
    const contentCheck = validateQuickEditEditorContent(content)
    if (!contentCheck.ok) {
      return fail('INVALID_INPUT', contentCheck.message)
    }

    const validatedPath = validateWriteRelPath(projectRoot, relPath)
    if (!validatedPath.ok) {
      return fail(validatedPath.code, validatedPath.message, validatedPath.reason)
    }

    const { normalizedRel, segments, absPath, resolvedRoot } = validatedPath

    return this.fileLock.withFileLock(resolvedRoot, normalizedRel, async () => {
      // 1. Verify root exists & is a directory
      let rootStat: fs.Stats
      try {
        rootStat = await this.fsOps.stat(resolvedRoot)
      } catch (err) {
        return mapFsIoError(err, '项目根目录不可访问')
      }
      if (!rootStat.isDirectory()) {
        return fail('FILE_NOT_FOUND', '项目根目录不是有效目录')
      }

      // 2. Segment-by-segment lstat walk from resolvedRoot downwards (blocks symlink & junction)
      let cur = resolvedRoot
      let targetLstat: fs.Stats | null = null
      for (let i = 0; i < segments.length; i++) {
        cur = path.join(cur, segments[i]!)
        let lst: fs.Stats
        try {
          lst = await this.fsOps.lstat(cur)
        } catch (err) {
          return mapFsIoError(err, '无法访问目标路径')
        }
        if (lst.isSymbolicLink()) {
          return fail('PATH_DENIED', '安全策略禁止通过符号链接或联接点写入文件', 'symlink')
        }
        const isLast = i === segments.length - 1
        if (!isLast) {
          if (!lst.isDirectory()) {
            return fail('FILE_NOT_FOUND', '目标路径的父级不是目录')
          }
        } else {
          targetLstat = lst
        }
      }

      if (!targetLstat || !targetLstat.isFile()) {
        return fail('NOT_EDITABLE', '目标不是普通文件，不允许快速编辑', 'not-regular-file')
      }
      if (targetLstat.nlink > 1) {
        return fail('NOT_EDITABLE', '目标文件存在硬链接 (nlink > 1)，已拒绝原地覆写', 'hardlink')
      }

      // 3. Realpath containment & sensitive path double check
      try {
        const [realRoot, realTarget] = await Promise.all([
          this.fsOps.realpath(resolvedRoot),
          this.fsOps.realpath(absPath)
        ])
        const realRel = normalizeRelPath(path.relative(realRoot, realTarget))
        if (!realRel || escapesRoot(realRel)) {
          return fail('PATH_DENIED', '真实路径超出项目根目录边界', 'outside-project')
        }
        if (isQuickEditSensitiveRelPath(realRel) || hasSensitiveAbsoluteDirSegment(realTarget)) {
          return fail('PATH_DENIED', '安全策略禁止快速编辑敏感凭证或 VCS 元数据路径', 'sensitive')
        }
      } catch (err) {
        return mapFsIoError(err, '解析目标真实路径失败')
      }

      // 4. Read-only & size pre-checks (never chmod to force write)
      const writable = await this.fsOps.isWritable(absPath, targetLstat)
      if (!writable) {
        return fail('PERMISSION_DENIED', '文件为只读状态，不允许快速编辑写回', 'read-only')
      }
      if (targetLstat.size > MAX_QUICK_EDIT_BYTES) {
        return fail(
          'TOO_LARGE',
          `文件体积 (${targetLstat.size} 字节) 超出快速编辑上限 (${MAX_QUICK_EDIT_BYTES} 字节)`,
          'too-large'
        )
      }

      // 5. Open with 'r+' (never 'w' truncation!)
      let fh: QuickEditFileHandle
      try {
        fh = await this.fsOps.open(absPath, 'r+')
      } catch (err) {
        return mapFsIoError(err, '打开文件句柄失败')
      }

      let closed = false
      const closeHandle = async (): Promise<void> => {
        if (closed) return
        closed = true
        await fh.close()
      }

      try {
        // 6. Handle-level fstat & identity verification (closes pre-open TOCTOU swap)
        const fdStat = await fh.stat()
        if (!fdStat.isFile()) {
          return fail('NOT_EDITABLE', '打开的句柄不是普通文件', 'not-regular-file')
        }
        if (fdStat.nlink > 1) {
          return fail('NOT_EDITABLE', '目标文件存在硬链接 (nlink > 1)，已拒绝原地覆写', 'hardlink')
        }
        if ((fdStat.mode & 0o222) === 0) {
          return fail('PERMISSION_DENIED', '文件为只读状态，不允许快速编辑写回', 'read-only')
        }
        const devMismatch = targetLstat.dev !== fdStat.dev
        const inoMismatch =
          targetLstat.ino !== 0 && fdStat.ino !== 0 && targetLstat.ino !== fdStat.ino
        if (devMismatch || inoMismatch) {
          return fail('CONFLICT', '文件在打开前已被外部替换，请重新加载后重试')
        }

        const postOpenLstat = await this.fsOps.lstat(absPath).catch(() => null)
        if (!postOpenLstat) {
          return fail('CONFLICT', '文件在写入前已被删除或替换，请重新加载后重试')
        }
        if (postOpenLstat.isSymbolicLink()) {
          return fail('PATH_DENIED', '检测到符号链接或联接点替换，已拒绝写入', 'symlink')
        }
        if (
          postOpenLstat.dev !== fdStat.dev ||
          (postOpenLstat.ino !== 0 && fdStat.ino !== 0 && postOpenLstat.ino !== fdStat.ino)
        ) {
          return fail('CONFLICT', '文件在打开期间已被外部替换，请重新加载后重试')
        }

        if (fdStat.size > MAX_QUICK_EDIT_BYTES) {
          return fail(
            'TOO_LARGE',
            `文件体积 (${fdStat.size} 字节) 超出快速编辑上限 (${MAX_QUICK_EDIT_BYTES} 字节)`,
            'too-large'
          )
        }

        // 7. Read complete raw bytes through THIS SAME handle
        const readSnapshot = await readBoundedHandleBytes(fh, MAX_QUICK_EDIT_BYTES, fdStat.size)
        if (readSnapshot.tooLarge) {
          return fail(
            'TOO_LARGE',
            `文件体积超出快速编辑上限 (${MAX_QUICK_EDIT_BYTES} 字节)`,
            'too-large'
          )
        }
        const originalBytes = readSnapshot.buf

        // 8. Analyze content editability & check optimistic lock expectedSha256
        const analyzed = analyzeQuickEditBuffer(originalBytes, {
          truncated: false,
          fileSize: originalBytes.length,
          maxEditBytes: MAX_QUICK_EDIT_BYTES
        })
        if (!analyzed.contentEditability.allowed) {
          const reason = analyzed.contentEditability.reason
          if (reason === 'too-large') {
            return fail('TOO_LARGE', '文件体积超出快速编辑上限', 'too-large')
          }
          return fail('NOT_EDITABLE', `文件当前内容不支持快速编辑 (${reason})`, reason)
        }

        if (analyzed.sha256 !== expectedSha256) {
          return fail('CONFLICT', '磁盘文件已被外部修改，已拒绝覆盖（请保留或复制草稿后重新加载）')
        }

        // 9. Losslessly encode target bytes preserving original BOM & EOL
        const encoded = encodeQuickEditContent(content, {
          hasBom: analyzed.hasBom,
          eolKind: analyzed.eolKind!,
          maxBytes: MAX_QUICK_EDIT_BYTES
        })
        if (!encoded.ok) {
          if (encoded.code === 'TOO_LARGE') {
            return fail('TOO_LARGE', encoded.message, 'too-large')
          }
          if (encoded.code === 'NOT_EDITABLE') {
            return fail('NOT_EDITABLE', encoded.message, encoded.reason)
          }
          return fail('INVALID_INPUT', encoded.message)
        }

        // 10. Zero-write no-op short-circuit when bytes are identical
        const targetBytes = encoded.buffer
        if (targetBytes.equals(originalBytes)) {
          const file = buildQuickEditFileContentResult({
            absPath,
            relPath: normalizedRel,
            rawBytes: originalBytes,
            stat: fdStat,
            analyzed
          })
          await closeHandle()
          return { ok: true, file, changed: false }
        }

        // 11. Controlled in-place write + truncate + datasync + rollback on partial failure
        let mutated = false
        try {
          await writeAllToHandle(fh, targetBytes, () => {
            mutated = true
          })
          if (targetBytes.length < originalBytes.length) {
            mutated = true
            await fh.truncate(targetBytes.length)
          }
          await fh.datasync()
        } catch (writeErr) {
          if (!mutated) {
            // Even on the first write call, the OS may have partially mutated bytes before failing.
            // Verify disk bytes still equal originalBytes before skipping rollback.
            let stillOriginal = false
            try {
              const check = await readBoundedHandleBytes(
                fh,
                Math.max(originalBytes.length, targetBytes.length, 1),
                Math.max(originalBytes.length, targetBytes.length)
              )
              stillOriginal = !check.tooLarge && check.buf.equals(originalBytes)
            } catch {
              stillOriginal = false
            }
            if (stillOriginal) {
              return mapFsIoError(writeErr, '写入磁盘失败')
            }
          }
          const restored = await tryRestoreOriginalBytes(fh, originalBytes)
          if (restored) {
            return fail(
              'WRITE_FAILED',
              `写入中途失败并已回滚至原内容：${formatErrorMessage(writeErr)}`
            )
          }
          return fail(
            'WRITE_INDETERMINATE',
            `写入中途失败且自动恢复未能确认，请核验磁盘文件（草稿已保留）：${formatErrorMessage(writeErr)}`
          )
        }

        // 12. Re-read from handle to construct verified fresh FileContentResult
        let afterStat: fs.Stats
        let reread: { buf: Buffer; tooLarge: boolean }
        try {
          afterStat = await fh.stat()
          reread = await readBoundedHandleBytes(fh, MAX_QUICK_EDIT_BYTES, targetBytes.length)
        } catch (verifyErr) {
          return fail(
            'WRITE_INDETERMINATE',
            `写入后复读校验失败，请核验磁盘文件：${formatErrorMessage(verifyErr)}`
          )
        }
        if (reread.tooLarge || !reread.buf.equals(targetBytes)) {
          return fail(
            'WRITE_INDETERMINATE',
            '写入后复读字节与预期不一致（可能存在外部并发改写），请核验磁盘文件'
          )
        }

        const rereadAnalyzed = analyzeQuickEditBuffer(reread.buf, {
          truncated: false,
          fileSize: reread.buf.length,
          maxEditBytes: MAX_QUICK_EDIT_BYTES
        })
        const file = buildQuickEditFileContentResult({
          absPath,
          relPath: normalizedRel,
          rawBytes: reread.buf,
          stat: afterStat,
          analyzed: rereadAnalyzed
        })
        await closeHandle()
        return { ok: true, file, changed: true }
      } finally {
        if (!closed) {
          closed = true
          await fh.close().catch(() => {})
        }
      }
    })
  }
}
