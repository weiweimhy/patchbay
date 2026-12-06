import { useState, type ClipboardEvent, type SetStateAction } from 'react'
import type { StagedAttachment } from '@shared/types'
import { transport } from '../transport/ElectronIpcTransport'

export function useSessionComposer(sessionId: string | null, onError: (message: string) => void) {
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [files, setFiles] = useState<Record<string, StagedAttachment[]>>({})
  const key = sessionId ?? ''
  function setDraft(next: SetStateAction<string>, target = key) {
    setDrafts(prev => ({ ...prev, [target]: typeof next === 'function' ? next(prev[target] ?? '') : next }))
  }
  function setAttachments(next: SetStateAction<StagedAttachment[]>, target = key) {
    setFiles(prev => ({ ...prev, [target]: typeof next === 'function' ? next(prev[target] ?? []) : next }))
  }
  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const target = sessionId
    const file = [...e.clipboardData.items].find(item => item.type.startsWith('image/'))?.getAsFile()
    if (!target || !file) return
    e.preventDefault()
    const reader = new FileReader()
    reader.onerror = () => onError('无法读取粘贴的图片')
    reader.onload = () => {
      void transport.stageImageAttachment({
        sessionId: target, fileName: file.name || 'paste.png', mimeType: file.type, base64Data: String(reader.result)
      }).then(staged => setAttachments(prev => [...prev, staged], target), err => onError(String(err)))
    }
    reader.readAsDataURL(file)
  }
  return { draft: drafts[key] ?? '', setDraft, attachments: files[key] ?? [], setAttachments, handlePaste }
}
