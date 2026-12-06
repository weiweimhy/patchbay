export interface MenuNavigableItem {
  disabled?: boolean
}

export interface MenuPosition {
  left: number
  top: number
  flippedX: boolean
  flippedY: boolean
}

export interface RectLike {
  left: number
  right: number
  top: number
  bottom: number
}

export function findFirstEnabledIndex(items: ReadonlyArray<MenuNavigableItem>): number {
  for (let i = 0; i < items.length; i++) {
    if (!items[i].disabled) return i
  }
  return -1
}

export function findLastEnabledIndex(items: ReadonlyArray<MenuNavigableItem>): number {
  for (let i = items.length - 1; i >= 0; i--) {
    if (!items[i].disabled) return i
  }
  return -1
}

/**
 * Returns the next enabled item index in `direction` (+1 down, -1 up), wrapping around
 * and skipping all disabled items. Returns -1 if no enabled items exist.
 */
export function getNextEnabledIndex(
  items: ReadonlyArray<MenuNavigableItem>,
  currentIndex: number,
  direction: 1 | -1
): number {
  const len = items.length
  if (len === 0) return -1

  if (currentIndex < 0 || currentIndex >= len) {
    return direction === 1 ? findFirstEnabledIndex(items) : findLastEnabledIndex(items)
  }

  for (let step = 1; step <= len; step++) {
    const candidate = (currentIndex + direction * step + len) % len
    if (!items[candidate].disabled) {
      return candidate
    }
  }
  return -1
}

/**
 * Positions a context menu around (anchorX, anchorY), preferring to flip left and/or up
 * when near the right or bottom viewport edge, then clamping strictly within viewport padding.
 */
export function computeFlippedMenuPosition(
  anchorX: number,
  anchorY: number,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  padding = 8
): MenuPosition {
  const safeWidth = Math.max(0, Math.round(menuWidth))
  const safeHeight = Math.max(0, Math.round(menuHeight))
  const maxLeft = Math.max(padding, Math.round(viewportWidth) - safeWidth - padding)
  const maxTop = Math.max(padding, Math.round(viewportHeight) - safeHeight - padding)

  let rawLeft = Math.round(anchorX)
  let flippedX = false
  if (rawLeft + safeWidth + padding > viewportWidth) {
    const candidateLeft = Math.round(anchorX) - safeWidth
    if (candidateLeft >= padding || candidateLeft > viewportWidth - (rawLeft + safeWidth)) {
      rawLeft = candidateLeft
      flippedX = true
    }
  }

  let rawTop = Math.round(anchorY)
  let flippedY = false
  if (rawTop + safeHeight + padding > viewportHeight) {
    const candidateTop = Math.round(anchorY) - safeHeight
    if (candidateTop >= padding || candidateTop > viewportHeight - (rawTop + safeHeight)) {
      rawTop = candidateTop
      flippedY = true
    }
  }

  return {
    left: Math.min(Math.max(padding, rawLeft), maxLeft),
    top: Math.min(Math.max(padding, rawTop), maxTop),
    flippedX,
    flippedY
  }
}

/**
 * Positions a single-level submenu adjacent to its parent menu item, preferring right/down
 * and flipping left/up when near viewport edges.
 */
export function computeSubmenuPosition(
  parentRect: RectLike,
  subWidth: number,
  subHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  padding = 8,
  overlapX = 2,
  offsetY = 4
): MenuPosition {
  const safeWidth = Math.max(0, Math.round(subWidth))
  const safeHeight = Math.max(0, Math.round(subHeight))
  const maxLeft = Math.max(padding, Math.round(viewportWidth) - safeWidth - padding)
  const maxTop = Math.max(padding, Math.round(viewportHeight) - safeHeight - padding)

  const rightCandidate = Math.round(parentRect.right) - overlapX
  const leftCandidate = Math.round(parentRect.left) - safeWidth + overlapX
  let rawLeft = rightCandidate
  let flippedX = false
  if (rightCandidate + safeWidth + padding > viewportWidth && leftCandidate >= padding) {
    rawLeft = leftCandidate
    flippedX = true
  } else if (
    rightCandidate + safeWidth + padding > viewportWidth &&
    Math.round(parentRect.left) > viewportWidth - Math.round(parentRect.right)
  ) {
    rawLeft = leftCandidate
    flippedX = true
  }

  const downCandidate = Math.round(parentRect.top) - offsetY
  const upCandidate = Math.round(parentRect.bottom) - safeHeight + offsetY
  let rawTop = downCandidate
  let flippedY = false
  if (downCandidate + safeHeight + padding > viewportHeight) {
    if (upCandidate >= padding || Math.round(parentRect.bottom) > viewportHeight - Math.round(parentRect.top)) {
      rawTop = upCandidate
      flippedY = true
    }
  }

  return {
    left: Math.min(Math.max(padding, rawLeft), maxLeft),
    top: Math.min(Math.max(padding, rawTop), maxTop),
    flippedX,
    flippedY
  }
}
