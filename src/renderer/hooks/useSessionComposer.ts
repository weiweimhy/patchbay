import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type SetStateAction
} from 'react'
import type { StagedAttachment } from '@shared/types'
import { transport } from '../transport/ElectronIpcTransport'
import {
  DRAFT_DEBOUNCE_MS,
  pruneOrphanPreviewUrls,
  readPersistedDrafts,
  toDraftTextRecord,
  upsertPersistedDraft,
  writePersistedDrafts,
  type PersistedDraftMap
} from '../utils/composerHelpers'

const MAX_PROMPT_HISTORY = 50

export function useSessionComposer(sessionId: string | null, onError: (message: string) => void) {
  const persistedMapRef = useRef<PersistedDraftMap | null>(null)
  if (persistedMapRef.current === null) {
    persistedMapRef.current = readPersistedDrafts()
  }

  const [drafts, setDrafts] = useState<Record<string, string>>(() =>
    toDraftTextRecord(persistedMapRef.current ?? {})
  )
  const [files, setFiles] = useState<Record<string, StagedAttachment[]>>({})
  const [previewUrls, setPreviewUrls] = useState<Record<string, string>>({})
  const [historyBySession, setHistoryBySession] = useState<Record<string, string[]>>({})
  const persistTimerRef = useRef<number | null>(null)
  const dirtyPersistRef = useRef(false)
  const key = sessionId ?? ''

  const scheduleDraftPersist = useCallback(() => {
    dirtyPersistRef.current = true
    if (typeof window === 'undefined') return
    if (persistTimerRef.current !== null) {
      window.clearTimeout(persistTimerRef.current)
    }
    persistTimerRef.current = window.setTimeout(() => {
      persistTimerRef.current = null
      if (!dirtyPersistRef.current) return
      dirtyPersistRef.current = false
      writePersistedDrafts(persistedMapRef.current ?? {})
    }, DRAFT_DEBOUNCE_MS)
  }, [])

  useEffect(() => {
    return () => {
      if (persistTimerRef.current !== null) {
        window.clearTimeout(persistTimerRef.current)
        persistTimerRef.current = null
      }
      if (dirtyPersistRef.current) {
        dirtyPersistRef.current = false
        writePersistedDrafts(persistedMapRef.current ?? {})
      }
    }
  }, [])

  // Prune base64 preview URLs whenever attachments are removed or sent/cleared
  useEffect(() => {
    setPreviewUrls((prev) => pruneOrphanPreviewUrls(prev, files))
  }, [files])

  const setDraft = useCallback(
    (next: SetStateAction<string>, target = key) => {
      setDrafts((prev) => {
        const nextVal = typeof next === 'function' ? next(prev[target] ?? '') : next
        if (target) {
          persistedMapRef.current = upsertPersistedDraft(
            persistedMapRef.current ?? {},
            target,
            nextVal
          )
          scheduleDraftPersist()
        }
        if ((prev[target] ?? '') === nextVal) return prev
        return {
          ...prev,
          [target]: nextVal
        }
      })
    },
    [key, scheduleDraftPersist]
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
