/**
 * Immutable Undo/Redo command history stack for Patchbay's Canvas 2D
 * image annotation engine.
 *
 * Pure ES2023 (zero React/DOM dependency).
 */

import {
  MAX_ANNOTATION_HISTORY,
  type AnnotationOp,
  type ImagePoint
} from './annotationTypes'

export interface AnnotationHistoryState {
  readonly past: readonly (readonly AnnotationOp[])[]
  readonly present: readonly AnnotationOp[]
  readonly future: readonly (readonly AnnotationOp[])[]
  readonly initialSnapshot: readonly AnnotationOp[]
  readonly maxHistory: number
}

function clonePoint(point: ImagePoint): ImagePoint {
  return { x: point.x, y: point.y }
}

export function cloneAnnotationOp(op: AnnotationOp): AnnotationOp {
  switch (op.tool) {
    case 'arrow':
      return {
        ...op,
        start: clonePoint(op.start),
        end: clonePoint(op.end)
      }
    case 'rect':
      return { ...op }
    case 'pen':
      return {
        ...op,
        points: op.points.map(clonePoint)
      }
    case 'number':
      return {
        ...op,
        center: clonePoint(op.center)
      }
    case 'text':
      return {
        ...op,
        position: clonePoint(op.position)
      }
    case 'mosaic':
      return { ...op }
  }
}

export function cloneAnnotationOps(ops: readonly AnnotationOp[]): readonly AnnotationOp[] {
  return ops.map(cloneAnnotationOp)
}

function pointsEqual(a: ImagePoint, b: ImagePoint): boolean {
  return a.x === b.x && a.y === b.y
}

export function areAnnotationOpsEqual(a: AnnotationOp, b: AnnotationOp): boolean {
  if (a === b) return true
  if (a.id !== b.id || a.tool !== b.tool) return false

  switch (a.tool) {
    case 'arrow': {
      const other = b as typeof a
      return (
        a.color === other.color &&
        a.strokeWidth === other.strokeWidth &&
        pointsEqual(a.start, other.start) &&
        pointsEqual(a.end, other.end)
      )
    }
    case 'rect': {
      const other = b as typeof a
      return (
        a.color === other.color &&
        a.strokeWidth === other.strokeWidth &&
        a.x === other.x &&
        a.y === other.y &&
        a.width === other.width &&
        a.height === other.height
      )
    }
    case 'pen': {
      const other = b as typeof a
      if (
        a.color !== other.color ||
        a.strokeWidth !== other.strokeWidth ||
        a.points.length !== other.points.length
      ) {
        return false
      }
      for (let i = 0; i < a.points.length; i += 1) {
        if (!pointsEqual(a.points[i]!, other.points[i]!)) return false
      }
      return true
    }
    case 'number': {
      const other = b as typeof a
      return (
        a.color === other.color &&
        a.index === other.index &&
        a.radius === other.radius &&
        pointsEqual(a.center, other.center)
      )
    }
    case 'text': {
      const other = b as typeof a
      return (
        a.color === other.color &&
        a.fontSize === other.fontSize &&
        a.text === other.text &&
        pointsEqual(a.position, other.position)
      )
    }
    case 'mosaic': {
      const other = b as typeof a
      return (
        a.x === other.x &&
        a.y === other.y &&
        a.width === other.width &&
        a.height === other.height &&
        a.blockSize === other.blockSize
      )
    }
  }
}

export function areAnnotationOpListsEqual(
  a: readonly AnnotationOp[],
  b: readonly AnnotationOp[]
): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (!areAnnotationOpsEqual(a[i]!, b[i]!)) return false
  }
  return true
}

function appendToPast(
  past: readonly (readonly AnnotationOp[])[],
  snapshot: readonly AnnotationOp[],
  maxHistory: number
): readonly (readonly AnnotationOp[])[] {
  const limit = Math.max(1, Math.floor(maxHistory))
  const next = [...past, snapshot]
  if (next.length <= limit) return next
  return next.slice(next.length - limit)
}

export function createAnnotationHistory(
  initialOps: readonly AnnotationOp[] = [],
  maxHistory = MAX_ANNOTATION_HISTORY
): AnnotationHistoryState {
  const safeMax = Math.max(1, Math.floor(maxHistory || MAX_ANNOTATION_HISTORY))
  const snapshot = cloneAnnotationOps(initialOps)
  return {
    past: [],
    present: snapshot,
    future: [],
    initialSnapshot: snapshot,
    maxHistory: safeMax
  }
}

export function pushAnnotationOp(
  state: AnnotationHistoryState,
  op: AnnotationOp
): AnnotationHistoryState {
  const cloned = cloneAnnotationOp(op)
  return {
    ...state,
    past: appendToPast(state.past, state.present, state.maxHistory),
    present: [...state.present, cloned],
    future: []
  }
}

export function undoAnnotation(state: AnnotationHistoryState): AnnotationHistoryState {
  if (state.past.length === 0) return state
  const previous = state.past[state.past.length - 1]!
  const nextPast = state.past.slice(0, state.past.length - 1)
  return {
    ...state,
    past: nextPast,
    present: previous,
    future: [state.present, ...state.future]
  }
}

export function redoAnnotation(state: AnnotationHistoryState): AnnotationHistoryState {
  if (state.future.length === 0) return state
  const [nextPresent, ...restFuture] = state.future
  if (!nextPresent) return state
  return {
    ...state,
    past: appendToPast(state.past, state.present, state.maxHistory),
    present: nextPresent,
    future: restFuture
  }
}

/**
 * Clears all current annotations as a single undoable step.
 * Calling clearAnnotations when already empty is a no-op (idempotent).
 */
export function clearAnnotations(state: AnnotationHistoryState): AnnotationHistoryState {
  if (state.present.length === 0) return state
  return {
    ...state,
    past: appendToPast(state.past, state.present, state.maxHistory),
    present: [],
    future: []
  }
}

/**
 * Resets the history stack to a fresh baseline (e.g. when switching images or
 * restoring the original unannotated image).
 */
export function resetAnnotationHistory(
  state: AnnotationHistoryState,
  nextOps: readonly AnnotationOp[] = []
): AnnotationHistoryState {
  return createAnnotationHistory(nextOps, state.maxHistory)
}

export function canUndoAnnotation(state: AnnotationHistoryState): boolean {
  return state.past.length > 0
}

export function canRedoAnnotation(state: AnnotationHistoryState): boolean {
  return state.future.length > 0
}

/**
 * Compares the current ops list structurally against initialSnapshot so
 * drawing and undoing back to the initial state reports clean (not dirty).
 */
export function isAnnotationDirty(state: AnnotationHistoryState): boolean {
  return !areAnnotationOpListsEqual(state.present, state.initialSnapshot)
}
