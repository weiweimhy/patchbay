import { createHash } from 'node:crypto'
import type { DiffHunk } from '@shared/types'
import { stripUtf8Bom } from '../files/FileTreeService'

export function splitLinesNormalized(text: string): { lines: string[]; trailingNewline: boolean } {
  const normalized = stripUtf8Bom(text).replace(/\r\n/g, '\n')
  if (!normalized) return { lines: [], trailingNewline: false }
  const trailingNewline = normalized.endsWith('\n')
  const raw = trailingNewline ? normalized.slice(0, -1) : normalized
  return {
    lines: raw.length === 0 ? [''] : raw.split('\n'),
    trailingNewline
  }
}

export function joinLinesWithEnding(
  lines: string[],
  lineEnding: 'CRLF' | 'LF',
  trailingNewline: boolean
): string {
  if (lines.length === 0) return ''
  const sep = lineEnding === 'CRLF' ? '\r\n' : '\n'
  const joined = lines.join(sep)
  return trailingNewline ? `${joined}${sep}` : joined
}

interface DiffOp {
  kind: 'equal' | 'delete' | 'insert'
  oldIndex: number
  newIndex: number
  line: string
}

/**
 * Compute line-level diff operations using bounded LCS (falls back to prefix/suffix hunk
 * when files are very large so memory stays bounded).
 */
function computeLineOps(oldLines: string[], newLines: string[]): DiffOp[] {
  // Trim common prefix and suffix first for speed & memory efficiency
  let prefix = 0
  const minLen = Math.min(oldLines.length, newLines.length)
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++
  }

  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++
  }

  const ops: DiffOp[] = []
  for (let i = 0; i < prefix; i++) {
    ops.push({ kind: 'equal', oldIndex: i, newIndex: i, line: oldLines[i] })
  }

  const a = oldLines.slice(prefix, oldLines.length - suffix)
  const b = newLines.slice(prefix, newLines.length - suffix)
  const n = a.length
  const m = b.length

  if (n > 0 || m > 0) {
    if (n * m > 4_000_000) {
      // Bounded fallback for huge files: emit single middle replacement hunk
      for (let i = 0; i < n; i++) {
        ops.push({ kind: 'delete', oldIndex: prefix + i, newIndex: prefix, line: a[i] })
      }
      for (let j = 0; j < m; j++) {
        ops.push({ kind: 'insert', oldIndex: prefix + n, newIndex: prefix + j, line: b[j] })
      }
    } else {
      const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
      for (let i = n - 1; i >= 0; i--) {
        const row = dp[i]
        const nextRow = dp[i + 1]
        for (let j = m - 1; j >= 0; j--) {
          if (a[i] === b[j]) {
            row[j] = nextRow[j + 1] + 1
          } else {
            row[j] = nextRow[j] >= row[j + 1] ? nextRow[j] : row[j + 1]
          }
        }
      }

      let i = 0
      let j = 0
      while (i < n || j < m) {
        if (i < n && j < m && a[i] === b[j]) {
          ops.push({ kind: 'equal', oldIndex: prefix + i, newIndex: prefix + j, line: a[i] })
          i++
          j++
        } else if (j < m && (i === n || dp[i][j + 1] >= dp[i + 1][j])) {
          ops.push({ kind: 'insert', oldIndex: prefix + i, newIndex: prefix + j, line: b[j] })
          j++
        } else {
          ops.push({ kind: 'delete', oldIndex: prefix + i, newIndex: prefix + j, line: a[i] })
          i++
        }
      }
    }
  }

  const tailOldStart = oldLines.length - suffix
  const tailNewStart = newLines.length - suffix
  for (let k = 0; k < suffix; k++) {
    ops.push({
      kind: 'equal',
      oldIndex: tailOldStart + k,
      newIndex: tailNewStart + k,
      line: oldLines[tailOldStart + k]
    })
  }

  return ops
}

function exactLines(text: string): string[] {
  return stripUtf8Bom(text).match(/[^\n]*\n|[^\n]+$/g) ?? []
}

export function computeDiffHunks(baselineText: string, diskText: string): DiffHunk[] {
  const oldLines = exactLines(baselineText)
  const newLines = exactLines(diskText)
  const ops = computeLineOps(oldLines, newLines)

  const hunks: DiffHunk[] = []
  let i = 0
  let hunkIndex = 0

  while (i < ops.length) {
    if (ops[i].kind === 'equal') {
      i++
      continue
    }

    const firstOp = ops[i]
    const oldStart = firstOp.oldIndex + 1 // 1-based
    const newStart = firstOp.newIndex + 1
    const removedLines: string[] = []
    const addedLines: string[] = []

    while (i < ops.length && ops[i].kind !== 'equal') {
      if (ops[i].kind === 'delete') {
        removedLines.push(ops[i].line.replace(/\r?\n$/, ''))
      } else if (ops[i].kind === 'insert') {
        addedLines.push(ops[i].line.replace(/\r?\n$/, ''))
      }
      i++
    }

    const digest = createHash('sha256').update(JSON.stringify([
      oldLines.slice(oldStart - 1, oldStart - 1 + removedLines.length),
      newLines.slice(newStart - 1, newStart - 1 + addedLines.length)
    ])).digest('hex')
    hunks.push({
      id: `hunk-${hunkIndex}-${oldStart}-${newStart}-${digest}`,
      index: hunkIndex,
      oldStart,
      oldLines: removedLines.length,
      newStart,
      newLines: addedLines.length,
      removedLines,
      addedLines
    })
    hunkIndex++
  }

  return hunks
}

/**
 * Accept a single hunk: forward-patch that hunk into the baseline text so baseline matches disk for that hunk.
 */
export function applyHunkToBaseline(
  baselineText: string,
  diskText: string,
  hunkIndex: number,
  lineEnding: 'CRLF' | 'LF',
  precomputedHunks?: DiffHunk[]
): string {
  const hunks = precomputedHunks ?? computeDiffHunks(baselineText, diskText)
  const target = hunks[hunkIndex]
  if (!target) return baselineText

  const lines = exactLines(baselineText)
  const replacements = exactLines(diskText).slice(target.newStart - 1, target.newStart - 1 + target.newLines)
  return lines.slice(0, target.oldStart - 1).concat(replacements, lines.slice(target.oldStart - 1 + target.oldLines)).join('')
}

/**
 * Revert a single hunk: reverse-patch that hunk on disk text back to baseline content.
 */
export function revertHunkOnDisk(
  baselineText: string,
  diskText: string,
  hunkIndex: number,
  lineEnding: 'CRLF' | 'LF',
  precomputedHunks?: DiffHunk[]
): string {
  const hunks = precomputedHunks ?? computeDiffHunks(baselineText, diskText)
  const target = hunks[hunkIndex]
  if (!target) return diskText

  const lines = exactLines(diskText)
  const replacements = exactLines(baselineText).slice(target.oldStart - 1, target.oldStart - 1 + target.oldLines)
  return lines.slice(0, target.newStart - 1).concat(replacements, lines.slice(target.newStart - 1 + target.newLines)).join('')
}
