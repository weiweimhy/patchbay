import type React from 'react'
import type { useContextMenuStore } from '../../stores/contextMenuStore'

export type OpenFileMenuFn = (
  e: React.MouseEvent,
  relPath: string,
  opts?: {
    line?: number
    isDirectory?: boolean
    isExternal?: boolean
    absPath?: string
    extraItems?: Parameters<ReturnType<typeof useContextMenuStore.getState>['openMenu']>[0]['items']
  }
) => void
