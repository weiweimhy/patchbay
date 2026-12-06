import type { StagedAttachment } from '@shared/types'

export const DRAFT_STORAGE_KEY = 'patchbay.composer.drafts.v1'
export const MAX_PERSISTED_DRAFTS = 30
export const DRAFT_DEBOUNCE_MS = 280

export const DEFAULT_SWITCH_CONTINUATION_PROMPT =
  '请先阅读上述跨引擎交接上下文并核对当前工作区状态，然后继续推进原会话未完成的任务。'

export interface PersistedDraftEntry {
  text: string
  updatedAt: number
}

export type PersistedDraftMap = Record<string, PersistedDraftEntry>

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function resolveStorage(custom?: StorageLike | null): StorageLike | null {
  if (custom !== undefined) return custom
  try {
    const g = globalThis as { window?: { localStorage?: StorageLike } }
    if (g.window?.localStorage) {
      return g.window.localStorage
    }
  } catch {
    return null
  }
  return null
}

/**
 * Safely reads persisted per-session drafts from localStorage.
 * Corrupt JSON or invalid entries are silently ignored.
 */
export function readPersistedDrafts(customStorage?: StorageLike | null): PersistedDraftMap {
  const storage = resolveStorage(customStorage)
  if (!storage) return {}
  try {
    const raw = storage.getItem(DRAFT_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const result: PersistedDraftMap = {}
    for (const [sessionId, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!sessionId || !entry || typeof entry !== 'object') continue
      const candidate = entry as { text?: unknown; updatedAt?: unknown }
      if (typeof candidate.text === 'string' && candidate.text.length > 0) {
        const updatedAt =
          typeof candidate.updatedAt === 'number' && Number.isFinite(candidate.updatedAt)
            ? candidate.updatedAt
            : 0
        result[sessionId] = { text: candidate.text, updatedAt }
      }
    }
    return enforceDraftLruLimit(result, MAX_PERSISTED_DRAFTS)
  } catch {
    return {}
  }
}

export function enforceDraftLruLimit(
  map: PersistedDraftMap,
  maxEntries = MAX_PERSISTED_DRAFTS
): PersistedDraftMap {
  const entries = Object.entries(map).filter(([, value]) => value.text.length > 0)
  if (entries.length <= maxEntries) {
    return Object.fromEntries(entries)
  }
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt)
  return Object.fromEntries(entries.slice(0, maxEntries))
}

/**
 * Inserts, updates, or removes a session draft while enforcing strict LRU capping.
 */
export function upsertPersistedDraft(
  current: PersistedDraftMap,
  sessionId: string,
  text: string,
  now = Date.now(),
  maxEntries = MAX_PERSISTED_DRAFTS
): PersistedDraftMap {
  if (!sessionId) return current
  const next: PersistedDraftMap = { ...current }
  if (!text) {
    if (!(sessionId in next)) return current
    delete next[sessionId]
    return next
  }
  next[sessionId] = { text, updatedAt: now }
  return enforceDraftLruLimit(next, maxEntries)
}

export function writePersistedDrafts(
  map: PersistedDraftMap,
  customStorage?: StorageLike | null
): void {
  const storage = resolveStorage(customStorage)
  if (!storage) return
  try {
    const pruned = enforceDraftLruLimit(map, MAX_PERSISTED_DRAFTS)
    storage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(pruned))
  } catch {
    // Ignore quota or private-mode storage errors
  }
}

export function toDraftTextRecord(map: PersistedDraftMap): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [sessionId, entry] of Object.entries(map)) {
    if (entry.text) out[sessionId] = entry.text
  }
  return out
}

/**
 * Removes base64 preview URLs that are no longer referenced by any staged attachment
 * across all sessions, preventing unbounded memory growth.
 */
