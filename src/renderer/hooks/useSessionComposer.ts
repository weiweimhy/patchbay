import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type SetStateAction
} from 'react'
import type { StagedAttachment } from '@shared/types'
import { transport } from '../transport/ElectronIpcTransport'
import {
  clearPersistedDrafts,
  DRAFT_DEBOUNCE_MS,
  extractClipboardImageFiles,
  formatHandoffBytes,
  getDraftStorageEpoch,
  MAX_IMAGE_ATTACHMENT_BYTES,
  MAX_PROMPT_HISTORY,
  mergeRestoredAttachmentsAndPreviews,
  mergeSeededPromptHistory,
  pruneOrphanPreviewUrls,
  readPersistedDrafts,
  shouldFlushPersistedDrafts,
  subscribeDraftClear,
  toDraftTextRecord,
  upsertPersistedDraft,
  validateImageAttachments,
  writePersistedDrafts,
  type PersistedDraftMap
} from '../utils/composerHelpers'

export { clearPersistedDrafts }

function inferImageMimeType(file: File): string {
  if (file.type && file.type.startsWith('image/')) {
    return file.type
  }
  const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'gif':
      return 'image/gif'
    case 'webp':
      return 'image/webp'
    case 'bmp':
      return 'image/bmp'
    case 'avif':
      return 'image/avif'
    case 'ico':
      return 'image/x-icon'
    case 'tif':
    case 'tiff':
      return 'image/tiff'
    default:
      return 'image/png'
  }
}

