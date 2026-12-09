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
import { getLocalPathForFile, transport } from '../transport/ElectronIpcTransport'
import { primeSessionAttachmentPreview } from '../utils/attachmentPreviewCache'
import {
  appendFileReferencesToDraft,
  clearPersistedDrafts,
  DRAFT_DEBOUNCE_MS,
  formatHandoffBytes,
  getDraftStorageEpoch,
  MAX_IMAGE_ATTACHMENT_BYTES,
  MAX_PROMPT_HISTORY,
  mergeRestoredAttachmentsAndPreviews,
  mergeSeededPromptHistory,
  partitionComposerIncomingFiles,
  pruneOrphanPreviewUrls,
  readPersistedDrafts,
  replaceSessionAttachmentsAndPreviews,
  resolveComposerPasteAction,
  shouldFlushPersistedDrafts,
  subscribeDraftClear,
  subscribeHostStorageNamespaceChange,
  toDraftTextRecord,
  upsertPersistedDraft,
  validateImageAttachments,
  writePersistedDrafts,
  type LocalFileReferenceItem,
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
  const [attachmentState, setAttachmentState] = useState<{
    filesBySession: Record<string, StagedAttachment[]>
    previewUrls: Record<string, string>
  }>({
    filesBySession: {},
    previewUrls: {}
  })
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
    const unsubNamespace = subscribeHostStorageNamespaceChange((_nextNs, prevNs) => {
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
        writePersistedDrafts(persistedMapRef.current ?? {}, undefined, prevNs)
      } else {
        dirtyPersistRef.current = false
      }
      const nextPersisted = readPersistedDrafts()
      persistedMapRef.current = nextPersisted
      draftEpochRef.current = getDraftStorageEpoch()
      setDrafts(toDraftTextRecord(nextPersisted))
    })
    return () => {
      unsubClear()
      unsubNamespace()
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
      setAttachmentState((prev) => {
        const currentList = prev.filesBySession[target] ?? []
        const nextList = typeof next === 'function' ? next(currentList) : next
        if (nextList === currentList) return prev
        const nextFilesBySession: Record<string, StagedAttachment[]> = {
          ...prev.filesBySession,
          [target]: nextList
        }
        const nextPreviewUrls = pruneOrphanPreviewUrls(
          prev.previewUrls,
          nextFilesBySession,
          submittingIdsRef.current
        )
        return {
          filesBySession: nextFilesBySession,
          previewUrls: nextPreviewUrls
        }
      })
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
      setAttachmentState((prev) => {
        const nextPreviewUrls = pruneOrphanPreviewUrls(
          prev.previewUrls,
          prev.filesBySession,
          submittingIdsRef.current
        )
        if (nextPreviewUrls === prev.previewUrls) return prev
        return {
          ...prev,
          previewUrls: nextPreviewUrls
        }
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
      setAttachmentState((prev) =>
        mergeRestoredAttachmentsAndPreviews(
          prev.filesBySession,
          prev.previewUrls,
          targetSessionId,
          restoredList,
          previewSnapshot
        )
      )
    },
    []
  )

  const replaceAttachments = useCallback(
    (
      targetSessionId: string,
      nextList: readonly StagedAttachment[],
      previewSnapshot: Record<string, string> = {}
    ) => {
      if (!targetSessionId) return
      for (const att of nextList) {
        submittingIdsRef.current.delete(att.id)
      }
      setAttachmentState((prev) =>
        replaceSessionAttachmentsAndPreviews(
          prev.filesBySession,
          prev.previewUrls,
          targetSessionId,
          nextList,
          previewSnapshot,
          submittingIdsRef.current
        )
      )
    },
    []
  )

  const setAttachmentPreview = useCallback((attachmentId: string, dataUrl: string) => {
    if (!attachmentId || !dataUrl) return
    setAttachmentState((prev) => {
      const stillReferenced =
        submittingIdsRef.current.has(attachmentId) ||
        Object.values(prev.filesBySession).some((list) =>
          list.some((item) => item.id === attachmentId)
        )
      if (!stillReferenced || prev.previewUrls[attachmentId] === dataUrl) return prev
      return {
        ...prev,
        previewUrls: {
          ...prev.previewUrls,
          [attachmentId]: dataUrl
        }
      }
    })
  }, [])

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
                primeSessionAttachmentPreview(target, staged.absPath, dataUrl)
                setAttachmentState((prev) => {
                  const existing = prev.filesBySession[target] ?? []
                  if (existing.some((item) => item.id === staged.id)) {
                    return {
                      filesBySession: prev.filesBySession,
                      previewUrls: { ...prev.previewUrls, [staged.id]: dataUrl }
                    }
                  }
                  return {
                    filesBySession: {
                      ...prev.filesBySession,
                      [target]: [...existing, staged]
                    },
                    previewUrls: {
                      ...prev.previewUrls,
                      [staged.id]: dataUrl
                    }
                  }
                })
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

  const stageLocalFiles = useCallback(
    (
      files: File[],
      opts?: { projectRootPath?: string | null; target?: string | null }
    ): {
      imageCount: number
      oversizedImageCount: number
      fileReferences: LocalFileReferenceItem<File>[]
      unresolvedNonImages: File[]
    } => {
      const target = opts?.target ?? sessionId
      if (!target || files.length === 0) {
        return {
          imageCount: 0,
          oversizedImageCount: 0,
          fileReferences: [],
          unresolvedNonImages: []
        }
      }
      const partitioned = partitionComposerIncomingFiles(files, {
        projectRootPath: opts?.projectRootPath,
        maxImageBytes: MAX_IMAGE_ATTACHMENT_BYTES,
        getPathForFile: getLocalPathForFile
      })
      const imagesForStaging = [...partitioned.imageFiles, ...partitioned.oversizedImages]
      if (imagesForStaging.length > 0) {
        stageImageFiles(imagesForStaging, target)
      }
      if (partitioned.fileReferences.length > 0) {
        const refs = partitioned.fileReferences.map((item) => item.referenceText)
        setDraft((prev) => appendFileReferencesToDraft(prev, refs), target)
      }
      return {
        imageCount: partitioned.imageFiles.length,
        oversizedImageCount: partitioned.oversizedImages.length,
        fileReferences: partitioned.fileReferences,
        unresolvedNonImages: partitioned.unresolvedNonImages
      }
    },
    [sessionId, stageImageFiles, setDraft]
  )

  const handlePaste = useCallback(
    (e: ClipboardEvent<HTMLTextAreaElement>) => {
      const target = sessionId
      if (!target) return
      const decision = resolveComposerPasteAction<File>(e.clipboardData)
      if (decision.preventDefault) {
        e.preventDefault()
      }
      if (decision.images.length > 0) {
        stageImageFiles(decision.images, target)
      }
    },
    [sessionId, stageImageFiles]
  )

  const removeAttachment = useCallback(
    (attachmentId: string, target = key) => {
      submittingIdsRef.current.delete(attachmentId)
      setAttachmentState((prev) => {
        const currentList = prev.filesBySession[target] ?? []
        const nextList = currentList.filter((a) => a.id !== attachmentId)
        const nextFilesBySession =
          nextList.length === currentList.length
            ? prev.filesBySession
            : { ...prev.filesBySession, [target]: nextList }
        let nextPreviewUrls = prev.previewUrls
        if (attachmentId in prev.previewUrls) {
          nextPreviewUrls = { ...prev.previewUrls }
          delete nextPreviewUrls[attachmentId]
        }
        return {
          filesBySession: nextFilesBySession,
          previewUrls: nextPreviewUrls
        }
      })
    },
    [key]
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
    attachments: attachmentState.filesBySession[key] ?? [],
    setAttachments,
    previewUrls: attachmentState.previewUrls,
    stagingCount: stagingCountBySession[key] ?? 0,
    stagingCountBySession,
    protectSubmittingAttachments,
    releaseSubmittingAttachments,
    restoreAttachments,
    replaceAttachments,
    setAttachmentPreview,
    stageImageFiles,
    stageLocalFiles,
    removeAttachment,
    handlePaste,
    history,
    pushHistory
  }
}
