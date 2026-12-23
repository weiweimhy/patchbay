import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FileTreeService } from '@core/files/FileTreeService'
import {
  computeSha256Hex,
  MAX_QUICK_EDIT_BYTES,
  UTF8_BOM_BYTES
} from '@core/files/QuickEditCodec'
import {
  QuickEditService,
  validateWriteRelPath,
  type QuickEditFileHandle
} from '@core/files/QuickEditService'
import { createPatchbayPaths } from '@core/paths'
import { PatchbayCore } from '@core/services/PatchbayCore'
import { WorkspaceFileLock } from '@core/utils/WorkspaceFileLock'
import type { WriteProjectFileInput } from '@shared/types'

const tempDirs: string[] = []
const readOnlyPaths: string[] = []
const cores: PatchbayCore[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@patchbay.local'], {
    cwd: repoDir,
    stdio: 'ignore'
  })
  execFileSync('git', ['config', 'user.name', 'Patchbay Test'], {
    cwd: repoDir,
    stdio: 'ignore'
  })
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Main Repo\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
}

afterEach(async () => {
  while (cores.length > 0) {
    await cores.pop()!.dispose()
  }
  while (readOnlyPaths.length > 0) {
    const p = readOnlyPaths.pop()!
    try {
      fs.chmodSync(p, 0o666)
    } catch {
      // Ignore cleanup errors on already-removed files
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // Best-effort temp cleanup
    }
  }
})