export function pruneOrphanPreviewUrls(
  previewUrls: Record<string, string>,
  filesBySession: Record<string, StagedAttachment[]>
): Record<string, string> {
  const keys = Object.keys(previewUrls)
  if (keys.length === 0) return previewUrls

  const activeIds = new Set<string>()
  for (const list of Object.values(filesBySession)) {
    for (const att of list) {
      activeIds.add(att.id)
    }
  }

  let changed = false
  const next: Record<string, string> = {}
  for (const id of keys) {
    if (activeIds.has(id)) {
      next[id] = previewUrls[id]
    } else {
      changed = true
    }
  }
  return changed ? next : previewUrls
}

const EXTENSIONLESS_FILE_NAMES = new Set([
  'dockerfile',
  'makefile',
  'gnumakefile',
  'readme',
  'license',
  'licence',
  'changelog',
  'changes',
  'contributing',
  'codeowners',
  'authors',
  'notice',
  'procfile',
  'gemfile',
  'rakefile',
  'vagrantfile',
  'brewfile',
  'justfile',
  'taskfile',
  'jenkinsfile',
  'cmakelists',
  'containerfile',
  'podfile',
  'fastfile',
  'appfile',
  'cartfile',
  'berksfile',
  'capfile',
  'guardfile',
  'flake',
  'owners'
])

function isLikelyFileToken(raw: string): boolean {
  if (!raw || raw === '.' || raw === '..') return false
  if (raw.includes('/') || raw.includes('\\')) {
    const normalized = raw.replace(/\\/g, '/')
    return !normalized.startsWith('/') && !normalized.endsWith('/')
  }
  // Dotfiles like .gitignore, .editorconfig, .npmrc
  if (raw.startsWith('.') && raw.length > 1 && /^[.][a-zA-Z0-9._-]+$/.test(raw)) {
    return true
  }
  // Standard filename.ext
  if (/^[^\s@/\\]+\.[a-zA-Z0-9_-]+$/.test(raw)) {
    return true
  }
  // Known extensionless files (Dockerfile, Makefile, README, LICENSE, etc.)
  return EXTENSIONLESS_FILE_NAMES.has(raw.toLowerCase())
}

/**
 * Extracts referenced workspace file tokens (@path/to/file, @file.ts, @Dockerfile, @Makefile, @README, @.gitignore).
 */
export function extractReferencedFiles(text: string): string[] {
  const matches = text.matchAll(/(?:^|[\s,，、;；(（[【])@([^\s@,，、;；)）\]】]+)/g)
  const seen = new Set<string>()
  for (const m of matches) {
    const raw = m[1]?.replace(/[),.;:!?，。、；：！？]+$/, '')
    if (raw && isLikelyFileToken(raw)) {
      seen.add(raw)
    }
  }
  return [...seen].slice(0, 8)
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Removes all occurrences of @relPath from prompt text while keeping surrounding whitespace tidy.
 */
export function removeReferencedFileFromText(text: string, relPath: string): string {
  if (!text || !relPath) return text
  const escaped = escapeRegExp(relPath)
  const re = new RegExp(`(^|[\\s,，、;；(（[【])@${escaped}(?=[),.;:!?，。、；：！？]*(?:\\s|$|[\\s,，、;；)）\\]】]))`, 'g')
  return text
    .replace(re, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^[ \t]+/gm, (m) => (m.length > 1 ? m : ''))
    .trimStart()
}

/**
 * Finds the first non-disabled item index for keyboard-navigable menus; returns -1 if none.
 */
export function findFirstEnabledIndex<T extends { disabled?: boolean }>(items: readonly T[]): number {
  return items.findIndex((item) => !item.disabled)
}

/**
 * Circularly advances to the next non-disabled item index; returns -1 if all items are disabled.
 */
export function findNextEnabledIndex<T extends { disabled?: boolean }>(
  items: readonly T[],
  currentIndex: number,
  direction: 1 | -1
): number {
  const len = items.length
  if (len === 0) return -1
  const start = currentIndex < 0 || currentIndex >= len ? (direction === 1 ? -1 : 0) : currentIndex
  for (let step = 1; step <= len; step++) {
    const idx = (start + direction * step + len * 2) % len
    if (!items[idx]?.disabled) return idx
  }
  return -1
}

export function formatHandoffBytes(size: number): string {
  if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`
  if (size >= 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${size} B`
}
