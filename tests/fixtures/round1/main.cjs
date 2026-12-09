const { app, BrowserWindow } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const { once } = require('node:events')

app.setPath('userData', path.join(__dirname, 'profile'))
app.disableHardwareAcceleration()

async function checkDiffKeyboard(contents) {
  const evaluate = script => contents.executeJavaScript(script)
  const debuggerApi = contents.debugger
  debuggerApi.attach()
  try {
    async function key(key, code, { shift, ctrl } = {}) {
      const params = { key, code: key, windowsVirtualKeyCode: code, modifiers: (shift ? 8 : 0) | (ctrl ? 2 : 0) }
      await debuggerApi.sendCommand('Input.dispatchKeyEvent', { ...params, type: 'rawKeyDown' })
      await debuggerApi.sendCommand('Input.dispatchKeyEvent', { ...params, type: 'keyUp' })
    }
    const point = await evaluate(`(() => {
      const { left, top } = document.querySelector('.cm-line').getBoundingClientRect()
      return { x: left + 5, y: top + 5 }
    })()`)
    for (const type of ['mousePressed', 'mouseReleased']) {
      await debuggerApi.sendCommand('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
    }
    for (const [shift, expected] of [[false, 1], [false, 2], [false, 1], [true, 2]]) {
      await key('Tab', 9, { shift })
      const chip = await evaluate("document.querySelector('.diff-hunk-chip.active .diff-hunk-chip-idx')?.textContent")
      if (chip !== '#' + expected) throw new Error('Diff Tab: expected #' + expected + ', got ' + chip)
    }
    await key('PageDown', 34, { ctrl: true })
    await evaluate("window.checkReviewLocation('second.txt', 1)")
    await key('Tab', 9)
    await evaluate("window.checkReviewLocation('second.txt', 2)")
    await key('PageDown', 34, { ctrl: true })
    await evaluate("window.checkReviewLocation('image.bin', null)")
    await key('PageDown', 34, { ctrl: true })
    await evaluate("window.checkReviewLocation('review.txt', 1)")
    await key('PageUp', 33, { ctrl: true })
    await evaluate("window.checkReviewLocation('image.bin', null)")
    await key('PageUp', 33, { ctrl: true })
    await evaluate("window.checkReviewLocation('second.txt', 2)")
    await key('Escape', 27)
    if (!await evaluate("document.activeElement.getAttribute('aria-label') === '下一块改动'"))
      throw new Error('Escape did not return focus to the Diff toolbar')
    await key('Tab', 9, { shift: true })
    if (!await evaluate("document.activeElement.getAttribute('aria-label') === '上一块改动'"))
      throw new Error('Tab should move focus normally in the toolbar')
    await evaluate('window.openDiffFind()')
    await key('PageUp', 33, { ctrl: true })
    await key('Tab', 9)
    if (!await evaluate("!!document.activeElement.closest('.cm-find-bar') && document.activeElement.tagName === 'BUTTON'"))
      throw new Error('Tab should move focus within the search bar')
  } finally { debuggerApi.detach() }
}

async function checkCompletionEscape(contents) {
  const evaluate = script => contents.executeJavaScript(script)
  const debuggerApi = contents.debugger
  debuggerApi.attach()
  try {
    const dispatchKey = async (key, code, vk) => {
      const params = { key, code, windowsVirtualKeyCode: vk }
      for (const type of ['rawKeyDown', 'keyUp']) {
        await debuggerApi.sendCommand('Input.dispatchKeyEvent', { ...params, type })
      }
    }
    for (const home of [false, true]) {
      const mode = home ? 'home' : 'session'
      await evaluate('window.mountCompletionComposer(' + home + ')')
      await debuggerApi.sendCommand('Input.insertText', { text: '@' })
      await evaluate('window.waitForCompletion(' + home + ')')
      if (await evaluate("document.querySelector('.composer-popup')?.textContent.includes('Esc 关闭')")) {
        throw new Error('Completion popup should not display Esc 关闭 hint: ' + mode)
      }
      await dispatchKey('Escape', 'Escape', 27)
      const stillOpen = await evaluate(`!!document.querySelector('.composer-popup') &&
        document.activeElement.matches('.composer-textarea') && document.activeElement.value === '@'`)
      if (!stillOpen) {
        const state = await evaluate(`[!!document.querySelector('.composer-popup'), document.activeElement.className, document.activeElement.value]`)
        throw new Error('Esc should not close completion popup while @ remains: ' + mode + ' ' + state)
      }
      await dispatchKey('Backspace', 'Backspace', 8)
      const closedAfterDelete = await evaluate(`!document.querySelector('.composer-popup') &&
        document.activeElement.matches('.composer-textarea') && document.activeElement.value === ''`)
      if (!closedAfterDelete) {
        const state = await evaluate(`[!!document.querySelector('.composer-popup'), document.activeElement.className, document.activeElement.value]`)
        throw new Error('Deleting @ failed to close completion popup: ' + mode + ' ' + state)
      }
    }
  } finally { debuggerApi.detach() }
}

async function run() {
  const { ticket, mobile } = JSON.parse(process.env.PATCHBAY_BROWSER_FIXTURE)
  delete process.env.PATCHBAY_BROWSER_FIXTURE
  await app.whenReady()
  const win = new BrowserWindow({ show: false, width: 1100, height: 800, useContentSize: true,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, backgroundThrottling: false } })
  const unsubscribe = () => () => {}
  const { registerIpcBridge } = require('./bridge.cjs')
  const stop = registerIpcBridge({ subscribeSessionEvents: unsubscribe, subscribeTerminalEvents: unsubscribe }, () => win)
  const errors = []
  win.webContents.on('console-message', event => {
    if (event.level === 'error') errors.push(event.message)
  })
  try {
    await win.loadFile(path.join(__dirname, 'web', 'index.html'))
    await win.webContents.executeJavaScript('window.checkDesktop(' + JSON.stringify(ticket) + ')')
    await checkDiffKeyboard(win.webContents)
    await checkCompletionEscape(win.webContents)
    win.setContentSize(390, 844)
    await win.loadURL(ticket.baseUrl + '/')
    await win.webContents.executeJavaScript('window.checkMobile()')
    await win.webContents.executeJavaScript('window.checkSignOut(' + JSON.stringify(mobile) + ')')
    const loaded = once(win.webContents, 'did-finish-load')
    win.reload()
    await loaded
    if (await win.webContents.executeJavaScript("!!localStorage.getItem('patchbay.remote.mobileCredential.v1')")) {
      throw new Error('Revoked credentials survived reload')
    }
    if (errors.length) throw new Error(errors.join('; '))
    console.log('ROUND1_BROWSER_OK')
  } catch (err) {
    throw new Error([err.message, ...errors].join('; '))
  } finally { stop(); win.destroy() }
}

run().then(() => app.exit(0), err => { console.error(err.message); app.exit(1) })
