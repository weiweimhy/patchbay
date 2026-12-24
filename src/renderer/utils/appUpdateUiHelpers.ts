import type {
  AppInstallKind,
  AppUpdateCheckResult,
  AppUpdateDownloadState
} from '@shared/types'

export function formatInstallKindSummary(kind: AppInstallKind): string {
  if (kind === 'nsis') return 'Windows 安装版（静默覆盖并自动重启）'
  if (kind === 'portable') return 'Windows 便携版（原地替换当前程序并自动重启）'
  if (kind === 'dev') return '开发模式（请前往 GitHub 手动下载）'
  return '当前平台暂仅支持手动下载'
}

export function computeDownloadPercent(state: AppUpdateDownloadState | null): number | null {
  if (!state) return null
  if (state.phase === 'verifying' || state.phase === 'ready' || state.phase === 'installing') {
    return 100
  }
  if (state.totalBytes && state.totalBytes > 0) {
    return Math.max(0, Math.min(100, Math.round((state.downloadedBytes / state.totalBytes) * 100)))
  }
  return null
}

export function isDownloadMatchingRelease(
  download: AppUpdateDownloadState | null,
  release: AppUpdateCheckResult | null
): boolean {
  if (!download) return false
  const latestVersion = release?.latestVersion ?? null
  return !latestVersion || !download.targetVersion || download.targetVersion === latestVersion
}

export function countActiveSessionsForUpdate(params: {
  sessions: ReadonlyArray<{ id: string; status: string }>
  sendingBySession: Record<string, boolean>
  approvalsBySession: Record<string, ReadonlyArray<unknown> | undefined>
}): number {
  const activeIds = new Set<string>()
  for (const session of params.sessions) {
    if (session.status === 'running' || session.status === 'waiting-approval') {
      activeIds.add(session.id)
    }
  }
  for (const [sessionId, sending] of Object.entries(params.sendingBySession)) {
    if (sending) activeIds.add(sessionId)
  }
  for (const [sessionId, approvals] of Object.entries(params.approvalsBySession)) {
    if (approvals && approvals.length > 0) activeIds.add(sessionId)
  }
  return activeIds.size
}
