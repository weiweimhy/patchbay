import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useContextMenuStore } from '../stores/contextMenuStore'
import { clampContextMenuPosition } from '../utils/externalIdeHelpers'
import { pushModalEscape } from '../utils/modalEscapeStack'

export const ContextMenuHost: React.FC = () => {
  const menu = useContextMenuStore((s) => s.menu)
  const closeMenu = useContextMenuStore((s) => s.closeMenu)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 })

  useLayoutEffect(() => {
    if (!menu) return
    const width = menuRef.current?.offsetWidth ?? 240
    const height = menuRef.current?.offsetHeight ?? Math.max(48, menu.items.length * 34 + 28)
    setPos(
      clampContextMenuPosition(menu.x, menu.y, width, height, window.innerWidth, window.innerHeight)
    )
  }, [menu])

  useEffect(() => {
    if (!menu) return
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) return
      closeMenu()
    }
    const onDismiss = () => closeMenu()
    const popEscape = pushModalEscape(closeMenu)

    window.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('resize', onDismiss)
    window.addEventListener('blur', onDismiss)
    return () => {
      popEscape()
      window.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('resize', onDismiss)
      window.removeEventListener('blur', onDismiss)
    }
  }, [menu, closeMenu])

  if (!menu) return null

  return (
    <div
      ref={menuRef}
      className="context-menu"
      role="menu"
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {menu.title && (
        <div className="context-menu-title ellipsis" title={menu.title}>
          {menu.title}
        </div>
      )}
      {menu.items.map((item) => (
        <React.Fragment key={item.id}>
          {item.dividerBefore && <div className="context-menu-divider" />}
          <button
            type="button"
            role="menuitem"
            className={`context-menu-item ${item.danger ? 'danger' : ''}`}
            disabled={item.disabled}
            onClick={() => {
              closeMenu()
              void item.onSelect()
            }}
          >
            <span className="ellipsis">{item.label}</span>
            {item.hint && <span className="context-menu-hint">{item.hint}</span>}
          </button>
        </React.Fragment>
      ))}
    </div>
  )
}
