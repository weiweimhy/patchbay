import type { UnifiedMode } from '@shared/events'
import type { RemoteEffectivePolicy, WsConnectionStatus } from '@shared/gateway'
import type { DiffHunk, FileDiffView, Session, VcsCommit, VcsFileDiff } from '@shared/types'

/** Spec 8.6: files larger than 200 KB default to truncated summary + Hunk stats on mobile/weak networks. */
export const LARGE_DIFF_THRESHOLD_BYTES = 200 * 1024
/** Spec 8.6: Commit Log default pagination batch size. */
export const COMMIT_LOG_PAGE_SIZE = 20
export const DEFAULT_DIFF_HUNKS_PER_PAGE = 6
export const DEFAULT_DIFF_LINES_PER_HUNK = 80
export const LARGE_COMMIT_PATCH_MAX_CHARS = 24_000
export const DATA_SAVER_COMMIT_PATCH_MAX_CHARS = 6_000
export const COMMIT_PATCH_EXPAND_STEP_CHARS = 24_000
export const MOBILE_CHAT_INITIAL_VISIBLE_MESSAGES = 30
export const MOBILE_CHAT_LOAD_MORE_STEP = 30

const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null

export function utf8ByteLength(text: string): number {
  if (!text) return 0
  if (utf8Encoder) {
    return utf8Encoder.encode(text).byteLength
  }
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4
      i += 1
    } else bytes += 3
  }
  return bytes
}

