import { createStore, useStore } from 'zustand'
import type { DiffReviewDispatchMode, ImageDiffPreview } from '@shared/types'
import {
  resolveHostScopedStorageKey,
  subscribeDraftClear,
  subscribeHostStorageNamespaceChange
} from './composerHelpers'

export const DIFF_REVIEW_COMMENTS_STORAGE_KEY = 'patchbay.diffReviewComments.v1'
export const MAX_DIFF_REVIEW_COMMENTS_PER_PROJECT = 100
export const MAX_DIFF_COMMENT_TEXT_LENGTH = 4000
export const MAX_DIFF_COMMENT_SNIPPET_LENGTH = 600

export interface DiffReviewComment {
  id: string
  projectId: string
  filePath: string
  startLine: number
  endLine: number
  lineSnippet: string
  comment: string
  createdAt: number
  updatedAt?: number
}

export interface AddDiffReviewCommentInput {
  projectId: string
  filePath: string
  startLine: number
  endLine: number
  lineSnippet: string
  comment: string
}

export interface AddDiffReviewCommentResult {
  ok: boolean
  item?: DiffReviewComment
  reason?: 'empty-comment' | 'limit-reached' | 'invalid-input'
  error?: string
}

export interface DiffReviewComposerAction {
  nonce: number
  projectId: string
  sessionId: string | null
  mode: DiffReviewDispatchMode
  markdown: string
  commentIds: string[]
}

export interface DiffReviewComposerDispatchOutcome {
  ok: boolean
  reason?: 'no-session' | 'busy' | 'send-failed' | 'unhandled'
  message?: string
}

export interface DiffCommentsStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

export interface StorageEventLike {
  key: string | null
}

export interface StorageEventTargetLike {
  addEventListener(type: 'storage', listener: (ev: StorageEventLike) => void): void
  removeEventListener(type: 'storage', listener: (ev: StorageEventLike) => void): void
}

export interface ReconciledCommentLocation {
  anchorStartLine: number
  anchorEndLine: number
  drifted: boolean
  snippetMatched: boolean
}

export type SvgDiffViewMode = 'visual' | 'source'

export interface SvgDiffCapabilities {
  hasImageDiff: boolean
  isSvgDualMode: boolean
  showVisualImageDiff: boolean
  effectiveViewMode: 'visual' | 'source'
  canMutateTextChunks: boolean
  canRevertTextChunks: boolean
}

export function normalizeReviewFilePath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '').trim()
}

function clampLine(line: number): number {
  if (!Number.isFinite(line) || line < 1) return 1
  return Math.floor(line)
}

function sanitizeSnippet(raw: string): string {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trimEnd()
  if (normalized.length <= MAX_DIFF_COMMENT_SNIPPET_LENGTH) return normalized
  return `${normalized.slice(0, MAX_DIFF_COMMENT_SNIPPET_LENGTH - 1)}…`
}

function sanitizeCommentText(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length <= MAX_DIFF_COMMENT_TEXT_LENGTH) return trimmed
  return trimmed.slice(0, MAX_DIFF_COMMENT_TEXT_LENGTH)
}

