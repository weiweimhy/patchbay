import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface PatchbayPaths {
  dataRoot: string
  dbPath: string
  searchIndexDbPath: string
  settingsPath: string
  logsDir: string
  backupsDir: string
  certsDir: string
  updatesDir: string
  workflowsDir: string
  runbookRunsPath: string
  lanTlsCertPath: string
  lanTlsKeyPath: string
  remoteAuditLogPath: string
  approvalAuditLogPath: string
  sessionsDir: string
  sessionDir(sessionId: string): string
  sessionMetaPath(sessionId: string): string
  sessionMessagesPath(sessionId: string): string
  sessionBaselinesDir(sessionId: string): string
  sessionCheckpointsDir(sessionId: string): string
  sessionHandoffDir(sessionId: string): string
  sessionTrashDir(sessionId: string): string
  sessionTmpDir(sessionId: string): string
  ensureBaseDirs(): void
  ensureSessionDirs(sessionId: string): void
}

export function resolveDefaultDataRoot(): string {
  if (process.env.PATCHBAY_DATA_DIR && process.env.PATCHBAY_DATA_DIR.trim().length > 0) {
    return path.resolve(process.env.PATCHBAY_DATA_DIR.trim())
  }
  const appData =
    process.env.APPDATA ||
    (process.platform === 'win32'
      ? path.join(os.homedir(), 'AppData', 'Roaming')
      : path.join(os.homedir(), '.config'))
  return path.join(appData, 'patchbay')
}

const RESERVED_SESSION_SEGMENTS = new Set(['.', '..', '_vcs_trash'])

function assertSafeSegment(id: string): string {
  if (typeof id !== 'string') {
    throw new Error(`Invalid session identifier: ${String(id)}`)
  }
  if (/[\x00-\x1f\x7f]/.test(id)) {
    throw new Error(`Invalid session identifier: ${id}`)
  }
  const cleaned = id.trim()
  if (
    !cleaned ||
    cleaned !== id ||
    RESERVED_SESSION_SEGMENTS.has(cleaned.toLowerCase()) ||
    /[\\/:*?"<>|]/.test(cleaned) ||
    cleaned.includes('..') ||
    cleaned.startsWith('.') ||
    cleaned.endsWith('.')
  ) {
    throw new Error(`Invalid session identifier: ${id}`)
  }
  return cleaned
}

export function createPatchbayPaths(customRoot?: string): PatchbayPaths {
  const dataRoot = path.resolve(customRoot ?? resolveDefaultDataRoot())
  const dbPath = path.join(dataRoot, 'patchbay.db')
  const searchIndexDbPath = path.join(dataRoot, 'search-index.db')
  const settingsPath = path.join(dataRoot, 'settings.json')
  const logsDir = path.join(dataRoot, 'logs')
  const backupsDir = path.join(dataRoot, 'backups')
  const certsDir = path.join(dataRoot, 'certs')
  const updatesDir = path.join(dataRoot, 'updates')
  const workflowsDir = path.join(dataRoot, 'workflows')
  const runbookRunsPath = path.join(dataRoot, 'runbook-runs.json')
  const sessionsDir = path.join(dataRoot, 'sessions')

  const sessionDir = (sessionId: string): string =>
    path.join(sessionsDir, assertSafeSegment(sessionId))

  const paths: PatchbayPaths = {
    dataRoot,
    dbPath,
    searchIndexDbPath,
    settingsPath,
    logsDir,
    backupsDir,
    certsDir,
    updatesDir,
    workflowsDir,
    runbookRunsPath,
    lanTlsCertPath: path.join(certsDir, 'lan-cert.pem'),
    lanTlsKeyPath: path.join(certsDir, 'lan-key.pem'),
    remoteAuditLogPath: path.join(logsDir, 'remote-audit.jsonl'),
    approvalAuditLogPath: path.join(logsDir, 'approval-audit.jsonl'),
    sessionsDir,
    sessionDir,
    sessionMetaPath: (sessionId) => path.join(sessionDir(sessionId), 'meta.json'),
    sessionMessagesPath: (sessionId) => path.join(sessionDir(sessionId), 'messages.json'),
    sessionBaselinesDir: (sessionId) => path.join(sessionDir(sessionId), 'baselines'),
    sessionCheckpointsDir: (sessionId) => path.join(sessionDir(sessionId), 'checkpoints'),
    sessionHandoffDir: (sessionId) => path.join(sessionDir(sessionId), 'handoff'),
    sessionTrashDir: (sessionId) => path.join(sessionDir(sessionId), 'trash'),
    sessionTmpDir: (sessionId) => path.join(sessionDir(sessionId), 'tmp'),
    ensureBaseDirs(): void {
      fs.mkdirSync(dataRoot, { recursive: true })
      fs.mkdirSync(logsDir, { recursive: true })
      fs.mkdirSync(backupsDir, { recursive: true })
      fs.mkdirSync(workflowsDir, { recursive: true })
      fs.mkdirSync(sessionsDir, { recursive: true })
    },
    ensureSessionDirs(sessionId: string): void {
      const root = sessionDir(sessionId)
      fs.mkdirSync(root, { recursive: true })
      fs.mkdirSync(path.join(root, 'baselines'), { recursive: true })
      fs.mkdirSync(path.join(root, 'checkpoints'), { recursive: true })
      fs.mkdirSync(path.join(root, 'handoff'), { recursive: true })
      fs.mkdirSync(path.join(root, 'trash'), { recursive: true })
      fs.mkdirSync(path.join(root, 'tmp'), { recursive: true })
    }
  }

  return paths
}