export function formatByteSize(bytes: number): string {
  const safe = Math.max(0, Number.isFinite(bytes) ? bytes : 0)
  if (safe < 1024) return `${safe} B`
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`
  return `${(safe / (1024 * 1024)).toFixed(2)} MB`
}

export interface DiffLinePreview {
  kind: 'add' | 'remove'
  text: string
  oldLine?: number
  newLine?: number
}

export interface DiffHunkPreview {
  id: string
  index: number
  header: string
  addedCount: number
  removedCount: number
  lines: DiffLinePreview[]
  truncatedLines: number
}

export interface DiffDegradationOptions {
  /** User explicitly clicked to expand a degraded/collapsed large file preview. */
  expanded?: boolean
  /** Weak-network / data-saver mode forces summary-first collapse by default. */
  dataSaverMode?: boolean
  /** 1-based page count for paginated Hunk loading (page 1 = first hunksPerPage hunks). */
  hunkPage?: number
  hunksPerPage?: number
  maxLinesPerHunk?: number
  /** Per-hunk IDs explicitly expanded by user to view remaining truncated lines. */
  expandedHunkIds?: ReadonlySet<string> | readonly string[]
}

export interface DiffDegradationResult {
  baselineBytes: number
  diskBytes: number
  maxFileBytes: number
  isLargeFile: boolean
  isBinary: boolean
  totalHunks: number
  totalAddedLines: number
  totalRemovedLines: number
  defaultCollapsed: boolean
  visibleHunks: DiffHunkPreview[]
  hasMoreHunks: boolean
  remainingHunkCount: number
  notice: string | null
}

function formatHunkPreview(hunk: DiffHunk, maxLinesPerHunk: number): DiffHunkPreview {
  const header = `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`
  const allLines: DiffLinePreview[] = []
  let oldLine = hunk.oldStart
  for (const text of hunk.removedLines) {
    allLines.push({ kind: 'remove', text, oldLine: oldLine++ })
  }
  let newLine = hunk.newStart
  for (const text of hunk.addedLines) {
    allLines.push({ kind: 'add', text, newLine: newLine++ })
  }
  const safeCap = Math.max(1, maxLinesPerHunk)
  const lines = allLines.slice(0, safeCap)
  const truncatedLines = Math.max(0, allLines.length - lines.length)
  return {
    id: hunk.id,
    index: hunk.index,
    header,
    addedCount: hunk.addedLines.length,
    removedCount: hunk.removedLines.length,
    lines,
    truncatedLines
  }
}

/**
 * Evaluates a FileDiffView for weak-network & mobile rendering degradation.
 * Files exceeding 200 KB (or binary / data-saver mode) default to summary-only + Hunk stats,
 * and expand progressively in paginated Hunk batches with per-Hunk line caps.
 */
export function evaluateDiffDegradation(
  view: FileDiffView,
  opts: DiffDegradationOptions = {}
): DiffDegradationResult {
  const baselineBytes = view.baselineBytes ?? utf8ByteLength(view.baselineContent)
  const diskBytes = view.diskBytes ?? utf8ByteLength(view.diskContent)
  const maxFileBytes = Math.max(baselineBytes, diskBytes)
  const isLargeFile = !!view.contentOmitted || maxFileBytes > LARGE_DIFF_THRESHOLD_BYTES
  const isBinary = Boolean(view.isBinary)

  let totalAddedLines = 0
  let totalRemovedLines = 0
  for (const hunk of view.hunks) {
    totalAddedLines += hunk.addedLines.length
    totalRemovedLines += hunk.removedLines.length
  }

  totalAddedLines = view.totalAddedLines ?? totalAddedLines
  totalRemovedLines = view.totalRemovedLines ?? totalRemovedLines
  const totalHunks = view.totalHunkCount ?? view.hunks.length
  const dataSaverMode = Boolean(opts.dataSaverMode)
  const defaultCollapsed = isBinary || isLargeFile || dataSaverMode
  const expanded = Boolean(opts.expanded)
  const hunksPerPage = Math.max(1, opts.hunksPerPage ?? DEFAULT_DIFF_HUNKS_PER_PAGE)
  const hunkPage = Math.max(1, opts.hunkPage ?? 1)
  const maxLinesPerHunk = Math.max(10, opts.maxLinesPerHunk ?? DEFAULT_DIFF_LINES_PER_HUNK)

  let notice: string | null = null
  if (view.contentOmitted) {
    notice = `文件体积 ${formatByteSize(maxFileBytes)}；正文和逐块统计将在展开后加载。`
  } else if (isBinary) {
    notice = '当前为二进制文件，移动端仅展示只读状态摘要，请回到桌面端查看。'
  } else if (isLargeFile) {
    notice = `文件体积 ${formatByteSize(maxFileBytes)} 超过 200 KB 弱网阈值，已启用截断保护（共 ${totalHunks} 个 Hunk，+${totalAddedLines} / -${totalRemovedLines} 行）。`
  } else if (dataSaverMode) {
    notice = `弱网省流模式已开启，默认折叠 Diff 正文以减少渲染与流量开销（共 ${totalHunks} 个 Hunk，+${totalAddedLines} / -${totalRemovedLines} 行）。`
  }

  if (isBinary || (defaultCollapsed && !expanded)) {
    return {
      baselineBytes,
      diskBytes,
      maxFileBytes,
      isLargeFile,
      isBinary,
      totalHunks,
      totalAddedLines,
      totalRemovedLines,
      defaultCollapsed,
      visibleHunks: [],
      hasMoreHunks: !isBinary && totalHunks > 0,
      remainingHunkCount: isBinary ? 0 : totalHunks,
      notice
    }
  }

  const expandedHunkSet =
    opts.expandedHunkIds instanceof Set
      ? opts.expandedHunkIds
      : Array.isArray(opts.expandedHunkIds)
        ? new Set(opts.expandedHunkIds)
        : null
  const visibleLimit = Math.min(totalHunks, hunkPage * hunksPerPage)
  const visibleHunks = view.hunks
    .slice(0, visibleLimit)
    .map((hunk) =>
      formatHunkPreview(
        hunk,
        expandedHunkSet?.has(hunk.id) ? Number.MAX_SAFE_INTEGER : maxLinesPerHunk
      )
    )
  const remainingHunkCount = Math.max(0, totalHunks - visibleHunks.length)

  return {
    baselineBytes,
    diskBytes,
    maxFileBytes,
    isLargeFile,
    isBinary,
    totalHunks,
    totalAddedLines,
    totalRemovedLines,
    defaultCollapsed,
    visibleHunks,
    hasMoreHunks: remainingHunkCount > 0,
    remainingHunkCount,
    notice
  }
}

export interface CommitDiffPreviewItem {
  relPath: string
  status: VcsFileDiff['status']
  bytes: number
  isLargeFile: boolean
  addedLines: number
  removedLines: number
  previewText: string
  truncated: boolean
  totalChars: number
  remainingChars: number
  notice: string | null
}

function buildCompactPatchFallback(diff: VcsFileDiff): string {
  if (diff.patchText && diff.patchText.trim()) {
    return diff.patchText
  }
  const lines: string[] = []
  if (diff.oldContent) {
    for (const line of diff.oldContent.split(/\r\n|\n/).slice(0, 80)) {
      lines.push(`- ${line}`)
    }
  }
  if (diff.newContent) {
    for (const line of diff.newContent.split(/\r\n|\n/).slice(0, 80)) {
      lines.push(`+ ${line}`)
    }
  }
  return lines.join('\n')
}

export function evaluateCommitDiffDegradation(
  diffs: VcsFileDiff[],
  opts: {
    dataSaverMode?: boolean
    maxPreviewChars?: number
    expandedCharsByPath?: Readonly<Record<string, number>>
  } = {}
): CommitDiffPreviewItem[] {
  const baseMaxChars = Math.max(
    1024,
    opts.maxPreviewChars ??
      (opts.dataSaverMode ? DATA_SAVER_COMMIT_PATCH_MAX_CHARS : LARGE_COMMIT_PATCH_MAX_CHARS)
  )

  return diffs.map((diff) => {
    const oldBytes = utf8ByteLength(diff.oldContent)
    const newBytes = utf8ByteLength(diff.newContent)
    const patchBytes = utf8ByteLength(diff.patchText ?? '')
    const bytes = Math.max(oldBytes, newBytes, patchBytes)
    const isLargeFile = bytes > LARGE_DIFF_THRESHOLD_BYTES

    const rawPatch = buildCompactPatchFallback(diff)
    let addedLines = 0
    let removedLines = 0
    for (const line of rawPatch.split(/\r\n|\n/)) {
      if (line.startsWith('+') && !line.startsWith('+++')) addedLines += 1
      else if (line.startsWith('-') && !line.startsWith('---')) removedLines += 1
    }

    const perFileOverride = opts.expandedCharsByPath?.[diff.relPath]
    const effectiveLimit =
      typeof perFileOverride === 'number' && Number.isFinite(perFileOverride) && perFileOverride > 0
        ? Math.max(baseMaxChars, Math.floor(perFileOverride))
        : baseMaxChars

    const totalChars = rawPatch.length
    const isCharClipped = totalChars > effectiveLimit
    const truncated = isCharClipped || (isLargeFile && !perFileOverride)
    const previewText = isCharClipped ? rawPatch.slice(0, effectiveLimit) : rawPatch
    const remainingChars = Math.max(0, totalChars - previewText.length)
    const notice = isLargeFile
      ? remainingChars > 0
        ? `该提交文件体积 ${formatByteSize(bytes)} 超过 200 KB，已按只读片段截断预览（+${addedLines} / -${removedLines} 行）。`
        : `该提交文件体积 ${formatByteSize(bytes)} 超过 200 KB，已展开全部补丁内容（+${addedLines} / -${removedLines} 行）。`
      : remainingChars > 0
        ? '补丁内容较长，移动端已按只读片段截断展示。'
        : null

    return {
      relPath: diff.relPath,
      status: diff.status,
      bytes,
      isLargeFile,
      addedLines,
      removedLines,
      previewText,
      truncated,
      totalChars,
      remainingChars,
      notice
    }
  })
}

export interface CommitLogPageMergeResult {
  items: VcsCommit[]
  nextOffset: number
  hasMore: boolean
  addedCount: number
}

export interface CommitLogPaginationState {
  items: VcsCommit[]
  offset: number
  hasMore: boolean
}

export function createInitialCommitLogState(): CommitLogPaginationState {
  return {
    items: [],
    offset: 0,
    hasMore: true
  }
}

/**
 * Pure atomic reducer for paginated Commit Log updates, eliminating impure nested setState calls.
 */
export function reduceCommitLogPage(
  prev: CommitLogPaginationState,
  incoming: VcsCommit[],
  reset: boolean,
  pageSize = COMMIT_LOG_PAGE_SIZE
): CommitLogPaginationState {
  const merged = mergeCommitLogPage(
    reset ? [] : prev.items,
    incoming,
    reset ? 0 : prev.offset,
    pageSize
  )
  return {
    items: merged.items,
    offset: merged.nextOffset,
    hasMore: merged.hasMore
  }
}

/**
 * Merges a newly fetched page of VCS commits with deduplication by `rev`.
 * Uses `pageSize = 20` by default to match Spec 8.6 infinite-scroll / load-more pagination.
 */
export function mergeCommitLogPage(
  existing: VcsCommit[],
  incoming: VcsCommit[],
  currentOffset: number,
  pageSize = COMMIT_LOG_PAGE_SIZE
): CommitLogPageMergeResult {
  const safePageSize = Math.max(1, pageSize)
  const seen = new Set(existing.map((c) => c.rev))
  const merged = [...existing]
  let addedCount = 0
  for (const commit of incoming) {
    if (seen.has(commit.rev)) continue
    seen.add(commit.rev)
    merged.push(commit)
    addedCount += 1
  }
  const nextOffset = Math.max(0, currentOffset) + incoming.length
  const hasMore = incoming.length >= safePageSize && addedCount > 0
  return {
    items: merged,
    nextOffset,
    hasMore,
    addedCount
  }
}

export interface WeakNetworkBannerState {
  degraded: boolean
  severity: 'offline' | 'reconnecting' | 'slow' | 'saver' | 'ok'
  title: string
  detail: string
  readOnlyHint: boolean
}

export interface WeakNetworkInput {
  online: boolean
  wsStatus?: WsConnectionStatus | null
  effectiveType?: string | null
  saveData?: boolean
  manualDataSaver?: boolean
  reconnectAttempt?: number
}

export function detectWeakNetworkState(input: WeakNetworkInput): WeakNetworkBannerState {
  if (!input.online) {
    return {
      degraded: true,
      severity: 'offline',
      title: '当前网络离线 · 只读降级',
      detail: '已暂停发送新指令与大文件加载，网络恢复后将按 seq 自动追帧。',
      readOnlyHint: true
    }
  }
  if (input.wsStatus === 'reconnecting' || input.wsStatus === 'connecting' || input.wsStatus === 'authenticating') {
    const attemptText =
      input.reconnectAttempt && input.reconnectAttempt > 0
        ? `（第 ${input.reconnectAttempt} 次重连）`
        : ''
    return {
      degraded: true,
      severity: 'reconnecting',
      title: `正在重连主机${attemptText} · 只读降级`,
      detail: '等待链路恢复后将自动按事件序号补发缺失消息并对齐状态。',
      readOnlyHint: true
    }
  }
  if (input.wsStatus === 'disconnected' || input.wsStatus === 'error') {
    return {
      degraded: true,
      severity: 'offline',
      title: '主机连接已断开 · 只读降级',
      detail: '请检查主机是否在线或隧道是否正常运行。',
      readOnlyHint: true
    }
  }
  const eff = (input.effectiveType ?? '').toLowerCase()
  const isSlowLink = eff === 'slow-2g' || eff === '2g' || eff === '3g' || Boolean(input.saveData)
  if (isSlowLink) {
    return {
      degraded: true,
      severity: 'slow',
      title: `弱网环境（${eff || '省流'}）· 已启用按需分页降级`,
      detail: '大文件 Diff（>200 KB）默认仅展示摘要与 Hunk 统计，Commit Log 按 20 条分页加载。',
      readOnlyHint: false
    }
  }
  if (input.manualDataSaver) {
    return {
      degraded: true,
      severity: 'saver',
      title: '弱网省流模式已开启',
      detail: '默认折叠文件 Diff 正文与长提交补丁，点击后按需分页展开。',
      readOnlyHint: false
    }
  }
  return {
    degraded: false,
    severity: 'ok',
    title: '网络正常',
    detail: '',
    readOnlyHint: false
  }
}

export function getAllowedMobileModes(policy: RemoteEffectivePolicy | null | undefined): UnifiedMode[] {
  if (policy && policy.forceApprovalForRemote === false) {
    return ['read-only', 'approve-edits', 'auto']
  }
  return ['read-only', 'approve-edits']
}

export function getBoardSessions(
  sessions: Session[],
  approvalsBySession?: Record<string, readonly unknown[]>
): Session[] {
  const priority = (s: Session): number => {
    if (s.status === 'waiting-approval' || (approvalsBySession?.[s.id]?.length ?? 0) > 0) return 0
    if (s.status === 'waiting-input') return 1
    if (s.status === 'running') return 2
    if (s.status === 'error') return 3
    if (s.unread || s.status === 'completed-unread') return 4
    if (s.pinned) return 5
    return 6
  }
  return sessions
    .filter((s) => !s.archivedAt)
    .sort((a, b) => priority(a) - priority(b) || b.lastActiveAt - a.lastActiveAt)
}

export interface ChatPaginationSlice<T> {
  visible: T[]
  hiddenCount: number
  hasEarlier: boolean
}

export function sliceVisibleChatMessages<T>(
  messages: readonly T[],
  visibleCount = MOBILE_CHAT_INITIAL_VISIBLE_MESSAGES
): ChatPaginationSlice<T> {
  const safeCount = Math.max(1, Math.floor(visibleCount))
  if (messages.length <= safeCount) {
    return {
      visible: [...messages],
      hiddenCount: 0,
      hasEarlier: false
    }
  }
  const hiddenCount = messages.length - safeCount
  return {
    visible: messages.slice(hiddenCount),
    hiddenCount,
    hasEarlier: true
  }
}

export function requiresTwoStepMobileApproval(kind: string): boolean {
  return kind === 'command' || kind === 'file'
}

export interface ApprovalHighlightPreview {
  label: string
  value: string
}

function readFirstNonEmptyString(
  obj: Record<string, unknown>,
  keys: readonly string[]
): string | null {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim()) {
      return val.trim()
    }
    if (Array.isArray(val) && val.length > 0 && val.every((item) => typeof item === 'string')) {
      const joined = (val as string[]).join(' ').trim()
      if (joined) return joined
    }
  }
  return null
}

/**
 * Extracts a prominent command or file-path preview from an approval request so mobile users
 * can immediately inspect what will run or be modified before arming/confirming approval.
 */
export function extractApprovalHighlightPreview(
  kind: string,
  summary: string,
  rawPayload: unknown
): ApprovalHighlightPreview | null {
  if (rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)) {
    const obj = rawPayload as Record<string, unknown>
    const nestedParams =
      obj.params && typeof obj.params === 'object' && !Array.isArray(obj.params)
        ? (obj.params as Record<string, unknown>)
        : obj.input && typeof obj.input === 'object' && !Array.isArray(obj.input)
          ? (obj.input as Record<string, unknown>)
          : null
    const sources = nestedParams ? [obj, nestedParams] : [obj]

    if (kind === 'command') {
      for (const src of sources) {
        const cmd = readFirstNonEmptyString(src, ['command', 'cmd', 'commandLine', 'argv', 'script'])
        if (cmd) {
          return {
            label: '待执行命令',
            value: cmd.length > 240 ? `${cmd.slice(0, 240)}…` : cmd
          }
        }
      }
    }

    if (kind === 'file') {
      for (const src of sources) {
        const target = readFirstNonEmptyString(src, [
          'filePath',
          'relPath',
          'path',
          'targetPath',
          'file',
          'files'
        ])
        if (target) {
          return {
            label: '目标路径',
            value: target.length > 240 ? `${target.slice(0, 240)}…` : target
          }
        }
      }
    }

    for (const src of sources) {
      const anyTarget = readFirstNonEmptyString(src, [
        'command',
        'cmd',
        'filePath',
        'relPath',
        'path',
        'targetPath'
      ])
      if (anyTarget) {
        return {
          label: kind === 'command' ? '待执行命令' : '目标参数',
          value: anyTarget.length > 240 ? `${anyTarget.slice(0, 240)}…` : anyTarget
        }
      }
    }
  }

  const trimmedSummary = summary.trim()
  if (!trimmedSummary) return null
  return {
    label: kind === 'command' ? '待执行命令' : kind === 'file' ? '目标路径 / 改动' : '请求摘要',
    value: trimmedSummary.length > 240 ? `${trimmedSummary.slice(0, 240)}…` : trimmedSummary
  }
}

export type CommitPatchLineKind = 'hunk' | 'add' | 'remove' | 'meta' | 'context'

export function classifyCommitPatchLine(line: string): CommitPatchLineKind {
  if (line.startsWith('@@')) return 'hunk'
  if (
    line.startsWith('+++') ||
    line.startsWith('---') ||
    line.startsWith('diff --git ') ||
    line.startsWith('index ')
  ) {
    return 'meta'
  }
  if (line.startsWith('+')) return 'add'
  if (line.startsWith('-')) return 'remove'
  return 'context'
}

export function computeRetryCountdownSeconds(
  nextRetryAt: number | null | undefined,
  now = Date.now()
): number | null {
  if (typeof nextRetryAt !== 'number' || !Number.isFinite(nextRetryAt)) return null
  const remainingMs = nextRetryAt - now
  if (remainingMs <= 0) return 0
  return Math.ceil(remainingMs / 1000)
}