describe('P14.2 QuickEditService — lossless r+ in-place writes & encoding/EOL preservation', () => {
  it('writes UTF-8 LF, CRLF, UTF-8 BOM + CRLF, BOM-only, empty, shrink/grow, and SVG without creating repo temp files', async () => {
    const root = makeTempDir('pb-p142-roundtrip-')
    const lock = new WorkspaceFileLock()
    const svc = new QuickEditService({ fileLock: lock })

    // 1. UTF-8 LF grow & shrink (tests ftruncate)
    const lfPath = path.join(root, 'lf.txt')
    const lfInitial = Buffer.from('line1\nline2\nlong trailing line to be truncated\n', 'utf8')
    fs.writeFileSync(lfPath, lfInitial)
    const beforeEntries = fs.readdirSync(root).sort()

    const shrinkRes = await svc.writeFile(root, 'lf.txt', computeSha256Hex(lfInitial), 'short\n')
    expect(shrinkRes.ok).toBe(true)
    if (!shrinkRes.ok) throw new Error('expected ok')
    expect(shrinkRes.changed).toBe(true)
    expect(shrinkRes.file.encoding).toBe('utf-8')
    expect(shrinkRes.file.eolKind).toBe('LF')
    expect(shrinkRes.file.lineEnding).toBe('LF')
    expect(shrinkRes.file.content).toBe('short\n')
    expect(shrinkRes.file.editability).toEqual({ allowed: true })
    expect(fs.readFileSync(lfPath)).toEqual(Buffer.from('short\n', 'utf8'))
    expect(shrinkRes.file.sha256).toBe(computeSha256Hex(Buffer.from('short\n', 'utf8')))
    // Zero temp files left inside repo
    expect(fs.readdirSync(root).sort()).toEqual(beforeEntries)

    // Clear file completely to empty (0 bytes)
    const clearRes = await svc.writeFile(root, 'lf.txt', shrinkRes.file.sha256!, '')
    expect(clearRes.ok).toBe(true)
    if (!clearRes.ok) throw new Error('expected ok')
    expect(clearRes.changed).toBe(true)
    expect(fs.readFileSync(lfPath).length).toBe(0)
    expect(clearRes.file.eolKind).toBe('none')
    expect(clearRes.file.lineCount).toBe(0)

    // 2. UTF-8 CRLF preserves CRLF and does not auto-append trailing newline
    const crlfPath = path.join(root, 'crlf.txt')
    const crlfInitial = Buffer.from('a\r\nb', 'utf8')
    fs.writeFileSync(crlfPath, crlfInitial)
    const crlfRes = await svc.writeFile(root, 'crlf.txt', computeSha256Hex(crlfInitial), 'x\ny\nz')
    expect(crlfRes.ok).toBe(true)
    if (!crlfRes.ok) throw new Error('expected ok')
    expect(fs.readFileSync(crlfPath)).toEqual(Buffer.from('x\r\ny\r\nz', 'utf8'))
    expect(crlfRes.file.eolKind).toBe('CRLF')
    expect(crlfRes.file.lineEnding).toBe('CRLF')
    expect(crlfRes.file.encoding).toBe('utf-8')

    // 3. UTF-8 BOM + CRLF preserves single BOM (never duplicates) and CRLF
    const bomCrlfPath = path.join(root, 'bom-crlf.ts')
    const bomInitial = Buffer.concat([UTF8_BOM_BYTES, Buffer.from('const a = 1\r\nconst b = 2\r\n', 'utf8')])
    fs.writeFileSync(bomCrlfPath, bomInitial)
    const bomRes = await svc.writeFile(
      root,
      'bom-crlf.ts',
      computeSha256Hex(bomInitial),
      'const a = 42\nconst b = 99\n'
    )
    expect(bomRes.ok).toBe(true)
    if (!bomRes.ok) throw new Error('expected ok')
    const expectedBomBytes = Buffer.concat([
      UTF8_BOM_BYTES,
      Buffer.from('const a = 42\r\nconst b = 99\r\n', 'utf8')
    ])
    expect(fs.readFileSync(bomCrlfPath)).toEqual(expectedBomBytes)
    expect(bomRes.file.encoding).toBe('utf-8-bom')
    expect(bomRes.file.eolKind).toBe('CRLF')
    expect(bomRes.file.content).toBe('const a = 42\r\nconst b = 99\r\n')

    // 4. BOM-only file (eolKind: 'none') preserves single BOM and defaults new newlines to LF
    const bomOnlyPath = path.join(root, 'bom-only.txt')
    fs.writeFileSync(bomOnlyPath, UTF8_BOM_BYTES)
    const bomOnlyRes = await svc.writeFile(
      root,
      'bom-only.txt',
      computeSha256Hex(UTF8_BOM_BYTES),
      'hello\nworld'
    )
    expect(bomOnlyRes.ok).toBe(true)
    if (!bomOnlyRes.ok) throw new Error('expected ok')
    expect(fs.readFileSync(bomOnlyPath)).toEqual(
      Buffer.concat([UTF8_BOM_BYTES, Buffer.from('hello\nworld', 'utf8')])
    )
    expect(bomOnlyRes.file.encoding).toBe('utf-8-bom')
    expect(bomOnlyRes.file.eolKind).toBe('LF')

    // 5. SVG write returns updated imagePreview Base64 payload
    const svgPath = path.join(root, 'icon.svg')
    const svgInitial = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>', 'utf8')
    fs.writeFileSync(svgPath, svgInitial)
    const nextSvg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>'
    const svgRes = await svc.writeFile(root, 'icon.svg', computeSha256Hex(svgInitial), nextSvg)
    expect(svgRes.ok).toBe(true)
    if (!svgRes.ok) throw new Error('expected ok')
    expect(svgRes.file.imagePreview?.isSvg).toBe(true)
    expect(svgRes.file.imagePreview?.dataUrl).toBe(
      `data:image/svg+xml;base64,${Buffer.from(nextSvg, 'utf8').toString('base64')}`
    )
  })

  it('short-circuits with changed: false and zero write syscalls when encoded bytes are identical', async () => {
    const root = makeTempDir('pb-p142-noop-')
    const filePath = path.join(root, 'same.txt')
    const raw = Buffer.from('hello\r\nworld\r\n', 'utf8')
    fs.writeFileSync(filePath, raw)

    const writeSpy = vi.fn()
    const svc = new QuickEditService({
      fileLock: new WorkspaceFileLock(),
      fsOps: {
        open: async (targetPath, flags) => {
          const realFh = await fs.promises.open(targetPath, flags)
          return {
            stat: () => realFh.stat(),
            read: (b, o, l, p) => realFh.read(b, o, l, p),
            write: (b, o, l, p) => {
              writeSpy()
              return realFh.write(b, o, l, p)
            },
            truncate: (len) => realFh.truncate(len),
            datasync: () => realFh.datasync(),
            close: () => realFh.close()
          }
        }
      }
    })

    const res = await svc.writeFile(root, 'same.txt', computeSha256Hex(raw), 'hello\nworld\n')
    expect(res.ok).toBe(true)
    if (!res.ok) throw new Error('expected ok')
    expect(res.changed).toBe(false)
    expect(writeSpy).not.toHaveBeenCalled()
    expect(res.file.sha256).toBe(computeSha256Hex(raw))
  })
})