function makeCommentId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `drc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

function sanitizeStoredComment(projectId: string, raw: unknown): DiffReviewComment | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : ''
  const filePath = typeof r.filePath === 'string' ? normalizeReviewFilePath(r.filePath) : ''
  const comment = typeof r.comment === 'string' ? sanitizeCommentText(r.comment) : ''
  if (!id || !filePath || !comment) return null
  const startLine = clampLine(typeof r.startLine === 'number' ? r.startLine : 1)
  const endLine = Math.max(startLine, clampLine(typeof r.endLine === 'number' ? r.endLine : startLine))
  const lineSnippet = typeof r.lineSnippet === 'string' ? sanitizeSnippet(r.lineSnippet) : ''
  const createdAt =
    typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : Date.now()
  const updatedAt =
    typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : undefined
  return {
    id,
    projectId,
    filePath,
    startLine,
    endLine,
    lineSnippet,
    comment,
    createdAt,
    ...(updatedAt !== undefined ? { updatedAt } : {})
  }
}

export function readPersistedDiffReviewComments(
  storage?: DiffCommentsStorageLike | null,
  hostNamespace?: string
): Record<string, DiffReviewComment[]> {
  if (!storage) return {}
  try {
    const raw = storage.getItem(
      resolveHostScopedStorageKey(DIFF_REVIEW_COMMENTS_STORAGE_KEY, hostNamespace)
    )
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const result: Record<string, DiffReviewComment[]> = {}
    for (const [projectId, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!projectId.trim() || !Array.isArray(list)) continue
      const sanitized: DiffReviewComment[] = []
      const seenIds = new Set<string>()
      for (const entry of list) {
        if (sanitized.length >= MAX_DIFF_REVIEW_COMMENTS_PER_PROJECT) break
        const item = sanitizeStoredComment(projectId, entry)
        if (!item || seenIds.has(item.id)) continue
        seenIds.add(item.id)
        sanitized.push(item)
      }
      if (sanitized.length > 0) {
        result[projectId] = sanitized
      }
    }
    return result
  } catch {
    return {}
  }
}

export function writePersistedDiffReviewComments(
  storage: DiffCommentsStorageLike | null | undefined,
  byProject: Record<string, DiffReviewComment[]>,
  hostNamespace?: string
): void {
  if (!storage) return
  try {
    const compact: Record<string, DiffReviewComment[]> = {}
    for (const [projectId, list] of Object.entries(byProject)) {
      if (list.length > 0) {
        compact[projectId] = list.slice(0, MAX_DIFF_REVIEW_COMMENTS_PER_PROJECT)
      }
    }
    const scopedKey = resolveHostScopedStorageKey(DIFF_REVIEW_COMMENTS_STORAGE_KEY, hostNamespace)
    storage.setItem(scopedKey, JSON.stringify(compact))
  } catch {
    // Ignore storage quota or private mode errors
  }
}

export function clearPersistedDiffReviewComments(
  storage: DiffCommentsStorageLike | null | undefined,
  hostNamespace?: string
): void {
  if (!storage) return
  try {
    const scopedKey = resolveHostScopedStorageKey(DIFF_REVIEW_COMMENTS_STORAGE_KEY, hostNamespace)
    if (typeof storage.removeItem === 'function') {
      storage.removeItem(scopedKey)
    } else {
      storage.setItem(scopedKey, '{}')
    }
  } catch {
    // Ignore storage quota or private mode errors
  }
}

export interface DiffReviewCommentsState {
  byProject: Record<string, DiffReviewComment[]>
  pendingComposerAction: DiffReviewComposerAction | null
  addComment: (input: AddDiffReviewCommentInput) => AddDiffReviewCommentResult
  updateComment: (projectId: string, commentId: string, nextComment: string) => boolean
  removeComment: (projectId: string, commentId: string) => void
  removeCommentsByIds: (projectId: string, commentIds: readonly string[]) => void
  clearProjectComments: (projectId: string) => void
  syncFromStorage: () => void
  reloadFromStorage: () => void
  reset: () => void
  enqueueComposerAction: (
    action: Omit<DiffReviewComposerAction, 'nonce'>
  ) => DiffReviewComposerAction
  dispatchComposerAction: (
    action: Omit<DiffReviewComposerAction, 'nonce'>,
    timeoutMs?: number
  ) => Promise<DiffReviewComposerDispatchOutcome>
  consumeComposerAction: (nonce: number) => void
  resolveComposerAction: (nonce: number, outcome: DiffReviewComposerDispatchOutcome) => void
}

interface BrowserGlobalLike {
  localStorage?: DiffCommentsStorageLike
  addEventListener?: StorageEventTargetLike['addEventListener']
  removeEventListener?: StorageEventTargetLike['removeEventListener']
}

function getBrowserGlobal(): BrowserGlobalLike | null {
  const g = globalThis as unknown as { window?: BrowserGlobalLike }
  return g.window ?? null
}

function getDefaultStorage(): DiffCommentsStorageLike | null {
  try {
    return getBrowserGlobal()?.localStorage ?? null
  } catch {
    return null
  }
}

function getDefaultStorageTarget(): StorageEventTargetLike | null {
  const w = getBrowserGlobal()
  if (w && typeof w.addEventListener === 'function' && typeof w.removeEventListener === 'function') {
    return {
      addEventListener: w.addEventListener.bind(w),
      removeEventListener: w.removeEventListener.bind(w)
    }
  }
  return null
}

let composerActionSeq = 0

export function createDiffReviewCommentsStore(
  storage: DiffCommentsStorageLike | null | undefined = getDefaultStorage()
) {
  let pendingQueue: DiffReviewComposerAction[] = []
  const pendingResolvers = new Map<
    number,
    {
      resolve: (outcome: DiffReviewComposerDispatchOutcome) => void
      timer: ReturnType<typeof setTimeout> | null
    }
  >()

  const readLatestBase = (fallback: Record<string, DiffReviewComment[]>): Record<string, DiffReviewComment[]> => {
    if (!storage) return fallback
    return readPersistedDiffReviewComments(storage)
  }

  const settleAllPending = (outcome: DiffReviewComposerDispatchOutcome) => {
    pendingQueue = []
    for (const [, entry] of pendingResolvers) {
      if (entry.timer !== null) {
        clearTimeout(entry.timer)
      }
      entry.resolve(outcome)
    }
    pendingResolvers.clear()
  }

  return createStore<DiffReviewCommentsState>((set, get) => ({
    byProject: readPersistedDiffReviewComments(storage),
    pendingComposerAction: null,

    addComment(input) {
      const projectId = input.projectId.trim()
      const filePath = normalizeReviewFilePath(input.filePath)
      if (!projectId || !filePath) {
        return { ok: false, reason: 'invalid-input', error: '无效的项目或文件路径' }
      }
      const comment = sanitizeCommentText(input.comment)
      if (!comment) {
        return { ok: false, reason: 'empty-comment', error: '请输入审阅批注内容' }
      }
      const latest = readLatestBase(get().byProject)
      const existing = latest[projectId] ?? []
      if (existing.length >= MAX_DIFF_REVIEW_COMMENTS_PER_PROJECT) {
        if (storage) set({ byProject: latest })
        return {
          ok: false,
          reason: 'limit-reached',
          error: `当前项目待发批注已达上限（${MAX_DIFF_REVIEW_COMMENTS_PER_PROJECT} 条），请先发送或清理部分批注`
        }
      }
      const startLine = clampLine(input.startLine)
      const endLine = Math.max(startLine, clampLine(input.endLine))
      const item: DiffReviewComment = {
        id: makeCommentId(),
        projectId,
        filePath,
        startLine,
        endLine,
        lineSnippet: sanitizeSnippet(input.lineSnippet),
        comment,
        createdAt: Date.now()
      }
      const nextByProject = {
        ...latest,
        [projectId]: [...existing, item]
      }
      set({ byProject: nextByProject })
      writePersistedDiffReviewComments(storage, nextByProject)
      return { ok: true, item }
    },

    updateComment(projectId, commentId, nextComment) {
      const cleaned = sanitizeCommentText(nextComment)
      if (!cleaned) return false
      const latest = readLatestBase(get().byProject)
      const existing = latest[projectId] ?? []
      let found = false
      const updated = existing.map((item) => {
        if (item.id !== commentId) return item
        found = true
        return { ...item, comment: cleaned, updatedAt: Date.now() }
      })
      if (!found) {
        if (storage) set({ byProject: latest })
        return false
      }
      const nextByProject = { ...latest, [projectId]: updated }
      set({ byProject: nextByProject })
      writePersistedDiffReviewComments(storage, nextByProject)
      return true
    },

    removeComment(projectId, commentId) {
      const latest = readLatestBase(get().byProject)
      const existing = latest[projectId] ?? []
      const filtered = existing.filter((item) => item.id !== commentId)
      if (filtered.length === existing.length) {
        if (storage) set({ byProject: latest })
        return
      }
      const nextByProject = { ...latest }
      if (filtered.length > 0) {
        nextByProject[projectId] = filtered
      } else {
        delete nextByProject[projectId]
      }
      set({ byProject: nextByProject })
      writePersistedDiffReviewComments(storage, nextByProject)
    },

    removeCommentsByIds(projectId, commentIds) {
      if (commentIds.length === 0) return
      const removeSet = new Set(commentIds)
      const latest = readLatestBase(get().byProject)
      const existing = latest[projectId] ?? []
      const filtered = existing.filter((item) => !removeSet.has(item.id))
      if (filtered.length === existing.length) {
        if (storage) set({ byProject: latest })
        return
      }
      const nextByProject = { ...latest }
      if (filtered.length > 0) {
        nextByProject[projectId] = filtered
      } else {
        delete nextByProject[projectId]
      }
      set({ byProject: nextByProject })
      writePersistedDiffReviewComments(storage, nextByProject)
    },

    clearProjectComments(projectId) {
      const latest = readLatestBase(get().byProject)
      if (!latest[projectId]?.length) {
        if (storage) set({ byProject: latest })
        return
      }
      const nextByProject = { ...latest }
      delete nextByProject[projectId]
      set({ byProject: nextByProject })
      writePersistedDiffReviewComments(storage, nextByProject)
    },

    syncFromStorage() {
      const latest = readPersistedDiffReviewComments(storage)
      set({ byProject: latest })
    },

    reloadFromStorage() {
      settleAllPending({ ok: false, reason: 'unhandled', message: '主机上下文已切换，批注草稿已保留' })
      const latest = readPersistedDiffReviewComments(storage)
      set({ byProject: latest, pendingComposerAction: null })
    },

    reset() {
      settleAllPending({ ok: false, reason: 'unhandled', message: '会话上下文已重置' })
      clearPersistedDiffReviewComments(storage)
      set({ byProject: {}, pendingComposerAction: null })
    },

    enqueueComposerAction(action) {
      const next: DiffReviewComposerAction = {
        ...action,
        nonce: ++composerActionSeq
      }
      pendingQueue = [...pendingQueue, next]
      set({ pendingComposerAction: pendingQueue[0] ?? null })
      return next
    },

    dispatchComposerAction(action, timeoutMs = 15000) {
      const enqueued = get().enqueueComposerAction(action)
      return new Promise<DiffReviewComposerDispatchOutcome>((resolve) => {
        const timer =
          timeoutMs > 0
            ? setTimeout(() => {
                const entry = pendingResolvers.get(enqueued.nonce)
                if (!entry) return
                pendingResolvers.delete(enqueued.nonce)
                get().consumeComposerAction(enqueued.nonce)
                entry.resolve({
                  ok: false,
                  reason: 'unhandled',
                  message: '主对话面板未就绪，批注草稿已保留'
                })
              }, timeoutMs)
            : null
        pendingResolvers.set(enqueued.nonce, { resolve, timer })
      })
    },

    consumeComposerAction(nonce) {
      const nextQueue = pendingQueue.filter((item) => item.nonce !== nonce)
      if (nextQueue.length !== pendingQueue.length || get().pendingComposerAction?.nonce === nonce) {
        pendingQueue = nextQueue
        set({ pendingComposerAction: pendingQueue[0] ?? null })
      }
    },

    resolveComposerAction(nonce, outcome) {
      const entry = pendingResolvers.get(nonce)
      if (entry) {
        if (entry.timer !== null) {
          clearTimeout(entry.timer)
        }
        pendingResolvers.delete(nonce)
      }
      get().consumeComposerAction(nonce)
      entry?.resolve(outcome)
    }
  }))
}

export function bindDiffReviewCommentsCrossWindowSync(
  store: ReturnType<typeof createDiffReviewCommentsStore>,
  target: StorageEventTargetLike | null | undefined = getDefaultStorageTarget()
): () => void {
  if (!target) return () => {}
  const onStorage = (ev: StorageEventLike) => {
    const activeScopedKey = resolveHostScopedStorageKey(DIFF_REVIEW_COMMENTS_STORAGE_KEY)
    if (ev.key === null || ev.key === activeScopedKey) {
      store.getState().syncFromStorage()
    }
  }
  target.addEventListener('storage', onStorage)
  return () => {
    target.removeEventListener('storage', onStorage)
  }
}

export const diffReviewCommentsStore = createDiffReviewCommentsStore()

if (getDefaultStorageTarget()) {
  bindDiffReviewCommentsCrossWindowSync(diffReviewCommentsStore)
}

// Wipe persisted review comments on remote sign-out / draft clear
subscribeDraftClear(() => {
  diffReviewCommentsStore.getState().reset()
})

// Isolate persisted review comments per host profile when switching hosts
subscribeHostStorageNamespaceChange(() => {
  diffReviewCommentsStore.getState().reloadFromStorage()
})

export function useDiffReviewCommentsStore<T>(
  selector: (state: DiffReviewCommentsState) => T
): T {
  return useStore(diffReviewCommentsStore, selector)
}

export function formatCommentLineRange(startLine: number, endLine: number): string {
  const s = clampLine(startLine)
  const e = Math.max(s, clampLine(endLine))
  return s === e ? `L${s}` : `L${s}-L${e}`
}

export function formatCommentLocationRef(filePath: string, startLine: number, endLine: number): string {
  return `${normalizeReviewFilePath(filePath)}:${formatCommentLineRange(startLine, endLine)}`
}

function chooseSafeFence(text: string): string {
  let maxRun = 2
  const matches = text.match(/`+/g)
  if (matches) {
    for (const m of matches) {
      if (m.length > maxRun) maxRun = m.length
    }
  }
  return '`'.repeat(maxRun + 1)
}

