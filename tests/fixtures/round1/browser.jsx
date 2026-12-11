import React from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { CodeMirrorDiffView } from '../../../src/renderer/components/CodeMirrorDiffView'
import { RightWorkbench } from '../../../src/renderer/components/RightWorkbench'
import { useWorkbenchStore as workbench } from '../../../src/renderer/stores/workbenchStore'
import { PromptComposer } from '../../../src/renderer/components/PromptComposer'
import { HomeStage } from '../../../src/renderer/components/HomeStage'
import { MobileChangesTab } from '../../../src/renderer/mobile/MobileChangesTab'
import { MobileChatTab } from '../../../src/renderer/mobile/MobileChatTab'
import { RemotePairingGate } from '../../../src/renderer/mobile/RemotePairingGate'
import { saveStoredMobileCredential } from '../../../src/renderer/mobile/mobileCredentials'
import { useWorkspaceStore as workspace } from '../../../src/renderer/stores/workspaceStore'
import { useChatStore as chat } from '../../../src/renderer/stores/chatStore'
import { useHandoffStore as handoff } from '../../../src/renderer/stores/handoffStore'
import { exchangePairingCode } from '../../../src/renderer/utils/remoteHostHelpers'
import { createDesktopGatewaySocket, pairDesktopGateway, setActiveTransport } from '../../../src/renderer/transport/ElectronIpcTransport'
import { WebSocketTransport } from '../../../src/renderer/transport/WebSocketTransport'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const check = (condition, message) => { if (!condition) throw new Error(message) }
async function until(predicate, hint) {
  for (let i = 0; i < 150; i++) {
    const value = predicate()
    if (value) return value
    await sleep(15)
  }
  throw new Error('Timed out: ' + hint)
}
const button = label => [...document.querySelectorAll('button')].find(
  b => b.textContent.includes(label) || (b.getAttribute('aria-label') || '').includes(label)
)
const root = createRoot(document.getElementById('root'), { onUncaughtError: error => console.error(error.message) })
const render = node => flushSync(() => root.render(node))

window.mountCompletionComposer = async home => {
  render(null)
  const project = { id: 'project', name: 'project', rootPath: '/project', vcsType: 'git' }
  setActiveTransport({
    searchProjectFiles: async () => home ? [] : [{ relPath: 'left-sidebar.ts' }],
    listEngineModels: async () => []
  }, 'local-ipc')
  function RunningComposer() {
    const [draft, setDraft] = React.useState('')
    const unexpected = () => { throw new Error('Esc submitted or interrupted a turn') }
    return <PromptComposer session={{ id: 'busy', engine: 'agy', mode: 'turbo' }}
      projectId={project.id} value={draft} onChange={setDraft} isSending
      attachments={[]} previewUrls={{}} history={[]} models={[]}
      onSend={unexpected} onAbort={unexpected} onEnqueue={unexpected} />
  }
  render(home ? <HomeStage activeProject={project} /> : <RunningComposer />)
  document.querySelector('.composer-textarea').focus()
}

window.waitForCompletion = home => until(() => {
  const list = document.querySelector('.composer-popup')
  return Boolean(
    home
      ? list?.textContent.includes('无匹配') || list?.textContent.includes('未找到可引用的项目文件')
      : list?.querySelector('[role="option"]')
  )
}, 'completion results')

