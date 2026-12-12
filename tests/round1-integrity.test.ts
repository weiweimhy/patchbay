import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { applyHunkToBaseline, revertHunkOnDisk } from '../src/core/diff/hunkPatch'
import { escapeCsvCell } from '../src/core/analytics/UsageAnalyticsService'
import { normalizeGatewayBaseUrl, buildGatewayWsUrl } from '../src/shared/gatewayUrl'

import { PatchbayCore } from '@core/services/PatchbayCore'
import type { AgentAdapterCallbacks, IAgentAdapter } from '@core/adapters/types'
import { resolveTrustedExecutable } from '@core/utils/resolveExecutable'

const roots: string[] = []
const cores: PatchbayCore[] = []
function temp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-r1-'))
  roots.push(dir)
  return dir
}
function fixture() {
  const adapter = {
    engine: 'agy', ensureSession: vi.fn(async () => 'external'), sendPrompt: vi.fn<IAgentAdapter['sendPrompt']>(async () => {}),
    setMode: vi.fn<IAgentAdapter['setMode']>(async () => {}), abortTurn: vi.fn(async () => {}),
    closeSession: vi.fn<IAgentAdapter['closeSession']>(async () => {}), respondApproval: vi.fn(async () => {}),
    compactSession: vi.fn(async () => ({ method: 'mock' })), disposeAll: vi.fn(async () => {})
  } satisfies IAgentAdapter
  const core = new PatchbayCore({ dataRoot: temp(), adapters: { agy: adapter } })
  cores.push(core)
  const project = core.createProject({ rootPath: temp() })
  const session = core.createSession({ projectId: project.id, engine: 'agy', mode: 'read-only' })
  return { core, session, adapter, project, id: session.id }
}
function latch() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}
afterEach(async () => {
  for (const core of cores.splice(0)) await core.dispose()
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('Round 1 integrity boundaries', () => {
  it('R1-03 changes only selected mixed-EOL lines', () => {
    const base = 'old\r\nkeep\nlast\r\n'
    const disk = 'new\nkeep\nchanged\r\n'
    expect(applyHunkToBaseline(base, disk, 0)).toBe('new\nkeep\nlast\r\n')
    expect(revertHunkOnDisk(base, disk, 0)).toBe('old\r\nkeep\nchanged\r\n')
  })
  it('R1-10 refuses plaintext credentials outside loopback', () => {
    expect(() => normalizeGatewayBaseUrl('http://host.example')).toThrow(/HTTPS/i)
    expect(() => buildGatewayWsUrl('ws://host.example')).toThrow(/WSS/i)
  })
  it('R1-27 neutralizes formula text without changing numbers', () => {
    expect(escapeCsvCell('  =1')).toBe("'  =1")
    expect(escapeCsvCell('-1')).toBe("'-1")
    expect(escapeCsvCell(-1)).toBe('-1')
  })
})

it('R1-05 records unknown first changes in non-VCS projects as read-only, never using postimages', async () => {
  const { core, adapter, project, id } = fixture()
  adapter.sendPrompt.mockImplementation(async (_, cb) => {
    fs.writeFileSync(path.join(project.rootPath, 'created'), 'postimage')
    cb.onEvent(id, { type: 'turn.completed', turnId: '1', stopReason: 'complete' })
  })
  await core.sendPrompt({ sessionId: id, text: 'edit' })
  expect(await core.listSessionDiffs(id)).toContainEqual(expect.objectContaining({ relPath: 'created', hasBaseline: false }))
  expect(await core.getFileDiff(project.id, 'created', { source: 'session', sessionId: id })).toMatchObject({ baselineState: 'unavailable', canMutate: false })
})

it('R1-11 rejects a stopped startup and never calls the engine after mode acknowledgement', async () => {
  const { core, adapter, id } = fixture()
  const mode = latch()
  adapter.setMode.mockReturnValue(mode.promise)
  const pending = core.sendPrompt({ sessionId: id, text: 'delayed', mode: 'approve-edits' })
  await vi.waitFor(() => expect(adapter.setMode).toHaveBeenCalled())
  await core.abortTurn(id)
  mode.release()
  await pending
  expect(adapter.sendPrompt).not.toHaveBeenCalled()
  expect(core.repo.getSession(id)?.status).toBe('idle')
})

it('R1-12/R1-14 waits for close, fences new sessions and ignores late events after deletion', async () => {
  const { core, adapter, project, id } = fixture()
  let callbacks!: AgentAdapterCallbacks
  adapter.sendPrompt.mockImplementation(async (_, cb) => { callbacks = cb })
  await core.sendPrompt({ sessionId: id, text: 'history' })
  const file = core.paths.sessionMessagesPath(id)
  expect(fs.existsSync(file)).toBe(true)
  const closing = latch()
  adapter.closeSession.mockReturnValue(closing.promise)
  const deletion = core.deleteProject(project.id)
  await vi.waitFor(() => expect(adapter.closeSession).toHaveBeenCalledWith(id))
  expect(core.repo.getProject(project.id)).toBeTruthy()
  expect(() => core.createSession({ projectId: project.id, engine: 'agy' })).toThrow(/删除/)
  await expect(core.sendPrompt({ sessionId: id, text: 'late' })).rejects.toThrow(/删除/)
  closing.release()
  await deletion
  callbacks.onEvent(id, { type: 'turn.completed', turnId: 'late', stopReason: 'done' })
  expect(fs.existsSync(file)).toBe(false)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify([{ content: 'leftover' }]))
  expect(core.getSessionMessages(id)).toEqual([])
  expect(core.repo.getProject(project.id)).toBeFalsy()
})

it.each(['{', '{}'])('R1-13 preserves malformed/non-array history exactly (%s)', async raw => {
  const { core, id, adapter } = fixture()
  const file = core.paths.sessionMessagesPath(id)
  fs.writeFileSync(file, raw)
  await expect(core.sendPrompt({ sessionId: id, text: 'append' })).rejects.toThrow(/保留原文件/)
  expect(fs.readFileSync(file, 'utf8')).toBe(raw)
  expect(adapter.sendPrompt).not.toHaveBeenCalled()
})

it('R1-17 both acceptance paths reject attachments staged for a different session', async () => {
  const { core, project, id } = fixture()
  const other = core.createSession({ projectId: project.id, engine: 'agy' })
  const attachment = await core.stageImageAttachment({ sessionId: other.id, base64Data: 'YQ==', fileName: 'x.png', mimeType: 'image/png' })
  const input = { sessionId: id, text: 'wrong session', attachments: [attachment] }
  await expect(core.sendPrompt(input)).rejects.toThrow()
  await expect(core.startPromptAsync(input)).rejects.toThrow()
  expect(core.getSessionMessages(id)).toEqual([])
})

it('R1-23 preserves the highest surviving checkpoint when TTL leaves holes', () => {
  const { core, id, session } = fixture()
  const dir = core.paths.sessionCheckpointsDir(id)
  fs.writeFileSync(path.join(dir, 'ckpt-002.md'), 'prior')
  const result = core.autoCompact.writeCheckpoint({ session, messages: [], triggerReason: 'test' })
  expect(result.checkpointId).toBe('ckpt-003')
  expect(fs.readFileSync(path.join(dir, 'ckpt-002.md'), 'utf8')).toBe('prior')
})

it.skipIf(process.platform !== 'win32')('R1-08 rejects unmapped batch scripts and launches recognized npm shims directly', () => {
  const dir = temp()
  const wrapper = path.join(dir, 'example.cmd')
  fs.writeFileSync(wrapper, '@echo off')
  expect(() => resolveTrustedExecutable(wrapper)).toThrow(/批处理/)
  fs.writeFileSync(path.join(dir, 'node.exe'), '')
  fs.writeFileSync(path.join(dir, 'cli.js'), '')
  fs.writeFileSync(wrapper, '"%~dp0node.exe" "%~dp0cli.js" %*')
  expect(resolveTrustedExecutable(wrapper)).toEqual({ command: path.join(dir, 'node.exe'), argsPrefix: [path.join(dir, 'cli.js')], resolvedPath: wrapper })
  fs.writeFileSync(path.join(dir, 'example.exe'), '')
  expect(resolveTrustedExecutable(wrapper).command).toBe(path.join(dir, 'example.exe'))
})