export function useSessionComposer(
  sessionId: string | null,
  onError: (message: string) => void,
  seededHistory: readonly string[] = []
) {
  const persistedMapRef = useRef<PersistedDraftMap | null>(null)
  if (persistedMapRef.current === null) {
    persistedMapRef.current = readPersistedDrafts()
  }

  const [drafts, setDrafts] = useState<Record<string, string>>(() =>
    toDraftTextRecord(persistedMapRef.current ?? {})
  )
  const [files, setFiles] = useState<Record<string, StagedAttachment[]>>({})
  const [previewUrls, setPreviewUrls] = useState<Record<string, string>>({})
  const [stagingCountBySession, setStagingCountBySession] = useState<Record<string, number>>({})
  const [historyBySession, setHistoryBySession] = useState<Record<string, string[]>>({})
  const persistTimerRef = useRef<number | null>(null)
  const dirtyPersistRef = useRef(false)
  const draftEpochRef = useRef<number>(getDraftStorageEpoch())
  const submittingIdsRef = useRef<Set<string>>(new Set())
  const key = sessionId ?? ''

  const scheduleDraftPersist = useCallback(() => {
    draftEpochRef.current = getDraftStorageEpoch()
    dirtyPersistRef.current = true
    if (typeof window === 'undefined') return
    if (persistTimerRef.current !== null) {
      window.clearTimeout(persistTimerRef.current)
    }
    const scheduledEpoch = draftEpochRef.current
    persistTimerRef.current = window.setTimeout(() => {
      persistTimerRef.current = null
      if (!shouldFlushPersistedDrafts(scheduledEpoch, getDraftStorageEpoch(), dirtyPersistRef.current)) {
        dirtyPersistRef.current = false
        return
      }
      dirtyPersistRef.current = false
      writePersistedDrafts(persistedMapRef.current ?? {})
    }, DRAFT_DEBOUNCE_MS)
  }, [])

  useEffect(() => {
    const unsubClear = subscribeDraftClear(() => {
      if (persistTimerRef.current !== null) {
        window.clearTimeout(persistTimerRef.current)
        persistTimerRef.current = null
      }
      dirtyPersistRef.current = false
      persistedMapRef.current = {}
      draftEpochRef.current = getDraftStorageEpoch()
      setDrafts({})
    })
    return () => {
      unsubClear()
      if (persistTimerRef.current !== null) {
        window.clearTimeout(persistTimerRef.current)
        persistTimerRef.current = null
      }
      if (
        shouldFlushPersistedDrafts(
          draftEpochRef.current,
          getDraftStorageEpoch(),
          dirtyPersistRef.current
        )
      ) {
        dirtyPersistRef.current = false
        writePersistedDrafts(persistedMapRef.current ?? {})
      } else {
        dirtyPersistRef.current = false
      }
    }
  }, [])

  // Prune base64 preview URLs whenever attachments are removed or sent/cleared,
  // while sparing attachments currently in-flight during send so rollback keeps thumbnails intact.
  useEffect(() => {
    setPreviewUrls((prev) => pruneOrphanPreviewUrls(prev, files, submittingIdsRef.current))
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

  const protectSubmittingAttachments = useCallback((ids: Iterable<string>) => {
    for (const id of ids) {
      submittingIdsRef.current.add(id)
    }
  }, [])

  const releaseSubmittingAttachments = useCallback((ids: Iterable<string>) => {
    let removedAny = false
    for (const id of ids) {
      if (submittingIdsRef.current.delete(id)) {
        removedAny = true
      }
    }
    if (removedAny) {
      setFiles((currentFiles) => {
        setPreviewUrls((prev) =>
          pruneOrphanPreviewUrls(prev, currentFiles, submittingIdsRef.current)
        )
        return currentFiles
      })
    }
  }, [])

  const restoreAttachments = useCallback(
    (
      targetSessionId: string,
      restoredList: readonly StagedAttachment[],
      previewSnapshot: Record<string, string>
    ) => {
      if (!targetSessionId || restoredList.length === 0) return
      for (const att of restoredList) {
        submittingIdsRef.current.delete(att.id)
      }
      setFiles((prevFiles) => {
        const merged = mergeRestoredAttachmentsAndPreviews(
          prevFiles,
          {},
          targetSessionId,
          restoredList,
          previewSnapshot
        )
        return merged.filesBySession
      })
      setPreviewUrls((prevUrls) => {
        const nextUrls = { ...prevUrls }
        let changed = false
        for (const att of restoredList) {
          const snap = previewSnapshot[att.id]
          if (snap && nextUrls[att.id] !== snap) {
            nextUrls[att.id] = snap
            changed = true
          }
        }
        return changed ? nextUrls : prevUrls
      })
    },
    []
  )

  const bumpStagingCount = useCallback((target: string, delta: 1 | -1) => {
    setStagingCountBySession((prev) => {
      const nextCount = Math.max(0, (prev[target] ?? 0) + delta)
      if ((prev[target] ?? 0) === nextCount) return prev
      return { ...prev, [target]: nextCount }
    })
  }, [])

  const stageImageFiles = useCallback(
    (imageFiles: File[], target = sessionId) => {
      if (!target || imageFiles.length === 0) return
      const { accepted, oversized, unsupported } = validateImageAttachments(
        imageFiles,
        MAX_IMAGE_ATTACHMENT_BYTES
      )

      if (oversized.length > 0) {
        const names = oversized
          .slice(0, 2)
          .map((f) => `${f.name || 'image'} (${formatHandoffBytes(f.size)})`)
          .join('、')
        const extra = oversized.length > 2 ? ` 等 ${oversized.length} 张图片` : ''
        onError(`图片超过 20 MB 体积上限，已跳过：${names}${extra}`)
      }
      if (unsupported.length > 0 && accepted.length === 0 && oversized.length === 0) {
        onError('仅支持常见光栅图片格式（PNG/JPG/GIF/WebP/BMP/AVIF 等）作为附件')
      }

      for (const file of accepted) {
        bumpStagingCount(target, 1)
        const mimeType = inferImageMimeType(file)
        const reader = new FileReader()
        let settled = false
        const finishOne = () => {
          if (settled) return
          settled = true
          bumpStagingCount(target, -1)
        }
        reader.onerror = () => {
          finishOne()
          onError(`无法读取图片：${file.name || 'image'}`)
        }
        reader.onload = () => {
          const dataUrl = String(reader.result ?? '')
          void transport
            .stageImageAttachment({
              sessionId: target,
              fileName: file.name || `paste-${Date.now()}.png`,
              mimeType,
              base64Data: dataUrl
            })
            .then(
              (staged) => {
                setPreviewUrls((prev) => ({ ...prev, [staged.id]: dataUrl }))
                setAttachments((prev) => [...prev, staged], target)
              },
              (err) => onError(err instanceof Error ? err.message : String(err))
            )
            .finally(finishOne)
        }
        try {
          reader.readAsDataURL(file)
        } catch (err) {
          finishOne()
          onError(`无法读取图片：${err instanceof Error ? err.message : String(err)}`)
        }
      }
    },
    [sessionId, onError, setAttachments, bumpStagingCount]
  )

  const handlePaste = useCallback(
    (e: ClipboardEvent<HTMLTextAreaElement>) => {
      const target = sessionId
      if (!target) return
      const pastedImages = extractClipboardImageFiles<File>(e.clipboardData)
      if (pastedImages.length === 0) return
      e.preventDefault()
      stageImageFiles(pastedImages, target)
    },
    [sessionId, stageImageFiles]
  )

  const removeAttachment = useCallback(
    (attachmentId: string, target = key) => {
      submittingIdsRef.current.delete(attachmentId)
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

  const localHistory = historyBySession[key] ?? []
  const history = useMemo(
    () => mergeSeededPromptHistory(seededHistory, localHistory, MAX_PROMPT_HISTORY),
    [seededHistory, localHistory]
  )

  return {
    draft: drafts[key] ?? '',
    setDraft,
    attachments: files[key] ?? [],
    setAttachments,
    previewUrls,
    stagingCount: stagingCountBySession[key] ?? 0,
    protectSubmittingAttachments,
    releaseSubmittingAttachments,
    restoreAttachments,
    stageImageFiles,
    removeAttachment,
    handlePaste,
    history,
    pushHistory
  }
}