/**
 * Formats review comments grouped by file into structured Markdown with exact `path:Lstart-Lend`
 * references, code snippets, and comment bodies for direct prompt insertion or sending.
 */
export function formatDiffReviewCommentsMarkdown(
  comments: readonly DiffReviewComment[],
  opts?: { header?: string }
): string {
  if (comments.length === 0) return ''
  const groups = new Map<string, DiffReviewComment[]>()
  for (const item of comments) {
    const file = normalizeReviewFilePath(item.filePath)
    const list = groups.get(file) ?? []
    list.push(item)
    groups.set(file, list)
  }

  const lines: string[] = [
    opts?.header?.trim() || '请根据以下 Diff 行内审阅批注逐项核对并修改：',
    ''
  ]

  for (const [filePath, list] of groups.entries()) {
    const sorted = [...list].sort((a, b) => {
      if (a.startLine !== b.startLine) return a.startLine - b.startLine
      if (a.endLine !== b.endLine) return a.endLine - b.endLine
      return a.createdAt - b.createdAt
    })
    lines.push(`### \`${filePath}\``)
    for (const item of sorted) {
      const loc = formatCommentLocationRef(filePath, item.startLine, item.endLine)
      lines.push(`- \`${loc}\``)
      const commentLines = item.comment.replace(/\r\n/g, '\n').split('\n')
      lines.push(`  - 批注：${commentLines[0] ?? ''}`)
      for (let i = 1; i < commentLines.length; i++) {
        lines.push(`    ${commentLines[i]}`)
      }
      const snippet = item.lineSnippet.trim()
      if (snippet) {
        const fence = chooseSafeFence(snippet)
        lines.push(`  ${fence}`)
        for (const sLine of item.lineSnippet.replace(/\r\n/g, '\n').split('\n')) {
          lines.push(`  ${sLine}`)
        }
        lines.push(`  ${fence}`)
      }
    }
    lines.push('')
  }

  return lines.join('\n').trimEnd()
}