describe('P14.2 QuickEditService — strict path, sensitive file, symlink/junction, hardlink, read-only & content guards', () => {
  it('rejects traversal, absolute, UNC, device namespace, NTFS ADS, reserved device names, and sensitive paths', async () => {
    const root = makeTempDir('pb-p142-paths-')
    const svc = new QuickEditService({ fileLock: new WorkspaceFileLock() })
    const dummyHash = '0'.repeat(64)

    const deniedOutside = [
      '../outside.txt',
      'sub/../../outside.txt',
      './ok.txt',
      'a//b.txt',
      'dir/',
      '/etc/passwd',
      '\\Windows\\win.ini',
      'C:\\Windows\\win.ini',
      'C:relative.txt',
      '\\\\server\\share\\file.txt',
      '//server/share/file.txt',
      '\\\\?\\C:\\temp\\file.txt',
      '\\\\.\\PhysicalDrive0',
      'note.txt:stream',
      'note.txt::$DATA',
      'CON',
      'sub/NUL.txt',
      'COM1'
    ]

    for (const badPath of deniedOutside) {
      expect(validateWriteRelPath(root, badPath).ok, badPath).toBe(false)
      const res = await svc.writeFile(root, badPath, dummyHash, 'x')
      expect(res, badPath).toMatchObject({ ok: false, code: 'PATH_DENIED', reason: 'outside-project' })
    }

    const deniedSensitive = [
      '.git/config',
      '.git./config',
      '.svn/entries',
      '.env',
      '.env.local',
      '.env ',
      'nested/.env.production',
      '.ssh/id_rsa',
      'auth.json',
      'oauth_creds.json',
      'certs/server.pem',
      'private.key'
    ]
    for (const badSensitive of deniedSensitive) {
      const res = await svc.writeFile(root, badSensitive, dummyHash, 'x')
      expect(res, badSensitive).toMatchObject({ ok: false, code: 'PATH_DENIED', reason: 'sensitive' })
    }

    // Explicitly allowed .env.example inside normal directory
    const envExample = path.join(root, '.env.example')
    fs.writeFileSync(envExample, 'PORT=3000\n', 'utf8')
    const okEnv = await svc.writeFile(
      root,
      '.env.example',
      computeSha256Hex(Buffer.from('PORT=3000\n', 'utf8')),
      'PORT=4000\n'
    )
    expect(okEnv.ok).toBe(true)
    expect(fs.readFileSync(envExample, 'utf8')).toBe('PORT=4000\n')
  })

  it('never falls back to enclosing VCS root for writes even though FileTreeService.readFile allows reading it', async () => {
    const repoRoot = makeTempDir('pb-p142-enclosing-')
    initGitRepo(repoRoot)
    const subpkg = path.join(repoRoot, 'packages', 'subpkg')
    fs.mkdirSync(subpkg, { recursive: true })
    const paths = createPatchbayPaths(makeTempDir('pb-p142-enclosing-data-'))
    const tree = new FileTreeService(paths)

    // Reading parent README via enclosing VCS root succeeds (and reports outside-project editability)
    const readRes = await tree.readFile(subpkg, '../../README.md')
    expect(readRes.content).toContain('# Main Repo')
    expect(readRes.editability).toEqual({ allowed: false, reason: 'outside-project' })

    // Writing to ../../README.md is strictly denied
    const svc = new QuickEditService({ fileLock: new WorkspaceFileLock() })
    const writeRes = await svc.writeFile(
      subpkg,
      '../../README.md',
      readRes.sha256!,
      '# Hijacked\n'
    )
    expect(writeRes).toMatchObject({ ok: false, code: 'PATH_DENIED', reason: 'outside-project' })
    expect(fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8')).toBe('# Main Repo\n')
  })

  it('blocks missing files (never creates), directories, symlinks/junctions, hardlinks, and read-only files', async () => {
    const sandbox = makeTempDir('pb-p142-fsentry-')
    const root = path.join(sandbox, 'repo')
    const outsideDir = path.join(sandbox, 'outside')
    fs.mkdirSync(path.join(root, 'sub'), { recursive: true })
    fs.mkdirSync(outsideDir, { recursive: true })

    const svc = new QuickEditService({ fileLock: new WorkspaceFileLock() })
    const dummyHash = 'a'.repeat(64)

    // Missing file -> FILE_NOT_FOUND, must NOT be created
    const missingRes = await svc.writeFile(root, 'new-file.txt', dummyHash, 'hello')
    expect(missingRes).toMatchObject({ ok: false, code: 'FILE_NOT_FOUND' })
    expect(fs.existsSync(path.join(root, 'new-file.txt'))).toBe(false)

    // Directory target -> NOT_EDITABLE (not-regular-file)
    const dirRes = await svc.writeFile(root, 'sub', dummyHash, 'hello')
    expect(dirRes).toMatchObject({ ok: false, code: 'NOT_EDITABLE', reason: 'not-regular-file' })

    // Directory junction / symlink inside repo -> PATH_DENIED (symlink)
    const targetDir = path.join(root, 'real-dir')
    fs.mkdirSync(targetDir)
    const realFile = path.join(targetDir, 'note.txt')
    fs.writeFileSync(realFile, 'real\n', 'utf8')
    const linkDir = path.join(root, 'link-dir')
    fs.symlinkSync(targetDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')

    const junctionRes = await svc.writeFile(
      root,
      'link-dir/note.txt',
      computeSha256Hex(Buffer.from('real\n', 'utf8')),
      'mutated\n'
    )
    expect(junctionRes).toMatchObject({ ok: false, code: 'PATH_DENIED', reason: 'symlink' })
    expect(fs.readFileSync(realFile, 'utf8')).toBe('real\n')

    // Hardlink (nlink > 1) -> NOT_EDITABLE (hardlink)
    const hlSrc = path.join(root, 'hl-src.txt')
    const hlCopy = path.join(root, 'hl-copy.txt')
    fs.writeFileSync(hlSrc, 'shared\n', 'utf8')
    fs.linkSync(hlSrc, hlCopy)
    const hlRes = await svc.writeFile(
      root,
      'hl-copy.txt',
      computeSha256Hex(Buffer.from('shared\n', 'utf8')),
      'changed\n'
    )
    expect(hlRes).toMatchObject({ ok: false, code: 'NOT_EDITABLE', reason: 'hardlink' })
    expect(fs.readFileSync(hlSrc, 'utf8')).toBe('shared\n')

    // Read-only file -> PERMISSION_DENIED (read-only), must not chmod
    const roFile = path.join(root, 'readonly.txt')
    fs.writeFileSync(roFile, 'locked\n', 'utf8')
    fs.chmodSync(roFile, 0o444)
    readOnlyPaths.push(roFile)
    const roRes = await svc.writeFile(
      root,
      'readonly.txt',
      computeSha256Hex(Buffer.from('locked\n', 'utf8')),
      'unlocked\n'
    )
    expect(roRes).toMatchObject({ ok: false, code: 'PERMISSION_DENIED', reason: 'read-only' })
    expect(fs.readFileSync(roFile, 'utf8')).toBe('locked\n')
  })

  it('rejects binary, GB18030, mixed-eol, CR-only, invalid editor content, and > 1 MiB files/outputs', async () => {
    const root = makeTempDir('pb-p142-content-')
    const svc = new QuickEditService({ fileLock: new WorkspaceFileLock() })

    // Binary
    const binPath = path.join(root, 'bin.dat')
    const binBytes = Buffer.from([0x00, 0x01, 0x02, 0x03])
    fs.writeFileSync(binPath, binBytes)
    expect(await svc.writeFile(root, 'bin.dat', computeSha256Hex(binBytes), 'text')).toMatchObject({
      ok: false,
      code: 'NOT_EDITABLE',
      reason: 'binary'
    })

    // GB18030
    const gbPath = path.join(root, 'gb.txt')
    const gbBytes = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]) // "中文" in GB18030
    fs.writeFileSync(gbPath, gbBytes)
    expect(await svc.writeFile(root, 'gb.txt', computeSha256Hex(gbBytes), '中文')).toMatchObject({
      ok: false,
      code: 'NOT_EDITABLE',
      reason: 'unsupported-encoding'
    })

    // Mixed EOL
    const mixedPath = path.join(root, 'mixed.txt')
    const mixedBytes = Buffer.from('a\r\nb\nc\n', 'utf8')
    fs.writeFileSync(mixedPath, mixedBytes)
    expect(await svc.writeFile(root, 'mixed.txt', computeSha256Hex(mixedBytes), 'a\nb\nc\n')).toMatchObject({
      ok: false,
      code: 'NOT_EDITABLE',
      reason: 'mixed-eol'
    })

    // Invalid editor content (NUL, raw CR, lone surrogate)
    const okPath = path.join(root, 'ok.txt')
    const okBytes = Buffer.from('a\nb\n', 'utf8')
    fs.writeFileSync(okPath, okBytes)
    const okHash = computeSha256Hex(okBytes)
    expect(await svc.writeFile(root, 'ok.txt', okHash, 'bad\0nul')).toMatchObject({
      ok: false,
      code: 'INVALID_INPUT'
    })
    expect(await svc.writeFile(root, 'ok.txt', okHash, 'bad\rcr')).toMatchObject({
      ok: false,
      code: 'INVALID_INPUT'
    })
    expect(await svc.writeFile(root, 'ok.txt', okHash, 'bad\uD800surrogate')).toMatchObject({
      ok: false,
      code: 'INVALID_INPUT'
    })
    expect(await svc.writeFile(root, 'ok.txt', 'not-a-sha256', 'good')).toMatchObject({
      ok: false,
      code: 'INVALID_INPUT'
    })

    // Existing file > 1 MiB -> TOO_LARGE
    const hugePath = path.join(root, 'huge.txt')
    const hugeBytes = Buffer.alloc(MAX_QUICK_EDIT_BYTES + 1, 0x61)
    fs.writeFileSync(hugePath, hugeBytes)
    expect(await svc.writeFile(root, 'huge.txt', computeSha256Hex(hugeBytes), 'small')).toMatchObject({
      ok: false,
      code: 'TOO_LARGE',
      reason: 'too-large'
    })

    // Output expands > 1 MiB when restoring CRLF -> TOO_LARGE (disk untouched)
    const crlfExpandPath = path.join(root, 'crlf-expand.txt')
    const crlfExpandInit = Buffer.from('a\r\nb\r\n', 'utf8')
    fs.writeFileSync(crlfExpandPath, crlfExpandInit)
    // 600,000 LF newlines -> 1,200,000 bytes after CRLF restoration (> 1,048,576)
    const tooManyLines = '\n'.repeat(600_000)
    const expandRes = await svc.writeFile(
      root,
      'crlf-expand.txt',
      computeSha256Hex(crlfExpandInit),
      tooManyLines
    )
    expect(expandRes).toMatchObject({ ok: false, code: 'TOO_LARGE', reason: 'too-large' })
    expect(fs.readFileSync(crlfExpandPath)).toEqual(crlfExpandInit)
  })
})

