import { useCallback, useState, type ClipboardEvent, type SetStateAction } from 'react'
import type { StagedAttachment } from '@shared/types'
import { transport } from '../transport/ElectronIpcTransport'

const MAX_PROMPT_HISTORY = 50

export function useSessionComposer(sessionId: string | null, onError: (message: string) => void) {
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [files, setFiles] = useState<Record<string, StagedAttachment[]>>({})
  const [previewUrls, setPreviewUrls] = useState<Record<string, string>>({})
  const [historyBySession, setHistoryBySession] = useState<Record<string, string[]>>({})
  const key = sessionId ?? ''

  const setDraft = useCallback(
    (next: SetStateAction<string>, target = key) => {
      setDrafts((prev) => ({
        ...prev,
        [target]: typeof next === 'function' ? next(prev[target] ?? '') : next
      }))
    },
    [key]
  )

  const setAttachments = useCallback(
    (next: SetStateAction<StagedAttachment[]>, target = key) => {
      setFiles((prev) => ({
        ...prev,
        [target]: typeof next === 'function' ? next(prev[target] ?? []) : next
      }))
    },
    [key]
  )

  const stageImageFiles = useCallback(
    (imageFiles: File[], target = sessionId) => {
      if (!target || imageFiles.length === 0) return
      for (const file of imageFiles) {
        if (!file.type.startsWith('image/')) continue
        const reader = new FileReader()
        reader.onerror = () => onError(`无法读取图片：${file.name || 'image'}`)
        reader.onload = () => {
          const dataUrl = String(reader.result ?? '')
          void transport
            .stageImageAttachment({
              sessionId: target,
              fileName: file.name || `paste-${Date.now()}.png`,
              mimeType: file.type || 'image/png',
              base64Data: dataUrl
            })
            .then(
              (staged) => {
                setPreviewUrls((prev) => ({ ...prev, [staged.id]: dataUrl }))
                setAttachments((prev) => [...prev, staged], target)
              },
              (err) => onError(String(err))
            )
        }
        reader.readAsDataURL(file)
      }
    },
    [sessionId, onError, setAttachments]
  )

  const handlePaste = useCallback(
    (e: ClipboardEvent<HTMLTextAreaElement>) => {
      const target = sessionId
      if (!target) return
      const pastedImages = [...e.clipboardData.items]
        .filter((item) => item.type.startsWith('image/'))
        .map((item) => item.getAsFile())
        .filter((f): f is File => Boolean(f))
      if (pastedImages.length === 0) return
      e.preventDefault()
      stageImageFiles(pastedImages, target)
    },
    [sessionId, stageImageFiles]
  )

  const removeAttachment = useCallback(
    (attachmentId: string, target = key) => {
      setAttachments((prev) => prev.filter((a) => a.id !== attachmentId), target)
      setPreviewUrls((prev) => {
        if (!(attachmentId in prev)) return prev
        const next = { ...prev }
        delete next[attachmentId]
        return next
      })
    },
    [key, setAttachments]
  )

  const pushHistory = useCallback(
    (prompt: string, target = key) => {
      const trimmed = prompt.trim()
      if (!trimmed || !target) return
      setHistoryBySession((prev) => {
        const cur = prev[target] ?? []
        const deduped = cur[cur.length - 1] === trimmed ? cur : [...cur, trimmed]
        return {
          ...prev,
          [target]: deduped.slice(-MAX_PROMPT_HISTORY)
        }
      })
    },
    [key]
  )

  return {
    draft: drafts[key] ?? '',
    setDraft,
    attachments: files[key] ?? [],
    setAttachments,
    previewUrls,
    stageImageFiles,
    removeAttachment,
    handlePaste,
    history: historyBySession[key] ?? [],
    pushHistory
  }
}
