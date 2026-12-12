// Run under the packaged Electron ABI, without starting a desktop session or using user data.
const { spawnSync } = require('node:child_process')
const { createRequire } = require('node:module')
const { join, resolve } = require('node:path')
const { statSync } = require('node:fs')
const assert = require('node:assert/strict')

if (!process.versions.electron) {
  const cwd = resolve(__dirname, '../release/win-unpacked')
  for (const file of ['LICENSE', 'LICENSE.electron.txt', 'LICENSES.chromium.html', 'THIRD-PARTY-NOTICES.txt']) {
    assert.ok(statSync(join(cwd, file)).size > 0, file)
  }
  const run = spawnSync(join(cwd, 'Patchbay.exe'), [__filename], {
    cwd, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'inherit', windowsHide: true, timeout: 30000
  })
  if (run.error) throw run.error
  assert.equal(run.status, 0, 'Packaged native smoke failed')
} else {
  const pkg = createRequire(join(process.resourcesPath, 'app.asar', 'package.json'))
  assert.equal(pkg('./package.json').version, require('../package.json').version)
  const Database = pkg('better-sqlite3')
  const db = new Database(':memory:')
  assert.equal(db.prepare('SELECT 42').pluck().get(), 42)
  db.close()

  const pty = pkg(pkg.resolve('@lydell/node-pty').replace('app.asar\\', 'app.asar.unpacked\\'))
  const term = pty.spawn('cmd.exe', ['/d', '/c', 'echo PATCHBAY_PTY_OK'], { cols: 80, rows: 24 })
  let output = ''
  const timer = setTimeout(() => {
    term.kill()
    throw new Error('Packaged PTY timed out')
  }, 10000)
  term.onData(data => { output += data })
  term.onExit(({ exitCode }) => {
    clearTimeout(timer)
    assert.equal(exitCode, 0)
    assert.match(output, /PATCHBAY_PTY_OK/)
    // The ConPTY worker can keep Electron's Node loop alive after the shell exits.
    process.stdout.write(`Packaged SQLite and PTY passed on Electron ${process.versions.electron}\n`, () => process.exit(0))
  })
}
