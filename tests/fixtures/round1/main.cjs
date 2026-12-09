const { app, BrowserWindow } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const { once } = require('node:events')

app.setPath('userData', path.join(__dirname, 'profile'))
app.disableHardwareAcceleration()

async function checkCompletionEscape(contents) {
  const evaluate = script => contents.executeJavaScript(script)
  const debuggerApi = contents.debugger
  debuggerApi.attach()
  try {
    for (const home of [false, true]) {
      await evaluate('window.mountCompletionComposer(' + home + ')')
      await debuggerApi.sendCommand('Input.insertText', { text: '@left-sideba' })
      await evaluate('window.waitForCompletion(' + home + ')')
      const params = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }
      for (const type of ['rawKeyDown', 'keyUp']) {
        await debuggerApi.sendCommand('Input.dispatchKeyEvent', { ...params, type })
      }
      const closed = await evaluate(`!document.querySelector('.composer-popup') &&
        document.activeElement.matches('.composer-textarea') && document.activeElement.value === '@left-sideba'`)
      if (!closed) {
        const state = await evaluate(`[!!document.querySelector('.composer-popup'), document.activeElement.className, document.activeElement.value]`)
        throw new Error('Esc failed to dismiss completion and preserve draft: ' + (home ? 'home' : 'session') + ' ' + state)
      }
      await debuggerApi.sendCommand('Input.insertText', { text: 'r' })
      await evaluate('window.waitForCompletion(' + home + ')')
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