/**
 * Best-effort line reconciliation after a file refresh/re-diff so draft comments are never
 * silently dropped when earlier lines shift.
 */
export function reconcileDiffCommentLocation(
  comment: Pick<DiffReviewComment, 'startLine' | 'endLine' | 'lineSnippet'>,
  docText: string
): ReconciledCommentLocation {
  const lines = docText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  const totalLines = Math.max(1, lines.length)
  const clampedStart = Math.min(Math.max(1, clampLine(comment.startLine)), totalLines)
  const span = Math.max(0, clampLine(comment.endLine) - clampLine(comment.startLine))
  const clampedEnd = Math.min(totalLines, clampedStart + span)

  const snippetFirstLine = comment.lineSnippet
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0)

  if (!snippetFirstLine) {
    return {
      anchorStartLine: clampedStart,
      anchorEndLine: clampedEnd,
      drifted: clampedStart !== clampLine(comment.startLine),
      snippetMatched: true
    }
  }

  // Exact check at original line range first
  for (let ln = clampedStart; ln <= clampedEnd; ln++) {
    if ((lines[ln - 1] ?? '').trim() === snippetFirstLine) {
      return {
        anchorStartLine: clampedStart,
        anchorEndLine: clampedEnd,
        drifted: false,
        snippetMatched: true
      }
    }
  }

  // Search nearest matching line in refreshed document
  let bestLine = -1
  let bestDist = Infinity
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === snippetFirstLine) {
      const candidate = i + 1
      const dist = Math.abs(candidate - comment.startLine)
      if (dist < bestDist) {
        bestDist = dist
        bestLine = candidate
      }
    }
  }

  if (bestLine > 0) {
    return {
      anchorStartLine: bestLine,
      anchorEndLine: Math.min(totalLines, bestLine + span),
      drifted: bestLine !== clampLine(comment.startLine),
      snippetMatched: true
    }
  }

  return {
    anchorStartLine: clampedStart,
    anchorEndLine: clampedEnd,
    drifted: true,
    snippetMatched: false
  }
}

