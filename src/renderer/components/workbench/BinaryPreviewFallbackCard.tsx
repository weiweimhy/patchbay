import React from 'react'
import { ExternalLink, FolderOpen } from 'lucide-react'
import type { FileContentResult } from '@shared/types'
import { pushToast } from '../../stores/toastStore'
import type { QuickEditDraft } from '../../stores/workbenchStore'
import { copyToClipboard } from '../../utils/clipboard'
import { OPEN_IN_EXPLORER_LABEL } from './workbenchFileMenu'

export interface BinaryPreviewFallbackCardProps {
  file: FileContentResult
  isExternal: boolean
  canOpenNative: boolean
  orphanedDraft?: QuickEditDraft
  orphanedDraftScopeKey: string | null
  onDiscardDraft: (scopeKey: string) => void
  onOpenLocalPath: (absPath: string, opts?: { revealInFolder?: boolean }) => void
  onContextMenu: (e: React.MouseEvent) => void
}

export const BinaryPreviewFallbackCard: React.FC<BinaryPreviewFallbackCardProps> = ({
  file,
  isExternal,
  canOpenNative,
  orphanedDraft,
  orphanedDraftScopeKey,
  onDiscardDraft,
  onOpenLocalPath,
  onContextMenu
}) => {
  return (
    <div className="workbench-rehydrate-state" onContextMenu={onContextMenu}>
      <div className="workbench-rehydrate-card workbench-rehydrate-card--binary">
        <span>二进制文件（{isExternal ? file.absPath : file.relPath}），不支持文本预览。</span>
        {orphanedDraft?.dirty && orphanedDraftScopeKey && (
          <div className="workbench-rehydrate-binary-actions" role="alert">
            <span style={{ color: 'var(--warn, #e5a93c)', fontSize: 12 }}>
              磁盘文件已变为二进制，但内存中仍保留你此前未保存的快速编辑草稿。
            </span>
            <button
              type="button"
              className="primary"
              onClick={() => {
                void copyToClipboard(orphanedDraft.text).then((ok) => {
                  pushToast({
                    tone: ok ? 'success' : 'error',
                    message: ok ? '已复制未保存草稿内容到剪贴板' : '复制草稿失败，请重试',
                    durationMs: 2600
                  })
                })
              }}
            >
              复制未保存草稿
            </button>
            <button
              type="button"
              className="ghost"
              onClick={() => {
                onDiscardDraft(orphanedDraftScopeKey)
                pushToast({
                  tone: 'info',
                  message: '已放弃未保存草稿',
                  durationMs: 2000
                })
              }}
            >
              放弃草稿
            </button>
          </div>
        )}
        {canOpenNative && (
          <div className="workbench-rehydrate-binary-actions">
            <button
              type="button"
              className="primary"
              onClick={() => onOpenLocalPath(file.absPath)}
            >
              <ExternalLink size={12} />
              用系统默认应用打开
            </button>
            <button
              type="button"
              className="ghost"
              onClick={() => onOpenLocalPath(file.absPath, { revealInFolder: true })}
            >
              <FolderOpen size={12} />
              {OPEN_IN_EXPLORER_LABEL}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