window.checkDesktop = async ticket => {
  const device = await exchangePairingCode({ ...ticket, deviceName: 'Round 1 integration' }, pairDesktopGateway)
  const ws = new WebSocketTransport({ baseUrl: ticket.baseUrl, token: device.token, webSocketFactory: createDesktopGatewaySocket })
  try {
    const wsData = await ws.getWorkspace()
    check(wsData.projects[0].name === 'bridge-test', 'file-origin desktop bridge to actual gateway')
  } finally { ws.dispose() }
  const empty = { relPath: 'empty', baselineSource: 'session', baselineState: 'confirmed-new', baselineContent: '',
    diskContent: '', baselineExists: false, diskExists: true, canMutate: true, hunks: [], lineEnding: 'LF' }
  let accepted = false
  render(<CodeMirrorDiffView view={empty} relPath="empty" sessionId="one" onAcceptAll={async () => { accepted = true }} />)
  check(button('全部接受')?.disabled === false && button('全部回撤')?.disabled === false, 'empty file actions enabled: ' + document.body.textContent.slice(0,160))
  button('全部接受').click()
  check(accepted, 'accept empty file')

  const lines = Array.from({ length: 32 }, (_, index) => 'line ' + (index + 1))
  const hunks = [2, 25].map((line, index) => ({
    id: 'h' + index, index, oldStart: line, newStart: line, oldLines: 1, newLines: 1,
    removedLines: [lines[line - 1]], addedLines: ['changed ' + line]
  }))
  const disk = [...lines]
  for (const hunk of hunks) disk[hunk.newStart - 1] = hunk.addedLines[0]
  const files = ['review.txt', 'second.txt', 'image.bin'].map(relPath => ({ relPath, hasBaseline: true }))
  setActiveTransport({
    listDirectory: async () => [],
    subscribeSessionEvents: () => () => {},
    listSessionDiffs: async () => files,
    getFileDiff: async (_project, relPath) => ({
      ...empty, relPath, baselineState: 'snapshot', baselineContent: lines.join('\n'), baselineExists: true,
      diskContent: disk.join('\n'), hunks: relPath === 'image.bin' ? [] : hunks, isBinary: relPath === 'image.bin'
    })
  }, 'local-ipc')
  workspace.setState({ projects: [{ id: 'p', name: 'Review', vcsType: 'none' }], selectedProjectId: 'p',
    sessions: [{ id: 'one', projectId: 'p' }], activeSessionId: 'one' })
  await workbench.getState().openDiffTab('p', 'review.txt', { source: 'session', sessionId: 'one' })
  render(<RightWorkbench />)
  await until(() => document.querySelector('[aria-label="下一个会话变更文件"]'), 'session file switcher')
  return true
}

window.checkReviewLocation = async (file, block) => {
  await until(() => document.querySelector('.diff-toolbar-path')?.textContent === file &&
    (block === null
      ? document.activeElement.matches('.diff-view-root')
      : document.activeElement.matches('.cm-content') &&
        document.querySelector('.diff-hunk-chip.active .diff-hunk-chip-idx')?.textContent === '#' + block),
    file + ' at block ' + block)
}

window.openDiffFind = async () => {
  document.querySelector('[aria-label="文件内查找"]').click()
  await until(() => document.activeElement.matches('[role="searchbox"]'), 'Diff search focus')
}

