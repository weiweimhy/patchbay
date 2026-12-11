import { type Extension, StateEffect, StateField } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView } from '@codemirror/view'
import { unifiedMergeView } from '@codemirror/merge'
import type { DiffHunk } from '@shared/types'
import type { InlineHunkWidgetRenderArgs } from '../../utils/diffInlineHunkControls'

export const setFocusLineEffect = StateEffect.define<number | null>()

export interface InlineHunkActionCallbacks {
  onSelectHunk: (idx: number) => void
  onAcceptHunk: (hunk: DiffHunk, idx: number) => void
  onRevertHunk: (hunk: DiffHunk, idx: number) => void
  onAnnotateHunk?: (hunk: DiffHunk) => void
}

const SVG_NS = 'http://www.w3.org/2000/svg'

function createInlineActionIcon(kind: 'accept' | 'revert'): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', '12')
  svg.setAttribute('height', '12')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2.5')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  svg.classList.add('cm-inline-hunk-btn-icon')

  if (kind === 'accept') {
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', 'M20 6 9 17l-5-5')
    svg.appendChild(path)
  } else {
    const path1 = document.createElementNS(SVG_NS, 'path')
    path1.setAttribute('d', 'M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8')
    const path2 = document.createElementNS(SVG_NS, 'path')
    path2.setAttribute('d', 'M3 3v5h5')
    svg.appendChild(path1)
    svg.appendChild(path2)
  }

  return svg
}

