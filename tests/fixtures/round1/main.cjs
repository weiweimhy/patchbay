const { app, BrowserWindow } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const { once } = require('node:events')

app.setPath('userData', path.join(__dirname, 'profile'))
app.disableHardwareAcceleration()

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