window.checkMobile = async () => {
  const ids = ['one', 'two']
  const projects = ids.map(id => ({ id, name: id, vcsType: 'git' }))
  const sessions = ids.map(id => ({ id, title: id, engine: 'agy', mode: 'read-only', projectId: id }))
  workspace.setState({ projects, sessions, activeSessionId: 'one', selectedProjectId: 'one' })
  let finishOld, finishPaste, finishBootstrap
  const logs = [], links = [], sizes = []
  const transport = {
    getSessionMessages: async () => ['checkpoint', 'assistant'].map(role => ({
      role, id: role, content: '[file](docs/readme.md)', createdAt: 1
    })),
    getSessionRuntime: async () => ({ models: [], pendingApprovals: [] }),
    getSessionUsageSummary: async () => ({}),
    resolveWorkspaceLink: async (id, href) => { links.push([id, href]); return { isWorkspaceFile: true, relPath: href } },
    stageImageAttachment: () => new Promise(resolve => { finishPaste = resolve }),
    listSessionDiffs: async () => [{ relPath: 'large', status: 'modified', hunkCount: 0 }],
    getVcsStatus: async () => [],
    getVcsLog: async id => {
      logs.push(id)
      if (id === 'one') return new Promise(resolve => { finishOld = resolve })
      if (logs.filter(x => x === id).length === 1) throw new Error('log error')
      return [{ rev: 'fresh', shortRev: 'fresh', message: 'fresh log', date: 'today', author: 'a' }]
    },
    getFileDiff: async (_id, relPath, opts) => {
      sizes.push(opts.maxFullBytes)
      return { relPath, hunks: [], baselineContent: '', diskContent: opts.maxFullBytes ? '' : 'full',
        contentOmitted: !!opts.maxFullBytes, diskBytes: 250000 }
    },
    getWorkspace: () => new Promise(resolve => { finishBootstrap = resolve }),
    getSettings: async () => ({}), probeEnvironment: async () => ({})
  }
  setActiveTransport(transport, 'remote-ws')
  render(<MobileChatTab />)
  await until(() => document.querySelectorAll('.md-body a').length === 2, 'history')
  chat.setState({ streamingBySession: { one: { text: '[web](https://example.com)', toolCalls: [], warnings: [] } } })
  await until(() => document.querySelectorAll('.md-body a').length === 3, 'stream')
  let opened
  window.open = (...args) => { opened = args }
  for (const anchor of document.querySelectorAll('.md-body a')) anchor.click()
  await until(() => document.querySelector('[role=status]')?.textContent.includes('docs/readme.md'), 'file location')
  check(links.length === 2 && links.every(([id]) => id === 'one'), 'all file links intercepted')
  check(opened?.[0] === 'https://example.com' && opened[2] === 'noopener,noreferrer', 'safe external link')
  const input = document.querySelector('textarea')
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'draft-one')
  input.dispatchEvent(new Event('input', { bubbles: true }))
  const data = new DataTransfer()
  data.items.add(new File(['image'], 'paste.png', { type: 'image/png' }))
  input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData: data }))
  await until(() => finishPaste, 'image staging')
  flushSync(() => workspace.setState({ activeSessionId: 'two' }))
  finishPaste({ id: 'img', fileName: 'paste.png' })
  await sleep(30)
  check(!button('paste.png') && input.value === '', 'draft/attachment cannot cross sessions')
  flushSync(() => workspace.setState({ activeSessionId: 'one' }))
  check(button('paste.png') && input.value === 'draft-one', 'draft/attachment preserved for original session')

  render(<MobileChangesTab />)
  const file = await until(() => button('large'), 'file summary')
  file.click()
  ;(await until(() => button('展开完整内容'), 'expand')).click()
  await until(() => sizes.length === 2, 'full diff request')
  check(sizes[0] === 204800 && sizes[1] === undefined, 'summary first, full content by explicit request')
  button('提交历史').click()
  await until(() => finishOld, 'old project log')
  workspace.getState().selectProject('two')
  await until(() => button('重试'), 'failed log')
  finishOld([{ rev: 'late', shortRev: 'late', author: 'old', message: 'obsolete', date: 'old' }])
  await sleep(80)
  check(logs.length === 2 && !document.body.textContent.includes('obsolete'), 'late log ignored; no retry loop')
  button('重试').click()
  await until(() => document.body.textContent.includes('fresh log'), 'explicit retry')

  const stale = workspace.getState().bootstrap()
  workspace.getState().reset()
  finishBootstrap({ projects, sessions })
  await stale
  check(workspace.getState().projects.length === 0, 'ignore stale bootstrap after reset')
  workspace.setState({ selectedProjectId: 'foreign', activeSessionId: 'foreign' })
  const fresh = workspace.getState().bootstrap()
  finishBootstrap({ projects, sessions })
  await fresh
  check(workspace.getState().selectedProjectId === 'one' && !workspace.getState().activeSessionId, 'bootstrap validates ownership')

  handoff.setState({ handoffsBySession: { one: [{ sessionId: 'one', fileName: 'h.md', filePath: '/tmp/h.md', size: 1, updatedAt: 1 }] } })
  return true
}

window.checkSignOut = async credential => {
  saveStoredMobileCredential(credential)
  render(<RemotePairingGate>{({ onSignOut }) => <button onClick={onSignOut}>test logout</button>}</RemotePairingGate>)
  ;(await until(() => button('test logout'), 'mobile gateway authentication')).click()
  await until(() => !button('test logout'), 'teardown')
  check(!workspace.getState().projects.length && !Object.keys(chat.getState().messagesBySession).length &&
    !Object.keys(handoff.getState().handoffsBySession).length, 'logout clears business stores')
}
