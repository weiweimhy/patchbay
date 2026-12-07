import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearModalEscapeStack,
  getModalEscapeStackSize,
  pushModalEscape,
  setModalEscapeTargetForTest,
  triggerTopModalEscape,
  type EscapeEventTargetLike,
  type EscapeKeyEventLike
} from '@renderer/utils/modalEscapeStack'
import {
  createDialogStore,
  createToastStore,
  MAX_TOAST_COUNT
} from '@renderer/utils/uiPrimitiveStores'

function findDuplicateTopLevelSelectors(css: string): Array<[string, number[]]> {
  const lines = css.split(/\r?\n/)
  const seen = new Map<string, number[]>()
  let depth = 0
  let inComment = false
  let buf = ''
  let bufStart = 1

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    let clean = ''
    for (let j = 0; j < line.length; j++) {
      if (!inComment && line[j] === '/' && line[j + 1] === '*') {
        inComment = true
        j++
        continue
      }
      if (inComment && line[j] === '*' && line[j + 1] === '/') {
        inComment = false
        j++
        continue
      }
      if (!inComment) clean += line[j]
    }
    for (let j = 0; j < clean.length; j++) {
      const ch = clean[j]
      if (ch === '{') {
        const sel = buf.replace(/\s+/g, ' ').trim()
        if (depth === 0 && sel && !sel.startsWith('@')) {
          for (const part of sel
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)) {
            const list = seen.get(part) ?? []
            list.push(bufStart)
            seen.set(part, list)
          }
        }
        buf = ''
        depth++
      } else if (ch === '}') {
        depth = Math.max(0, depth - 1)
        if (depth === 0) {
          buf = ''
          bufStart = i + 1
        }
      } else if (depth === 0) {
        if (!buf.trim() && ch.trim()) bufStart = i + 1
        buf += ch
      }
    }
    if (depth === 0 && buf) buf += ' '
  }

  return [...seen.entries()].filter(([, locs]) => locs.length > 1)
}

function createFakeEscapeTarget(): EscapeEventTargetLike & {
  listeners: Set<(event: EscapeKeyEventLike) => void>
  dispatchKey(event: Partial<EscapeKeyEventLike> & { key: string }): {
    prevented: boolean
    stopped: boolean
  }
} {
  const listeners = new Set<(event: EscapeKeyEventLike) => void>()
  return {
    listeners,
    addEventListener(_type, listener) {
      listeners.add(listener)
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener)
    },
    dispatchKey(partial) {
      let prevented = false
      let stopped = false
      const event: EscapeKeyEventLike = {
        key: partial.key,
        defaultPrevented: partial.defaultPrevented ?? false,
        isComposing: partial.isComposing ?? false,
        preventDefault() {
          prevented = true
        },
        stopPropagation() {
          stopped = true
        }
      }
      for (const listener of [...listeners]) {
        listener(event)
      }
      return { prevented, stopped }
    }
  }
}

