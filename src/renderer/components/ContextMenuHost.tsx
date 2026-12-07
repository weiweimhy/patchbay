import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Check, ChevronRight } from 'lucide-react'
import { useContextMenuStore, type ContextMenuItem } from '../stores/contextMenuStore'
import {
  computeFlippedMenuPosition,
  computeSubmenuPosition,
  findFirstEnabledIndex,
  findLastEnabledIndex,
  getNextEnabledIndex
} from '../utils/contextMenuHelpers'
import { pushModalEscape } from '../utils/modalEscapeStack'

function hasSubmenu(item: ContextMenuItem | undefined): boolean {
  return Boolean(item && !item.disabled && item.children && item.children.length > 0)
}

export const ContextMenuHost: React.FC = () => {
  const menu = useContextMenuStore((s) => s.menu)
  const closeMenu = useContextMenuStore((s) => s.closeMenu)

  const menuIdPrefix = useId()
  const menuRef = useRef<HTMLDivElement | null>(null)
  const submenuRef = useRef<HTMLDivElement | null>(null)
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])
  const subItemRefs = useRef<Array<HTMLButtonElement | null>>([])
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const skipFocusRestoreRef = useRef(false)
  const openSubmenuIndexRef = useRef<number | null>(null)

  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 })
  const [subPos, setSubPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 })
  const [activeIndex, setActiveIndex] = useState<number>(-1)
  const [openSubmenuIndex, setOpenSubmenuIndex] = useState<number | null>(null)
  const [subActiveIndex, setSubActiveIndex] = useState<number>(-1)

  openSubmenuIndexRef.current = openSubmenuIndex

  const submenuItems =
    menu && openSubmenuIndex !== null ? menu.items[openSubmenuIndex]?.children ?? null : null

  const executeItem = useCallback(
    (item: ContextMenuItem | undefined) => {
      if (!item || item.disabled || !item.onSelect) return
      skipFocusRestoreRef.current = true
      closeMenu()
      void item.onSelect()
    },
    [closeMenu]
  )

  // Reset navigation state & manage focus capture / restoration on menu open/close
  useEffect(() => {
    if (!menu) return

    skipFocusRestoreRef.current = false
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    itemRefs.current = []
    subItemRefs.current = []
    setActiveIndex(-1)
    setOpenSubmenuIndex(null)
    setSubActiveIndex(-1)

    const rafId = window.requestAnimationFrame(() => {
      try {
        menuRef.current?.focus({ preventScroll: true })
      } catch {
        // ignore focus errors
      }
    })

    return () => {
      window.cancelAnimationFrame(rafId)
      if (!skipFocusRestoreRef.current) {
        const prev = previousFocusRef.current
        if (prev && prev.isConnected) {
          try {
            prev.focus({ preventScroll: true })
          } catch {
            // ignore focus errors
          }
        }
      }
      previousFocusRef.current = null
    }
  }, [menu])

  // Position root menu with edge-flipping
  useLayoutEffect(() => {
    if (!menu) return
    const width = menuRef.current?.offsetWidth ?? 240
    const height = menuRef.current?.offsetHeight ?? Math.max(48, menu.items.length * 32 + 28)
    const computed = computeFlippedMenuPosition(
      menu.x,
      menu.y,
      width,
      height,
      window.innerWidth,
      window.innerHeight
    )
    setPos({ left: computed.left, top: computed.top })
  }, [menu])

  // Position open single-level submenu relative to its parent trigger button
  useLayoutEffect(() => {
    if (!menu || openSubmenuIndex === null || !submenuItems?.length) return
    const parentBtn = itemRefs.current[openSubmenuIndex]
    if (!parentBtn) return
    const parentRect = parentBtn.getBoundingClientRect()
    const subWidth = submenuRef.current?.offsetWidth ?? 200
    const subHeight = submenuRef.current?.offsetHeight ?? Math.max(40, submenuItems.length * 32 + 12)
    const computed = computeSubmenuPosition(
      parentRect,
      subWidth,
      subHeight,
      window.innerWidth,
      window.innerHeight
    )
    setSubPos({ left: computed.left, top: computed.top })
  }, [menu, openSubmenuIndex, submenuItems, pos])

  // Keep keyboard-highlighted item scrolled into view for tall scrollable menus
  useEffect(() => {
    if (activeIndex < 0) return
    itemRefs.current[activeIndex]?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIndex])

  useEffect(() => {
    if (subActiveIndex < 0) return
    subItemRefs.current[subActiveIndex]?.scrollIntoView?.({ block: 'nearest' })
  }, [subActiveIndex])

  // Outside click, capture-phase external scroll, resize, blur, and LIFO Escape stack
  useEffect(() => {
    if (!menu) return

    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (target && menuRef.current?.contains(target)) return
      if (target && submenuRef.current?.contains(target)) return
      skipFocusRestoreRef.current = true
      closeMenu()
    }

    const onScroll = (e: Event) => {
      const target = e.target as Node | null
      if (target && menuRef.current?.contains(target)) return
      if (target && submenuRef.current?.contains(target)) return
      skipFocusRestoreRef.current = true
      closeMenu()
    }

    const onDismiss = () => {
      skipFocusRestoreRef.current = true
      closeMenu()
    }

    const popEscape = pushModalEscape(() => {
      if (openSubmenuIndexRef.current !== null) {
        setOpenSubmenuIndex(null)
        setSubActiveIndex(-1)
        try {
          menuRef.current?.focus({ preventScroll: true })
        } catch {
          // ignore
        }
        return
      }
      closeMenu()
    })

    window.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onDismiss)
    window.addEventListener('blur', onDismiss)
    return () => {
      popEscape()
      window.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onDismiss)
      window.removeEventListener('blur', onDismiss)
    }
  }, [menu, closeMenu])

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!menu || e.nativeEvent.isComposing) return

    if (e.key === 'Tab') {
      e.preventDefault()
      e.stopPropagation()
      return
    }

    const inSubmenu = Boolean(submenuItems && submenuItems.length > 0 && subActiveIndex >= 0)

    if (inSubmenu && submenuItems) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setSubActiveIndex((prev) => getNextEnabledIndex(submenuItems, prev, 1))
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setSubActiveIndex((prev) => getNextEnabledIndex(submenuItems, prev, -1))
        return
      }
      if (e.key === 'Home') {
        e.preventDefault()
        setSubActiveIndex(findFirstEnabledIndex(submenuItems))
        return
      }
      if (e.key === 'End') {
        e.preventDefault()
        setSubActiveIndex(findLastEnabledIndex(submenuItems))
        return
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        setOpenSubmenuIndex(null)
        setSubActiveIndex(-1)
        return
      }
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        executeItem(submenuItems[subActiveIndex])
        return
      }
      return
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setOpenSubmenuIndex(null)
      setSubActiveIndex(-1)
      setActiveIndex((prev) => getNextEnabledIndex(menu.items, prev, 1))
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      setOpenSubmenuIndex(null)
      setSubActiveIndex(-1)
      setActiveIndex((prev) => getNextEnabledIndex(menu.items, prev, -1))
      return
    }
    if (e.key === 'Home') {
      e.preventDefault()
      setOpenSubmenuIndex(null)
      setSubActiveIndex(-1)
      setActiveIndex(findFirstEnabledIndex(menu.items))
      return
    }
    if (e.key === 'End') {
      e.preventDefault()
      setOpenSubmenuIndex(null)
      setSubActiveIndex(-1)
      setActiveIndex(findLastEnabledIndex(menu.items))
      return
    }
    if (e.key === 'ArrowRight') {
      const current = activeIndex >= 0 ? menu.items[activeIndex] : undefined
      if (hasSubmenu(current) && current?.children) {
        e.preventDefault()
        setOpenSubmenuIndex(activeIndex)
        setSubActiveIndex(findFirstEnabledIndex(current.children))
      }
      return
    }
    if (e.key === 'Enter' || e.key === ' ') {
      const current = activeIndex >= 0 ? menu.items[activeIndex] : undefined
      if (!current || current.disabled) return
      e.preventDefault()
      if (hasSubmenu(current) && current.children) {
        setOpenSubmenuIndex(activeIndex)
        setSubActiveIndex(findFirstEnabledIndex(current.children))
      } else {
        executeItem(current)
      }
    }
  }

  if (!menu) return null

  const rootHasLeadSlot = menu.items.some((item) => item.icon !== undefined || item.checked !== undefined)
  const subHasLeadSlot = Boolean(
    submenuItems?.some((item) => item.icon !== undefined || item.checked !== undefined)
  )

  const activeRootItemId =
    activeIndex >= 0 && openSubmenuIndex === null
      ? `${menuIdPrefix}-item-${activeIndex}`
      : undefined
  const activeSubItemId =
    subActiveIndex >= 0 && submenuItems && submenuItems.length > 0
      ? `${menuIdPrefix}-sub-${subActiveIndex}`
      : undefined

  return (
    <>
      <div
        ref={menuRef}
        className="context-menu"
        role="menu"
        tabIndex={-1}
        aria-label={menu.title || '上下文菜单'}
        aria-activedescendant={activeRootItemId}
        style={{ left: pos.left, top: pos.top }}
        onContextMenu={(e) => e.preventDefault()}
        onKeyDown={handleKeyDown}
      >
        {menu.title && (
          <div className="context-menu-title ellipsis" title={menu.title}>
            {menu.title}
          </div>
        )}
        {menu.items.map((item, idx) => {
          const itemHasSubmenu = Boolean(item.children && item.children.length > 0)
          const isActive = activeIndex === idx
          const isSubOpen = openSubmenuIndex === idx
          const tooltip = item.disabledReason

          return (
            <React.Fragment key={item.id}>
              {item.dividerBefore && <div className="context-menu-divider" role="separator" />}
              <button
                id={`${menuIdPrefix}-item-${idx}`}
                ref={(el) => {
                  itemRefs.current[idx] = el
                }}
                type="button"
                role={item.checked !== undefined ? 'menuitemcheckbox' : 'menuitem'}
                aria-checked={item.checked !== undefined ? item.checked : undefined}
                aria-haspopup={itemHasSubmenu ? 'menu' : undefined}
                aria-expanded={itemHasSubmenu ? isSubOpen : undefined}
                className={`context-menu-item ${item.danger ? 'danger' : ''} ${
                  isActive || isSubOpen ? 'is-active' : ''
                }`}
                disabled={item.disabled}
                title={tooltip}
                onMouseEnter={() => {
                  if (item.disabled) return
                  setActiveIndex(idx)
                  if (itemHasSubmenu) {
                    setOpenSubmenuIndex(idx)
                    setSubActiveIndex(-1)
                  } else {
                    setOpenSubmenuIndex(null)
                    setSubActiveIndex(-1)
                  }
                }}
                onClick={() => {
                  if (item.disabled) return
                  if (itemHasSubmenu && item.children) {
                    setActiveIndex(idx)
                    setOpenSubmenuIndex(idx)
                    setSubActiveIndex(findFirstEnabledIndex(item.children))
                    return
                  }
                  executeItem(item)
                }}
              >
                <span className="context-menu-item-main">
                  {rootHasLeadSlot && (
                    <span className="context-menu-icon" aria-hidden="true">
                      {item.checked ? <Check size={13} strokeWidth={2.2} /> : item.icon ?? null}
                    </span>
                  )}
                  <span className="ellipsis">{item.label}</span>
                </span>
                <span className="context-menu-item-tail">
                  {item.hint && <span className="context-menu-hint">{item.hint}</span>}
                  {itemHasSubmenu && (
                    <ChevronRight size={13} className="context-menu-arrow" aria-hidden="true" />
                  )}
                </span>
              </button>
            </React.Fragment>
          )
        })}
      </div>

      {submenuItems && submenuItems.length > 0 && openSubmenuIndex !== null && (
        <div
          ref={submenuRef}
          className="context-menu context-submenu"
          role="menu"
          tabIndex={-1}
          aria-label={menu.items[openSubmenuIndex]?.label || '子菜单'}
          aria-activedescendant={activeSubItemId}
          style={{ left: subPos.left, top: subPos.top }}
          onContextMenu={(e) => e.preventDefault()}
          onKeyDown={handleKeyDown}
        >
          {submenuItems.map((subItem, subIdx) => {
            const isSubActive = subActiveIndex === subIdx
            const subTooltip = subItem.disabledReason

            return (
              <React.Fragment key={subItem.id}>
                {subItem.dividerBefore && <div className="context-menu-divider" role="separator" />}
                <button
                  id={`${menuIdPrefix}-sub-${subIdx}`}
                  ref={(el) => {
                    subItemRefs.current[subIdx] = el
                  }}
                  type="button"
                  role={subItem.checked !== undefined ? 'menuitemcheckbox' : 'menuitem'}
                  aria-checked={subItem.checked !== undefined ? subItem.checked : undefined}
                  className={`context-menu-item ${subItem.danger ? 'danger' : ''} ${
                    isSubActive ? 'is-active' : ''
                  }`}
                  disabled={subItem.disabled}
                  title={subTooltip}
                  onMouseEnter={() => {
                    if (subItem.disabled) return
                    setSubActiveIndex(subIdx)
                  }}
                  onClick={() => executeItem(subItem)}
                >
                  <span className="context-menu-item-main">
                    {subHasLeadSlot && (
                      <span className="context-menu-icon" aria-hidden="true">
                        {subItem.checked ? (
                          <Check size={13} strokeWidth={2.2} />
                        ) : (
                          subItem.icon ?? null
                        )}
                      </span>
                    )}
                    <span className="ellipsis">{subItem.label}</span>
                  </span>
                  {subItem.hint && (
                    <span className="context-menu-item-tail">
                      <span className="context-menu-hint">{subItem.hint}</span>
                    </span>
                  )}
                </button>
              </React.Fragment>
            )
          })}
        </div>
      )}
    </>
  )
}