export function renderInlineHunkBarDOM(
  args: InlineHunkWidgetRenderArgs,
  callbacksRef: { current: InlineHunkActionCallbacks }
): HTMLElement {
  const {
    hunk,
    baselineSource,
    displayIdx,
    isActive,
    busy,
    allowRevert,
    revertDisabledReason,
    canAccept,
    canRevert
  } = args

  const bar = document.createElement('div')
  bar.className = isActive ? 'cm-inline-hunk-bar is-active' : 'cm-inline-hunk-bar'
  bar.setAttribute('role', 'toolbar')
  bar.setAttribute('aria-label', `改动块 #${hunk.index + 1} 操作`)
  bar.dataset.hunkIndex = String(hunk.index)
  bar.dataset.hunkId = hunk.id

  const inner = document.createElement('div')
  inner.className = 'cm-inline-hunk-bar-inner'

  const capsule = document.createElement('div')
  capsule.className = 'cm-inline-hunk-capsule'

  const metaBtn = document.createElement('button')
  metaBtn.type = 'button'
  metaBtn.className = 'cm-inline-hunk-meta'
  metaBtn.title = `改动块 #${hunk.index + 1}（L${hunk.newStart} · 点击聚焦）`

  const indexSpan = document.createElement('span')
  indexSpan.className = 'cm-inline-hunk-index'
  indexSpan.textContent = `#${hunk.index + 1}`
  metaBtn.appendChild(indexSpan)

  if (hunk.oldLines > 0) {
    const delSpan = document.createElement('span')
    delSpan.className = 'cm-inline-hunk-stat cm-inline-hunk-stat--del'
    delSpan.textContent = `-${hunk.oldLines}`
    metaBtn.appendChild(delSpan)
  }

  if (hunk.newLines > 0) {
    const addSpan = document.createElement('span')
    addSpan.className = 'cm-inline-hunk-stat cm-inline-hunk-stat--add'
    addSpan.textContent = `+${hunk.newLines}`
    metaBtn.appendChild(addSpan)
  }

  metaBtn.addEventListener('mousedown', (e) => {
    e.stopPropagation()
  })
  metaBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    callbacksRef.current.onSelectHunk(displayIdx)
  })
  capsule.appendChild(metaBtn)

  const divider = document.createElement('span')
  divider.className = 'cm-inline-hunk-divider'
  divider.setAttribute('aria-hidden', 'true')
  capsule.appendChild(divider)

  const actions = document.createElement('div')
  actions.className = 'cm-inline-hunk-actions'

  if (canRevert) {
    const revertBtn = document.createElement('button')
    revertBtn.type = 'button'
    revertBtn.className = 'cm-inline-hunk-btn cm-inline-hunk-btn--revert'
    revertBtn.disabled = busy || !allowRevert
    revertBtn.title = allowRevert
      ? baselineSource === 'vcs'
        ? '撤回此改动块（还原至 VCS HEAD/BASE，自动备份至 trash/ 可 Undo · Alt+Backspace）'
        : '撤回此改动块（恢复至 Baseline，可 Undo · Alt+Backspace）'
      : revertDisabledReason ?? '主机远端安全策略已禁用回撤操作'
    revertBtn.setAttribute('aria-label', `撤回改动块 #${hunk.index + 1}`)
    revertBtn.appendChild(createInlineActionIcon('revert'))
    const label = document.createElement('span')
    label.textContent = '撤回'
    revertBtn.appendChild(label)
    revertBtn.addEventListener('mousedown', (e) => {
      e.stopPropagation()
    })
    revertBtn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      if (!allowRevert) return
      callbacksRef.current.onRevertHunk(hunk, displayIdx)
    })
    actions.appendChild(revertBtn)
  }

  if (canAccept) {
    const acceptBtn = document.createElement('button')
    acceptBtn.type = 'button'
    acceptBtn.className = 'cm-inline-hunk-btn cm-inline-hunk-btn--accept'
    acceptBtn.disabled = busy
    acceptBtn.title = '接受此改动块（合并进 Baseline · Alt+Enter）'
    acceptBtn.setAttribute('aria-label', `接受改动块 #${hunk.index + 1}`)
    acceptBtn.appendChild(createInlineActionIcon('accept'))
    const label = document.createElement('span')
    label.textContent = '接受'
    acceptBtn.appendChild(label)
    acceptBtn.addEventListener('mousedown', (e) => {
      e.stopPropagation()
    })
    acceptBtn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      callbacksRef.current.onAcceptHunk(hunk, displayIdx)
    })
    actions.appendChild(acceptBtn)
  }

  const commentBtn = document.createElement('button')
  commentBtn.type = 'button'
  commentBtn.className = 'cm-inline-hunk-btn cm-inline-hunk-btn--comment'
  commentBtn.title = `对改动块 #${hunk.index + 1} 添加审阅批注`
  commentBtn.setAttribute('aria-label', `对改动块 #${hunk.index + 1} 添加审阅批注`)
  const commentLabel = document.createElement('span')
  commentLabel.textContent = '批注'
  commentBtn.appendChild(commentLabel)
  commentBtn.addEventListener('mousedown', (e) => {
    e.stopPropagation()
  })
  commentBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    callbacksRef.current.onAnnotateHunk?.(hunk)
  })
  actions.appendChild(commentBtn)

  capsule.appendChild(actions)
  inner.appendChild(capsule)
  bar.appendChild(inner)
  return bar
}

export const hunkFocusLineField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none
  },
  update(decorations, tr) {
    let next = decorations.map(tr.changes)
    for (const effect of tr.effects) {
      if (effect.is(setFocusLineEffect)) {
        const lineNo = effect.value
        if (lineNo === null || lineNo < 1 || lineNo > tr.state.doc.lines) {
          next = Decoration.none
        } else {
          const line = tr.state.doc.line(lineNo)
          next = Decoration.set([
            Decoration.line({ class: 'cm-hunk-focus-line' }).range(line.from)
          ])
        }
      }
    }
    return next
  },
  provide: (field) => EditorView.decorations.from(field)
})

export function buildUnifiedMergeExtension(
  originalText: string,
  collapseUnchanged: boolean
): Extension {
  return unifiedMergeView({
    original: originalText,
    mergeControls: false,
    highlightChanges: true,
    gutter: true,
    ...(collapseUnchanged ? { collapseUnchanged: { margin: 3, minSize: 4 } } : {})
  })
}

export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) {
    return false
  }
  if (target.isContentEditable) return true
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

export function isDiffRootVisible(root: HTMLElement | null): boolean {
  if (!root || !root.isConnected) return false
  if (root.closest('.app-shell.right-collapsed, [aria-hidden="true"], [hidden]')) return false
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(root)
    if (style.display === 'none' || style.visibility === 'hidden') return false
  }
  return true
}