describe('P14.2 Optimistic locking, shared WorkspaceFileLock cross-entry contention, and failure recovery', () => {
  it('rejects stale expectedSha256 with CONFLICT (and ignores any runtime force: true attempt)', async () => {
    const root = makeTempDir('pb-p142-conflict-')
    const filePath = path.join(root, 'app.ts')
    const v1 = Buffer.from('export const v = 1\n', 'utf8')
    const v2 = Buffer.from('export const v = 2\n', 'utf8')
    fs.writeFileSync(filePath, v1)
    const v1Hash = computeSha256Hex(v1)

    // External modification happens before user saves
    fs.writeFileSync(filePath, v2)

    const svc = new QuickEditService({ fileLock: new WorkspaceFileLock() })
    const res = await svc.writeFile(root, 'app.ts', v1Hash, 'export const v = 999\n')
    expect(res).toMatchObject({ ok: false, code: 'CONFLICT' })
    expect(fs.readFileSync(filePath)).toEqual(v2)

    // Even if a runtime caller tries passing force: true via PatchbayCore.writeProjectFile, it cannot bypass
    const core = new PatchbayCore({ dataRoot: makeTempDir('pb-p142-force-data-'), inMemoryDb: true })
    cores.push(core)
    const proj = core.createProject({ name: 'ForceTest', rootPath: root })
    const forcedInput = {
      projectId: proj.id,
      worktreePath: null,
      relPath: 'app.ts',
      expectedSha256: v1Hash,
      content: 'export const v = 999\n',
      force: true
    } as unknown as WriteProjectFileInput
    const forcedRes = await core.writeProjectFile(forcedInput)
    expect(forcedRes).toMatchObject({ ok: false, code: 'CONFLICT' })
    expect(fs.readFileSync(filePath)).toEqual(v2)
  })

  it('unifies WorkspaceFileLock keys across Windows case variants & subdirectory vs enclosing roots and serializes concurrent writes', async () => {
    const repoRoot = makeTempDir('pb-p142-lock-repo-')
    const subpkgRoot = path.join(repoRoot, 'packages', 'app')
    fs.mkdirSync(path.join(subpkgRoot, 'src'), { recursive: true })
    const filePath = path.join(subpkgRoot, 'src', 'App.ts')
    const initial = Buffer.from('export const n = 0\n', 'utf8')
    fs.writeFileSync(filePath, initial)

    const sharedLock = new WorkspaceFileLock()

    // Subdirectory root vs enclosing root produce identical canonical key
    const keyFromSubpkg = await sharedLock.fileKeyAsync(subpkgRoot, 'src/App.ts')
    const keyFromEnclosing = await sharedLock.fileKeyAsync(repoRoot, 'packages/app/src/App.ts')
    expect(keyFromSubpkg).toBe(keyFromEnclosing)

    if (process.platform === 'win32') {
      const keyUpper = await sharedLock.fileKeyAsync(repoRoot.toUpperCase(), 'PACKAGES\\APP\\SRC\\app.ts')
      expect(keyUpper).toBe(keyFromSubpkg)
    }

    // Serialize QuickEditService (via subpkgRoot) against another holder (via enclosing repoRoot + case variant)
    const svc = new QuickEditService({ fileLock: sharedLock })
    const order: string[] = []
    let releaseExternal!: () => void
    const externalGate = new Promise<void>((resolve) => {
      releaseExternal = resolve
    })

    const externalRel =
      process.platform === 'win32' ? 'PACKAGES\\APP\\SRC\\app.ts' : 'packages/app/src/App.ts'
    const externalTask = sharedLock.withFileLock(repoRoot, externalRel, async () => {
      order.push('external:enter')
      await externalGate
      fs.writeFileSync(filePath, 'export const n = 1\n', 'utf8')
      order.push('external:exit')
    })

    // Wait a tick so externalTask has acquired the lock
    await new Promise((r) => setTimeout(r, 20))
    expect(order).toEqual(['external:enter'])

    const quickEditPromise = svc
      .writeFile(subpkgRoot, 'src/App.ts', computeSha256Hex(initial), 'export const n = 2\n')
      .then((res) => {
        order.push(`quickEdit:${res.ok ? 'ok' : res.code}`)
        return res
      })

    await new Promise((r) => setTimeout(r, 20))
    // QuickEdit MUST still be blocked waiting on the shared lock
    expect(order).toEqual(['external:enter'])

    releaseExternal()
    const [, qeRes] = await Promise.all([externalTask, quickEditPromise])
    expect(order).toEqual(['external:enter', 'external:exit', 'quickEdit:CONFLICT'])
    expect(qeRes).toMatchObject({ ok: false, code: 'CONFLICT' })
    expect(fs.readFileSync(filePath, 'utf8')).toBe('export const n = 1\n')
  })

  it('rolls back cleanly to original bytes (WRITE_FAILED) on mid-write error, and reports WRITE_INDETERMINATE if rollback also fails', async () => {
    const root = makeTempDir('pb-p142-recovery-')
    const filePath = path.join(root, 'data.txt')
    const original = Buffer.from('original-content-1234567890\n', 'utf8')
    fs.writeFileSync(filePath, original)

    // Case 1: first write mutates partial bytes, second write throws, rollback succeeds -> WRITE_FAILED + disk restored
    let writeCall = 0
    const svcRecoverable = new QuickEditService({
      fileLock: new WorkspaceFileLock(),
      fsOps: {
        open: async (targetPath, flags) => {
          const realFh = await fs.promises.open(targetPath, flags)
          const wrapped: QuickEditFileHandle = {
            stat: () => realFh.stat(),
            read: (b, o, l, p) => realFh.read(b, o, l, p),
            write: async (b, o, l, p) => {
              writeCall += 1
              if (writeCall === 1) {
                // Simulate partial mutation of first 5 bytes
                return realFh.write(b, o, Math.min(5, l), p)
              }
              if (writeCall === 2) {
                throw Object.assign(new Error('Simulated disk ENOSPC'), { code: 'ENOSPC' })
              }
              // Subsequent calls are rollback writes: let them succeed
              return realFh.write(b, o, l, p)
            },
            truncate: (len) => realFh.truncate(len),
            datasync: () => realFh.datasync(),
            close: () => realFh.close()
          }
          return wrapped
        }
      }
    })

    const res1 = await svcRecoverable.writeFile(
      root,
      'data.txt',
      computeSha256Hex(original),
      'corrupted-new-content-that-fails-midway\n'
    )
    expect(res1).toMatchObject({ ok: false, code: 'WRITE_FAILED' })
    expect(fs.readFileSync(filePath)).toEqual(original)

    // Case 2: first write mutates bytes, datasync throws AND rollback write also throws -> WRITE_INDETERMINATE
    let failAllWritesAfterFirst = false
    const svcIndeterminate = new QuickEditService({
      fileLock: new WorkspaceFileLock(),
      fsOps: {
        open: async (targetPath, flags) => {
          const realFh = await fs.promises.open(targetPath, flags)
          const wrapped: QuickEditFileHandle = {
            stat: () => realFh.stat(),
            read: (b, o, l, p) => realFh.read(b, o, l, p),
            write: async (b, o, l, p) => {
              if (failAllWritesAfterFirst) {
                throw Object.assign(new Error('Device disconnected during rollback'), { code: 'EIO' })
              }
              failAllWritesAfterFirst = true
              return realFh.write(b, o, l, p)
            },
            truncate: (len) => realFh.truncate(len),
            datasync: async () => {
              throw Object.assign(new Error('Simulated EIO on datasync'), { code: 'EIO' })
            },
            close: () => realFh.close()
          }
          return wrapped
        }
      }
    })

    const res2 = await svcIndeterminate.writeFile(
      root,
      'data.txt',
      computeSha256Hex(original),
      'mutated-then-eio\n'
    )
    expect(res2).toMatchObject({ ok: false, code: 'WRITE_INDETERMINATE' })
  })

  it('wires PatchbayCore.writeProjectFile with shared fileLock, Git worktree isolation, and externally deleted worktree protection', async () => {
    const sandbox = makeTempDir('pb-p142-core-')
    const repoDir = path.join(sandbox, 'repo')
    const outsideDir = path.join(sandbox, 'outside')
    initGitRepo(repoDir)
    fs.mkdirSync(outsideDir, { recursive: true })
    fs.writeFileSync(path.join(outsideDir, 'README.md'), 'outside\n', 'utf8')

    const core = new PatchbayCore({ dataRoot: path.join(sandbox, 'data') })
    cores.push(core)

    // Verify PatchbayCore injects the exact same WorkspaceFileLock into quickEdit, diff, and vcs
    const coreLock = (core as unknown as { fileLock: WorkspaceFileLock }).fileLock
    const qeLock = (core.quickEdit as unknown as { fileLock: WorkspaceFileLock }).fileLock
    const diffLock = (core.diff as unknown as { fileLock: WorkspaceFileLock }).fileLock
    const vcsLock = (core.vcs as unknown as { fileLock: WorkspaceFileLock }).fileLock
    expect(qeLock).toBe(coreLock)
    expect(diffLock).toBe(coreLock)
    expect(vcsLock).toBe(coreLock)

    // Unknown project -> PROJECT_NOT_FOUND
    const missingProj = await core.writeProjectFile({
      projectId: 'non-existent',
      worktreePath: null,
      relPath: 'README.md',
      expectedSha256: '0'.repeat(64),
      content: 'hi'
    })
    expect(missingProj).toMatchObject({ ok: false, code: 'PROJECT_NOT_FOUND' })

    const project = core.createProject({ name: 'CoreQE', rootPath: repoDir })
    const wt = await core.createWorktree(project.id, { branch: 'feat/quick-edit-wt' })

    // Read & write inside registered worktree: main repo README must remain untouched!
    const wtRead = await core.readProjectFile(project.id, 'README.md', wt.path)
    expect(wtRead.sha256).toBeTruthy()
    expect(wtRead.editability).toEqual({ allowed: true })

    const wtWrite = await core.writeProjectFile({
      projectId: project.id,
      worktreePath: wt.path,
      relPath: 'README.md',
      expectedSha256: wtRead.sha256!,
      content: '# Worktree Updated\n'
    })
    expect(wtWrite.ok).toBe(true)
    if (!wtWrite.ok) throw new Error('expected wt write ok')
    expect(wtWrite.changed).toBe(true)
    const expectedWtDisk = wtRead.eolKind === 'CRLF' ? '# Worktree Updated\r\n' : '# Worktree Updated\n'
    expect(fs.readFileSync(path.join(wt.path, 'README.md'), 'utf8')).toBe(expectedWtDisk)
    expect(fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8')).toBe('# Main Repo\n')

    // Unregistered outside worktree path -> WORKTREE_UNAVAILABLE
    const badWt = await core.writeProjectFile({
      projectId: project.id,
      worktreePath: outsideDir,
      relPath: 'README.md',
      expectedSha256: computeSha256Hex(Buffer.from('outside\n', 'utf8')),
      content: 'hijack\n'
    })
    expect(badWt).toMatchObject({ ok: false, code: 'WORKTREE_UNAVAILABLE' })

    // Externally deleted worktree directory -> WORKTREE_UNAVAILABLE (must NOT write to main repo!)
    fs.rmSync(wt.path, { recursive: true, force: true })
    const deletedWtRes = await core.writeProjectFile({
      projectId: project.id,
      worktreePath: wt.path,
      relPath: 'README.md',
      expectedSha256: wtWrite.file.sha256!,
      content: '# Should Not Touch Main Repo\n'
    })
    expect(deletedWtRes).toMatchObject({ ok: false, code: 'WORKTREE_UNAVAILABLE' })
    expect(fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8')).toBe('# Main Repo\n')
  })
})
