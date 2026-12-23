import type { ContextMenuItem, useContextMenuStore } from '../../stores/contextMenuStore'
import { pushToast } from '../../stores/toastStore'
import { transport } from '../../transport/ElectronIpcTransport'
import { copyToClipboard } from '../../utils/clipboard'
import { formatExternalIdeMenuLabel } from '../../utils/externalIdeHelpers'
import { resolveWorkbenchAbsolutePath } from '../../utils/workbenchHelpers'

export const OPEN_IN_EXPLORER_LABEL = '在资源管理器中打开'

export function copyFilePathWithToast(targetPath: string, kind: 'relative' | 'absolute'): void {
  const label = kind === 'absolute' ? '绝对路径' : '相对路径'
  void copyToClipboard(targetPath).then((ok) => {
    pushToast({
      message: ok ? `已复制${label}：${targetPath}` : `复制${label}失败`,
      tone: ok ? 'success' : 'error',
      durationMs: ok ? 2000 : 2400
    })
  })
}

export function openLocalDirectoryInExplorer(absPath: string): void {
  if (typeof transport.openLocalPath !== 'function') {
    pushToast({
      message: '当前环境不支持直接打开宿主机资源管理器',
      tone: 'warn',
      durationMs: 3000
    })
    return
  }
  void transport
    .openLocalPath(absPath, { revealInFolder: false, literalPath: true })
    .then((res) => {
      pushToast({
        message:
          res.mode === 'reveal'
            ? `已在资源管理器中定位：${res.absPath}`
            : `已在资源管理器中打开：${res.absPath}`,
        tone: 'info',
        durationMs: 2400
      })
    })
    .catch((err) => {
      pushToast({
        message: `在资源管理器中打开失败：${err instanceof Error ? err.message : String(err)}`,
        tone: 'error',
        durationMs: 3400
      })
    })
}

export function revealLocalFileInFolder(absPath: string): void {
  if (typeof transport.openLocalPath !== 'function') {
    pushToast({
      message: '当前环境不支持直接打开宿主机资源管理器',
      tone: 'warn',
      durationMs: 3000
    })
    return
  }
  void transport
    .openLocalPath(absPath, { revealInFolder: true, literalPath: true })
    .then((res) => {
      pushToast({
        message: `已在资源管理器中定位：${res.absPath}`,
        tone: 'info',
        durationMs: 2400
      })
    })
    .catch((err) => {
      pushToast({
        message: `在资源管理器中打开失败：${err instanceof Error ? err.message : String(err)}`,
        tone: 'error',
        durationMs: 3400
      })
    })
}

export interface BuildFilePathContextMenuItemsParams {
  relPath?: string
  absPath: string | null
  isExternal?: boolean
  isDirectory?: boolean
  dividerBefore?: boolean
  canRevealInFolder: boolean
  onRevealInFolder?: (absPath: string) => void
  onCopyPath?: (targetPath: string, kind: 'relative' | 'absolute') => void
  idPrefix?: string
}

/**
 * Builds the path & OS-folder context menu group for a file or directory item.
 * For files (`!isDirectory`), exposes "复制绝对路径" and "在资源管理器中打开" (in addition to
 * "复制相对路径" for workspace-internal files).
 */
export function buildFilePathContextMenuItems({
  relPath,
  absPath,
  isExternal = false,
  isDirectory = false,
  dividerBefore = false,
  canRevealInFolder,
  onRevealInFolder,
  onCopyPath = copyFilePathWithToast,
  idPrefix = ''
}: BuildFilePathContextMenuItemsParams): ContextMenuItem[] {
  const items: ContextMenuItem[] = []

  if (!isExternal && relPath) {
    items.push({
      id: `${idPrefix}copy-rel-path`,
      label: '复制相对路径',
      onSelect: () => onCopyPath(relPath, 'relative')
    })
  }

  if (!isDirectory && absPath) {
    items.push({
      id: `${idPrefix}copy-abs-path`,
      label: '复制绝对路径',
      onSelect: () => onCopyPath(absPath, 'absolute')
    })
    items.push({
      id: `${idPrefix}reveal-in-folder`,
      label: OPEN_IN_EXPLORER_LABEL,
      hint: canRevealInFolder ? undefined : '仅本地桌面端可用',
      disabled: !canRevealInFolder,
      onSelect: () => {
        if (!canRevealInFolder) return
        if (onRevealInFolder) {
          onRevealInFolder(absPath)
        } else {
          revealLocalFileInFolder(absPath)
        }
      }
    })
  }

  if (items.length > 0 && dividerBefore) {
    items[0] = { ...items[0], dividerBefore: true }
  }

  return items
}

export interface BuildWorkbenchFileContextMenuParams {
  projectId: string
  projectRootPath: string
  worktreePath?: string | null
  relPath: string
  line?: number
  isDirectory?: boolean
  isExternal?: boolean
  absPath?: string | null
  extraItems?: ContextMenuItem[]
  canOpenExternalIde: boolean
  canRevealInFolder: boolean
  launchExternalIde: ReturnType<typeof useContextMenuStore.getState>['launchExternalIde']
  onRevealInFolder?: (absPath: string) => void
  onCopyPath?: (targetPath: string, kind: 'relative' | 'absolute') => void
}

export function buildWorkbenchFileContextMenu({
  projectId,
  projectRootPath,
  worktreePath,
  relPath,
  line = 1,
  isDirectory = false,
  isExternal = false,
  absPath,
  extraItems,
  canOpenExternalIde,
  canRevealInFolder,
  launchExternalIde,
  onRevealInFolder,
  onCopyPath
}: BuildWorkbenchFileContextMenuParams): { title: string; items: ContextMenuItem[] } {
  const resolvedAbsPath = resolveWorkbenchAbsolutePath(projectRootPath, relPath, {
    absPath,
    isExternal
  })

  if (isExternal && !isDirectory) {
    const pathItems = buildFilePathContextMenuItems({
      absPath: resolvedAbsPath,
      isExternal: true,
      isDirectory: false,
      dividerBefore: false,
      canRevealInFolder,
      onRevealInFolder,
      onCopyPath
    })
    return {
      title: resolvedAbsPath ?? relPath,
      items: [...pathItems, ...(extraItems ?? [])]
    }
  }

  const pathItems = buildFilePathContextMenuItems({
    relPath,
    absPath: resolvedAbsPath,
    isExternal: false,
    isDirectory,
    dividerBefore: true,
    canRevealInFolder,
    onRevealInFolder,
    onCopyPath
  })

  return {
    title: isDirectory ? relPath : `${relPath}:${line}`,
    items: [
      {
        id: 'open-external-ide',
        label: formatExternalIdeMenuLabel(relPath, isDirectory ? null : line, isDirectory),
        hint: canOpenExternalIde ? (isDirectory ? '目录' : `L${line}`) : '远端策略禁用',
        disabled: !canOpenExternalIde,
        onSelect: () => {
          if (!canOpenExternalIde) return
          void launchExternalIde({
            projectId,
            relPath,
            line: isDirectory ? undefined : line,
            column: isDirectory ? undefined : 1,
            ...(worktreePath ? { worktreePath } : {})
          })
        }
      },
      ...(extraItems ?? []),
      ...pathItems
    ]
  }
}