describe('P5.1 UI Primitives: dialogStore, toastStore, modalEscapeStack & Obsidian CSS Tokens', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    clearModalEscapeStack()
    setModalEscapeTargetForTest(null)
  })

  afterEach(() => {
    clearModalEscapeStack()
    setModalEscapeTargetForTest(null)
    vi.useRealTimers()
  })

  describe('dialogStore & confirmAction', () => {
    it('resolves confirm/cancel promises with normalized defaults and details', async () => {
      const store = createDialogStore()

      const p1 = store.getState().confirm({
        title: '删除会话',
        message: '确认删除该会话？',
        details: ['  src/a.ts  ', '', '  src/b.ts '],
        tone: 'danger'
      })

      const active1 = store.getState().active
      expect(active1).toBeTruthy()
      expect(active1?.tone).toBe('danger')
      expect(active1?.confirmLabel).toBe('确认删除')
      expect(active1?.cancelLabel).toBe('取消')
      expect(active1?.details).toEqual(['src/a.ts', 'src/b.ts'])

      store.getState().resolveActive(true)
      await expect(p1).resolves.toBe(true)
      expect(store.getState().active).toBeNull()

      const p2 = store.getState().confirm({
        title: '保存更改',
        message: '是否继续？',
        details: '仅影响当前会话'
      })
      expect(store.getState().active?.tone).toBe('primary')
      expect(store.getState().active?.confirmLabel).toBe('确认')
      expect(store.getState().active?.details).toEqual(['仅影响当前会话'])

      store.getState().resolveActive(false)
      await expect(p2).resolves.toBe(false)
    })

    it('queues concurrent confirm requests in FIFO order and resolves all on reset()', async () => {
      const store = createDialogStore()

      const p1 = store.getState().confirm({ title: 'First', message: 'm1' })
      const p2 = store.getState().confirm({ title: 'Second', message: 'm2' })
      const p3 = store.getState().confirm({ title: 'Third', message: 'm3' })

      expect(store.getState().active?.title).toBe('First')
      expect(store.getState().queue.map((q) => q.title)).toEqual(['Second', 'Third'])

      store.getState().resolveActive(true)
      await expect(p1).resolves.toBe(true)
      expect(store.getState().active?.title).toBe('Second')
      expect(store.getState().queue.map((q) => q.title)).toEqual(['Third'])

      // Reset resolves active + queued safely with false
      store.getState().reset()
      await expect(p2).resolves.toBe(false)
      await expect(p3).resolves.toBe(false)
      expect(store.getState().active).toBeNull()
      expect(store.getState().queue).toEqual([])
    })

    it('invokes checkbox.onConfirmed only when confirmed and ignores cancel/reset/blank labels', async () => {
      const store = createDialogStore()
      const onConfirmed1 = vi.fn()

      const p1 = store.getState().confirm({
        title: '删除会话',
        message: '确认删除？',
        tone: 'danger',
        checkbox: {
          label: '  不再提示  ',
          defaultChecked: false,
          onConfirmed: onConfirmed1
        }
      })

      expect(store.getState().active?.checkbox?.label).toBe('不再提示')
      expect(store.getState().active?.checkbox?.defaultChecked).toBe(false)

      // Cancel must NOT trigger onConfirmed even if checkboxChecked=true is passed
      store.getState().resolveActive(false, true)
      await expect(p1).resolves.toBe(false)
      expect(onConfirmed1).not.toHaveBeenCalled()

      const onConfirmed2 = vi.fn()
      const p2 = store.getState().confirm({
        title: '删除会话',
        message: '确认删除？',
        tone: 'danger',
        checkbox: {
          label: '不再提示',
          onConfirmed: onConfirmed2
        }
      })
      store.getState().resolveActive(true, true)
      await expect(p2).resolves.toBe(true)
      expect(onConfirmed2).toHaveBeenCalledTimes(1)
      expect(onConfirmed2).toHaveBeenCalledWith(true)

      const onConfirmed3 = vi.fn()
      const p3 = store.getState().confirm({
        title: '删除会话',
        message: '确认删除？',
        checkbox: {
          label: '不再提示',
          onConfirmed: onConfirmed3
        }
      })
      store.getState().reset()
      await expect(p3).resolves.toBe(false)
      expect(onConfirmed3).not.toHaveBeenCalled()

      // Whitespace-only checkbox label normalizes to null
      const p4 = store.getState().confirm({
        title: '测试',
        message: '空白复选框标签',
        checkbox: { label: '   ' }
      })
      expect(store.getState().active?.checkbox).toBeNull()
      store.getState().resolveActive(true)
      await expect(p4).resolves.toBe(true)
    })
  })

  describe('toastStore', () => {
    it('enforces max queue length of 4 by evicting oldest toasts', () => {
      const store = createToastStore()
      for (let i = 1; i <= 6; i++) {
        store.getState().pushToast({ message: `Toast #${i}`, tone: 'info', durationMs: 5000 })
      }
      const list = store.getState().toasts
      expect(list).toHaveLength(MAX_TOAST_COUNT)
      expect(list.map((t) => t.message)).toEqual(['Toast #3', 'Toast #4', 'Toast #5', 'Toast #6'])
      store.getState().clearToasts()
    })

    it('pauses auto-dismiss on hover and resumes for the remaining duration', () => {
      const store = createToastStore()
      const id = store
        .getState()
        .pushToast({ message: '已复制路径', tone: 'success', durationMs: 3000 })
      expect(store.getState().toasts).toHaveLength(1)

      vi.advanceTimersByTime(1000)
      store.getState().pauseToast(id)
      expect(store.getState().toasts[0]?.paused).toBe(true)
      expect(store.getState().toasts[0]?.remainingMs).toBe(2000)

      // Advancing far beyond original duration while paused must not dismiss
      vi.advanceTimersByTime(10_000)
      expect(store.getState().toasts).toHaveLength(1)

      store.getState().resumeToast(id)
      expect(store.getState().toasts[0]?.paused).toBe(false)

      vi.advanceTimersByTime(1999)
      expect(store.getState().toasts).toHaveLength(1)

      vi.advanceTimersByTime(1)
      expect(store.getState().toasts).toHaveLength(0)
    })

    it('supports manual dismiss, action payloads, persistent durationMs=0, and explicit id replacement', () => {
      const store = createToastStore()
      const onAction = vi.fn()
      const persistentId = store.getState().pushToast({
        id: 'sync-banner',
        message: '持久提示',
        tone: 'warn',
        durationMs: 0,
        action: { label: '去配置 IDE', onClick: onAction }
      })
      vi.advanceTimersByTime(60_000)
      expect(store.getState().toasts).toHaveLength(1)
      expect(store.getState().toasts[0]?.action?.label).toBe('去配置 IDE')

      store
        .getState()
        .pushToast({ id: 'sync-banner', message: '已更新提示', tone: 'info', durationMs: 0 })
      expect(store.getState().toasts).toHaveLength(1)
      expect(store.getState().toasts[0]?.message).toBe('已更新提示')

      store.getState().dismissToast(persistentId)
      expect(store.getState().toasts).toHaveLength(0)
    })
  })

  describe('modalEscapeStack (LIFO single-layer Escape)', () => {
    it('invokes only the top-most layer per trigger and supports out-of-order cleanup', () => {
      const calls: string[] = []
      const popA = pushModalEscape(() => calls.push('A'))
      const popB = pushModalEscape(() => calls.push('B'))
      const popC = pushModalEscape(() => calls.push('C'))

      expect(getModalEscapeStackSize()).toBe(3)
      expect(triggerTopModalEscape()).toBe(true)
      expect(calls).toEqual(['C'])

      // Removing middle entry B leaves C on top, then removing C exposes A
      popB()
      expect(getModalEscapeStackSize()).toBe(2)
      expect(triggerTopModalEscape()).toBe(true)
      expect(calls).toEqual(['C', 'C'])

      popC()
      popC() // idempotent
      expect(getModalEscapeStackSize()).toBe(1)
      expect(triggerTopModalEscape()).toBe(true)
      expect(calls).toEqual(['C', 'C', 'A'])

      popA()
      expect(getModalEscapeStackSize()).toBe(0)
      expect(triggerTopModalEscape()).toBe(false)
    })

    it('attaches and detaches window keydown listener lazily and ignores composing/defaultPrevented Escape', () => {
      const fakeWindow = createFakeEscapeTarget()
      setModalEscapeTargetForTest(fakeWindow)
      expect(fakeWindow.listeners.size).toBe(0)

      const closed: string[] = []
      const popOuter = pushModalEscape(() => closed.push('outer'))
      expect(fakeWindow.listeners.size).toBe(1)

      const popInner = pushModalEscape(() => closed.push('inner'))

      // IME composing Escape must be ignored
      const composingRes = fakeWindow.dispatchKey({ key: 'Escape', isComposing: true })
      expect(composingRes.prevented).toBe(false)
      expect(closed).toEqual([])

      // Already-handled Escape must be ignored
      const preventedRes = fakeWindow.dispatchKey({ key: 'Escape', defaultPrevented: true })
      expect(preventedRes.prevented).toBe(false)
      expect(closed).toEqual([])

      // Real Escape closes ONLY inner layer
      const innerRes = fakeWindow.dispatchKey({ key: 'Escape' })
      expect(innerRes.prevented).toBe(true)
      expect(innerRes.stopped).toBe(true)
      expect(closed).toEqual(['inner'])

      popInner()
      popOuter()
      expect(fakeWindow.listeners.size).toBe(0)
    })
  })

  describe('Obsidian CSS tokens, dead-class elimination, focus-visible & host wiring', () => {
    const stylesPath = path.resolve(__dirname, '../src/renderer/styles.css')
    const mobileCssPath = path.resolve(__dirname, '../src/renderer/mobile/mobile.css')
    const appPath = path.resolve(__dirname, '../src/renderer/App.tsx')
    const modalShellPath = path.resolve(__dirname, '../src/renderer/components/ModalShell.tsx')
    const confirmHostPath = path.resolve(
      __dirname,
      '../src/renderer/components/ConfirmDialogHost.tsx'
    )
    const toastHostPath = path.resolve(__dirname, '../src/renderer/components/ToastHost.tsx')
    const contextMenuStorePath = path.resolve(
      __dirname,
      '../src/renderer/stores/contextMenuStore.ts'
    )
    const contextMenuHostPath = path.resolve(
      __dirname,
      '../src/renderer/components/ContextMenuHost.tsx'
    )

    it('defines unified Obsidian semantic & z-index tokens in styles.css :root', () => {
      const css = fs.readFileSync(stylesPath, 'utf8')
      const requiredTokens = [
        '--surface-overlay:',
        '--surface-elevated:',
        '--tone-info-bg:',
        '--tone-info-border:',
        '--tone-info-text:',
        '--tone-success-bg:',
        '--tone-success-border:',
        '--tone-success-text:',
        '--tone-warn-bg:',
        '--tone-warn-border:',
        '--tone-warn-text:',
        '--tone-danger-bg:',
        '--tone-danger-border:',
        '--tone-danger-text:',
        '--z-sticky: 10;',
        '--z-resizer: 15;',
        '--z-popover: 65;',
        '--z-drawer: 850;',
        '--z-modal: 900;',
        '--z-confirm: 960;',
        '--z-toast: 1150;',
        '--z-menu: 1200;'
      ]
      for (const token of requiredTokens) {
        expect(css, `Missing CSS token: ${token}`).toContain(token)
      }
    })

    it('eliminates the 5 dead CSS classes, merges all duplicate selectors, removes button:active shift, and adds :focus-visible', () => {
      const css = fs.readFileSync(stylesPath, 'utf8')
      for (const dead of [
        '.sidebar-section',
        '.row-actions.always-visible',
        '.context-bar',
        '.context-track',
        '.context-fill'
      ]) {
        expect(css, `Dead CSS class still present: ${dead}`).not.toContain(dead)
      }

      expect(findDuplicateTopLevelSelectors(css)).toEqual([])
      expect(css).not.toContain('button:active')
      expect(css).toMatch(/:focus-visible\s*\{[\s\S]*outline:\s*2px solid var\(--accent\);/)
    })

    it('aligns P2-P4 styles.css and mobile.css to Obsidian tokens and moves .remote-desktop-strip out of mobile.css', () => {
      const css = fs.readFileSync(stylesPath, 'utf8')
      const mobileCss = fs.readFileSync(mobileCssPath, 'utf8')

      const p2Start = css.indexOf('/* Cross-Agent Workflow Canvas')
      const p2End = css.indexOf('Two-Column Settings Center')
      expect(p2Start).toBeGreaterThan(0)
      expect(p2End).toBeGreaterThan(p2Start)
      const p2Slice = css.slice(p2Start, p2End)

      const tailwindColorRe =
        /rgba\(\s*(?:59,\s*130,\s*246|34,\s*197,\s*94|239,\s*68,\s*68|245,\s*158,\s*11|168,\s*85,\s*247)\b|#(3b82f6|22c55e|ef4444|f59e0b|a855f7|93c5fd|bfdbfe|86efac|bbf7d0|fca5a5|fecaca|fcd34d|fde68a|d8b4fe)\b/i
      expect(p2Slice).not.toMatch(tailwindColorRe)

      expect(mobileCss).not.toContain('#0f1117')
      expect(mobileCss).not.toMatch(tailwindColorRe)
      expect(mobileCss).not.toContain('.remote-desktop-strip')
      expect(css).toContain('.remote-desktop-strip')
    })

    it('wires ConfirmDialogHost, ToastHost, ModalShell, and contextMenuStore.showIdeToast forwarding', () => {
      const appSrc = fs.readFileSync(appPath, 'utf8')
      const modalShellSrc = fs.readFileSync(modalShellPath, 'utf8')
      const confirmHostSrc = fs.readFileSync(confirmHostPath, 'utf8')
      const toastHostSrc = fs.readFileSync(toastHostPath, 'utf8')
      const contextMenuStoreSrc = fs.readFileSync(contextMenuStorePath, 'utf8')
      const contextMenuHostSrc = fs.readFileSync(contextMenuHostPath, 'utf8')

      expect(appSrc).toContain('<ConfirmDialogHost />')
      expect(appSrc).toContain('<ToastHost />')
      expect(modalShellSrc).toContain('aria-modal="true"')
      expect(modalShellSrc).toContain('pushModalEscape')
      expect(confirmHostSrc).toContain('ModalShell')
      expect(confirmHostSrc).toContain('zIndexVar="confirm"')
      expect(toastHostSrc).toContain('pauseToast')
      expect(toastHostSrc).toContain('resumeToast')
      expect(contextMenuStoreSrc).toContain('showIdeToast(')
      expect(contextMenuStoreSrc).toContain('pushToast(')
      expect(contextMenuStoreSrc).toContain('dismissToast(')
      expect(contextMenuHostSrc).toContain('pushModalEscape')
      expect(contextMenuHostSrc).not.toContain('ide-toast')
    })
  })
})