export function shouldIgnoreDiffCommentKeyEvent(event: {
  isComposing?: boolean
  keyCode?: number
}): boolean {
  return Boolean(event.isComposing || event.keyCode === 229)
}

export function appendReviewMarkdownToDraft(existingDraft: string, markdown: string): string {
  const cleanMd = markdown.trim()
  if (!cleanMd) return existingDraft
  if (!existingDraft.trim()) return cleanMd
  return `${existingDraft.replace(/\s+$/, '')}\n\n${cleanMd}`
}

/**
 * Resolves SVG dual-mode (Visual Compare vs Source Diff) permissions:
 * - Visual mode strictly disables text hunk mutations/reverts while rendering via safe `<img>`.
 * - Source mode restores full CM6 inline diff & hunk accept/revert capabilities.
 */
export function resolveSvgDiffCapabilities(input: {
  imageDiff?: ImageDiffPreview
  svgViewMode: SvgDiffViewMode
  isBinary: boolean
  isContentOmitted: boolean
  canMutate: boolean
  canRevert: boolean
}): SvgDiffCapabilities {
  const hasImageDiff = Boolean(input.imageDiff)
  const isSvgDualMode = Boolean(
    input.imageDiff?.isSvg && !input.isBinary && !input.isContentOmitted
  )
  const showVisualImageDiff =
    hasImageDiff && (!isSvgDualMode || input.svgViewMode === 'visual')
  const effectiveViewMode: SvgDiffViewMode = showVisualImageDiff ? 'visual' : 'source'
  return {
    hasImageDiff,
    isSvgDualMode,
    showVisualImageDiff,
    effectiveViewMode,
    canMutateTextChunks: !showVisualImageDiff && input.canMutate,
    canRevertTextChunks: !showVisualImageDiff && input.canRevert
  }
}

export function formatImageByteDelta(
  beforeBytes: number | undefined,
  afterBytes: number | undefined
): string {
  const formatOne = (bytes: number | undefined): string => {
    if (bytes === undefined || !Number.isFinite(bytes)) return '无'
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  }
  if (beforeBytes === undefined && afterBytes !== undefined) {
    return `新增 · ${formatOne(afterBytes)}`
  }
  if (beforeBytes !== undefined && afterBytes === undefined) {
    return `已删除 · 原 ${formatOne(beforeBytes)}`
  }
  if (beforeBytes === undefined || afterBytes === undefined) {
    return '体积未知'
  }
  const delta = afterBytes - beforeBytes
  if (delta === 0) {
    return `${formatOne(afterBytes)}（体积不变）`
  }
  const sign = delta > 0 ? '+' : '-'
  const absDelta = Math.abs(delta)
  const deltaStr =
    absDelta < 1024
      ? `${absDelta} B`
      : absDelta < 1024 * 1024
        ? `${(absDelta / 1024).toFixed(1)} KB`
        : `${(absDelta / (1024 * 1024)).toFixed(2)} MB`
  return `${formatOne(beforeBytes)} → ${formatOne(afterBytes)} (${sign}${deltaStr})`
}
