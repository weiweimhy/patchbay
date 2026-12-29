import type React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { EngineId } from '@shared/events'
import type {
  ChatSessionReference,
  FileSearchMatch,
  PinnedSkillBinding,
  PromptTemplate
} from '@shared/types'
import { useComposerCatalog } from '../../hooks/useComposerCatalog'
import { useWorkbenchStore } from '../../stores/workbenchStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { transport } from '../../transport/ElectronIpcTransport'
import { buildPinnedSkillBinding } from '../../utils/collaborationModes'
import {
  applyComposerTokenReplacement,
  buildAtMentionItems,
  buildSkillPaletteItems,
  buildSlashPaletteItems,
  detectComposerToken,
  normalizeTextareaLineEndings,
  prepareTriggerInsertion,
  type AtMentionItem,
  type ComposerActiveToken,
  type ComposerTriggerKind,
  type SlashPaletteItem
} from '../../utils/composerCompletionHelpers'
import {
  findFirstEnabledIndex,
  findNextEnabledIndex,
  removeSlashTokenFromText,
  resolveHistoryNavigation
} from '../../utils/composerHelpers'
import { parseQueuedSlashCommand } from '../../utils/followUpQueueStore'
import { tokenizePromptText } from '../../utils/promptTokenHighlight'

export interface SlashCommandItem {
  id: string
  command: string
  label: string
  description: string
  keywords: string[]
  disabled?: boolean
  action?: 'execute' | 'insert'
  insertText?: string
  badge?: string
  badgeTone?: 'info' | 'success' | 'neutral'
}

const EMPTY_COMPOSER_TABS: never[] = []
const EMPTY_COMPOSER_VCS_STATUS: never[] = []

export function buildWorkbenchSlashCommands(params: {
  engine: EngineId
  projectId: string | null
  hasOpenVcsPanel: boolean
  isSending: boolean
  isCompacting: boolean
  canExport: boolean
  canUseAutoMode: boolean
  autoModeReason: string | null
  canUseTurboMode: boolean
  turboModeReason: string | null
}): SlashCommandItem[] {
  const {
    engine,
    projectId,
    hasOpenVcsPanel,
    isSending,
    isCompacting,
    canExport,
    canUseAutoMode,
    autoModeReason,
    canUseTurboMode,
    turboModeReason
  } = params

  return [
    {
      id: 'btw',
      command: '/btw',
      label: '右侧侧聊插问',
      description: '在右侧侧聊窗口直接旁路提问，不打断主线且不走插队',
      keywords: ['btw', '插问', '顺便', '旁路', '侧聊', 'side'],
      action: 'insert',
      insertText: '/btw ',
      badge: '侧聊',
      badgeTone: 'info'
    },
    {
      id: 'compact',
      command: '/compact',
      label: isCompacting ? '正在压缩上下文…' : '压缩上下文',
      description: isCompacting
        ? '正在生成 Checkpoint 摘要并释放上下文窗口…'
        : '生成 Checkpoint 摘要并释放上下文窗口',
      keywords: ['compact', 'yasuo', '压缩', 'checkpoint'],
      disabled: isSending || isCompacting
    },
    {
      id: 'switch',
      command: '/switch',
      label: '切换引擎续接',
      description: `从 ${engine.toUpperCase()} 生成交接包并切换到另一引擎`,
      keywords: ['switch', 'engine', '切换', '引擎', 'agy', 'codex', 'workbuddy', 'codebuddy'],
      disabled: isSending || isCompacting
    },
    {
      id: 'export',
      command: '/export',
      label: '导出 Markdown',
      description: canExport
        ? '导出干净 GFM 对话记录到剪贴板或本地文件'
        : '当前会话暂无可导出的已落盘消息',
      keywords: ['export', 'markdown', 'md', '导出'],
      disabled: !canExport
    },
    {
      id: 'readonly',
      command: '/readonly',
      label: '切换至只读模式',
      description: '锁定底层的只读权限，禁止写入或执行修改',
      keywords: ['readonly', 'ro', '只读', 'plan']
    },
    {
      id: 'approve',
      command: '/approve',
      label: '切换至审批模式',
      description: '写文件或执行命令前弹窗人工确认',
      keywords: ['approve', '审批', 'confirm']
    },
    {
      id: 'auto',
      command: '/auto',
      label: '切换至自动模式',
      description: canUseAutoMode
        ? '允许工作区内自动执行修改与常规命令'
        : (autoModeReason ?? '远端策略已禁用'),
      keywords: ['auto', '自动'],
      disabled: !canUseAutoMode
    },
    {
      id: 'turbo',
      command: '/turbo',
      label: '切换至完全权限',
      description: canUseTurboMode
        ? '无沙箱跳过全部审批，直接执行'
        : (turboModeReason ?? '远端策略已禁用'),
      keywords: ['turbo', 'yolo', 'full', '完全权限', '全权限', '极速', '全放行', 'danger'],
      disabled: !canUseTurboMode
    },
    {
      id: 'usage',
      command: '/usage',
      label: '查看 Token 账本报表',
      description: '打开多维 Token 统计、缓存命中率与配额面板',
      keywords: ['usage', 'token', '账本', '报表', 'quota']
    },
    {
      id: 'new',
      command: '/new',
      label: '新建同项目会话',
      description: `在当前项目下快速创建新的 ${engine.toUpperCase()} 会话`,
      keywords: ['new', '新建', 'session', '对话']
    },
    {
      id: 'diff',
      command: '/diff',
      label: '查看工作区变更',
      description: '在右侧工作台打开 Git / SVN 变更与 Diff 审阅视图',
      keywords: ['diff', 'vcs', 'git', 'svn', '变更', '改动'],
      disabled: !projectId || !hasOpenVcsPanel
    },
    {
      id: 'model',
      command: '/model',
      label: '切换会话模型',
      description: '打开模型与推理档位选择菜单',
      keywords: ['model', '模型', '档位', 'effort']
    },
    {
      id: 'clear',
      command: '/clear',
      label: '清空输入框',
      description: '清除当前输入框中的未发送草稿内容',
      keywords: ['clear', 'reset', '清空', '清除']
    },
    {
      id: 'settings',
      command: '/settings',
      label: '打开设置',
      description: '打开引擎、上下文、外观与权限规则设置面板',
      keywords: ['settings', 'config', '设置', '配置']
    }
  ]
}

export interface UseComposerCompletionsParams {
  sessionId: string
  engine: EngineId
  projectId: string | null
  referencedSessions?: readonly ChatSessionReference[]
  onAddSessionReference?: (ref: ChatSessionReference) => boolean | void
  vcsBranch?: string | null
  value: string
  normalizedPromptValue: string
  onChange: (next: string) => void
  history: string[]
  promptTemplates?: PromptTemplate[]
  isSending: boolean
  isCompacting: boolean
  canExport: boolean
  canUseAutoMode: boolean
  autoModeReason: string | null
  canUseTurboMode: boolean
  turboModeReason: string | null
  canUseEnqueueAction: boolean
  pinnedSkill: PinnedSkillBinding | null
  onPinnedSkillChange?: (skill: PinnedSkillBinding | null) => void | Promise<void>
  onOpenVcsPanel?: () => void
  onOpenModelPopover: () => void
  onSlashCommand: (commandId: string) => void
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  scheduleCaretRestore: (pos: number, expectedValue: string, focus?: boolean) => void
  focusTextarea: () => void
}

export function useComposerCompletions(params: UseComposerCompletionsParams) {
  const {
    sessionId,
    engine,
    projectId,
    referencedSessions,
    onAddSessionReference,
    vcsBranch,
    value,
    normalizedPromptValue,
    onChange,
    history,
    promptTemplates,
    isSending,
    isCompacting,
    canExport,
    canUseAutoMode,
    autoModeReason,
    canUseTurboMode,
    turboModeReason,
    canUseEnqueueAction,
    pinnedSkill,
    onPinnedSkillChange,
    onOpenVcsPanel,
    onOpenModelPopover,
    onSlashCommand,
    textareaRef,
    scheduleCaretRestore,
    focusTextarea
  } = params

  const popupItemRefs = useRef<Array<HTMLDivElement | null>>([])
  const atRequestSeqRef = useRef(0)
  const historyIdxRef = useRef<number>(-1)
  const savedDraftBeforeHistoryRef = useRef<string>('')
  const browsingHistoryUneditedRef = useRef<boolean>(false)

  const [activeToken, setActiveToken] = useState<ComposerActiveToken | null>(null)
  const [atMatches, setAtMatches] = useState<FileSearchMatch[]>([])
  const [atLoading, setAtLoading] = useState(false)
  const [selectedIndex, setSelectedIndex] = useState(0)

  const {
    catalog: composerCatalog,
    loading: catalogLoading,
    refresh: refreshComposerCatalog
  } = useComposerCatalog(engine, projectId)

  const { projectTabs, vcsFiles, projectVcsBranch } = useWorkbenchStore(
    useShallow((s) => {
      const proj = projectId ? s.byProject[projectId] : undefined
      return {
        projectTabs: proj?.tabs ?? EMPTY_COMPOSER_TABS,
        vcsFiles: proj?.vcsStatus ?? EMPTY_COMPOSER_VCS_STATUS,
        projectVcsBranch: proj?.vcsBranch ?? null
      }
    })
  )

  const { workspaceSessions, workspaceProjects } = useWorkspaceStore(
    useShallow((s) => ({
      workspaceSessions: s.sessions,
      workspaceProjects: s.projects
    }))
  )

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const p of workspaceProjects) {
      map.set(p.id, p.name)
    }
    return map
  }, [workspaceProjects])

  const alreadyReferencedSessionIds = useMemo(
    () => new Set((referencedSessions ?? []).map((ref) => ref.sessionId)),
    [referencedSessions]
  )

  const openTabPaths = useMemo(() => {
    if (projectTabs.length === 0) return []
    const seen = new Set<string>()
    const out: string[] = []
    for (const tab of projectTabs) {
      if ((tab.kind === 'preview' || tab.kind === 'diff') && tab.relPath && !seen.has(tab.relPath)) {
        seen.add(tab.relPath)
        out.push(tab.relPath)
      }
    }
    return out
  }, [projectTabs])

  const resolvedVcsBranch = vcsBranch ?? projectVcsBranch ?? null

  const hasOpenVcsPanel = Boolean(onOpenVcsPanel)
  const slashCommands = useMemo<SlashCommandItem[]>(
    () =>
      buildWorkbenchSlashCommands({
        engine,
        projectId,
        hasOpenVcsPanel,
        isSending,
        isCompacting,
        canExport,
        canUseAutoMode,
        autoModeReason,
        canUseTurboMode,
        turboModeReason
      }),
    [
      engine,
      projectId,
      hasOpenVcsPanel,
      isSending,
      isCompacting,
      canExport,
      canUseAutoMode,
      autoModeReason,
      canUseTurboMode,
      turboModeReason
    ]
  )

  const slashPaletteItems = useMemo<SlashPaletteItem[]>(() => {
    if (activeToken?.kind === '/') {
      return buildSlashPaletteItems({
        query: activeToken.query,
        engine,
        workbenchCommands: slashCommands,
        catalog: composerCatalog,
        promptTemplates
      })
    }
    if (activeToken?.kind === '$') {
      return buildSkillPaletteItems({
        query: activeToken.query,
        engine,
        catalog: composerCatalog
      })
    }
    return []
  }, [activeToken, engine, slashCommands, composerCatalog, promptTemplates])

  const atMentionItems = useMemo<AtMentionItem[]>(() => {
    if (activeToken?.kind !== '@') return []
    return buildAtMentionItems({
      query: activeToken.query,
      engine,
      fileMatches: atMatches,
      openTabPaths,
      vcsFiles,
      rules: composerCatalog?.rules ?? [],
      skills: composerCatalog?.skills ?? [],
      sessions: workspaceSessions,
      currentSessionId: sessionId,
      currentProjectId: projectId,
      projectNameById,
      alreadyReferencedSessionIds
    })
  }, [
    activeToken,
    engine,
    atMatches,
    openTabPaths,
    vcsFiles,
    composerCatalog,
    workspaceSessions,
    sessionId,
    projectId,
    projectNameById,
    alreadyReferencedSessionIds
  ])

  // Debounced @file + @folder fuzzy search with monotonic sequence guard against stale responses
  useEffect(() => {
    if (!projectId || activeToken?.kind !== '@') {
      atRequestSeqRef.current += 1
      setAtMatches([])
      setAtLoading(false)
      return
    }
    let cancelled = false
    const reqSeq = ++atRequestSeqRef.current
    setAtLoading(true)
    const timer = window.setTimeout(() => {
      void transport
        .searchProjectFiles(projectId, activeToken.query, 24, { includeDirectories: true })
        .then((res) => {
          if (!cancelled && reqSeq === atRequestSeqRef.current) {
            setAtMatches(res)
            setAtLoading(false)
          }
        })
        .catch(() => {
          if (!cancelled && reqSeq === atRequestSeqRef.current) {
            setAtMatches([])
            setAtLoading(false)
          }
        })
    }, 65)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [projectId, activeToken])

  useEffect(() => {
    if (activeToken?.kind === '/' || activeToken?.kind === '$') {
      setSelectedIndex(findFirstEnabledIndex(slashPaletteItems))
    } else if (activeToken?.kind === '@') {
      setSelectedIndex(atMentionItems.length > 0 ? 0 : -1)
    } else {
      setSelectedIndex(0)
    }
  }, [activeToken?.kind, activeToken?.query, slashPaletteItems, atMentionItems.length])

  // Keep highlighted autocomplete option visible within the scrollable popup
  useEffect(() => {
    if (!activeToken || selectedIndex < 0) return
    popupItemRefs.current[selectedIndex]?.scrollIntoView?.({ block: 'nearest' })
  }, [activeToken, selectedIndex])

  const popupItemsCount =
    activeToken?.kind === '@'
      ? atMentionItems.length
      : activeToken?.kind === '/' || activeToken?.kind === '$'
        ? slashPaletteItems.length
        : 0

  const promptTokenOptions = useMemo(() => {
    const knownSkillNames = new Set<string>()
    const knownCommandNames = new Set<string>()
    for (const skill of composerCatalog?.skills ?? []) {
      knownSkillNames.add(skill.name.toLowerCase())
    }
    for (const cmd of composerCatalog?.commands ?? []) {
      if (cmd.category === 'workflow') {
        knownSkillNames.add(cmd.name.toLowerCase())
      } else {
        knownCommandNames.add(cmd.name.toLowerCase())
      }
    }
    for (const wb of slashCommands) {
      knownCommandNames.add(wb.command.replace(/^\/+/, '').toLowerCase())
    }
    for (const tpl of promptTemplates ?? []) {
      const bare = tpl.trigger.trim().replace(/^\/+/, '').toLowerCase()
      if (bare) knownCommandNames.add(bare)
    }
    return { knownSkillNames, knownCommandNames }
  }, [composerCatalog?.skills, composerCatalog?.commands, slashCommands, promptTemplates])

  const promptSegments = useMemo(
    () => tokenizePromptText(normalizedPromptValue, promptTokenOptions),
    [normalizedPromptValue, promptTokenOptions]
  )
  const hasInlineHighlights = useMemo(
    () => promptSegments.some((seg) => seg.kind !== 'text'),
    [promptSegments]
  )

  const updateCaretToken = useCallback(
    (nextText: string, caretPos: number) => {
      const nextToken = detectComposerToken(nextText, caretPos)
      setActiveToken((prev) => {
        if (
          nextToken?.kind === '@' &&
          projectId &&
          (prev?.kind !== '@' || prev.query !== nextToken.query)
        ) {
          // Immediately mark loading and clear stale matches during debounce window
          setAtLoading(true)
          setAtMatches([])
        } else if (nextToken?.kind !== '@') {
          setAtLoading(false)
        }
        return nextToken
      })
    },
    [projectId]
  )

  const applyAtItemSelection = useCallback(
    (item: AtMentionItem) => {
      if (!activeToken || activeToken.kind !== '@') return
      if (item.kind === 'session' && item.sessionRef && onAddSessionReference) {
        const accepted = onAddSessionReference(item.sessionRef)
        if (accepted === false) {
          setActiveToken(null)
          setAtLoading(false)
          setAtMatches([])
          return
        }
        const normalizedText = normalizeTextareaLineEndings(value)
        const safeStart = Math.max(0, Math.min(activeToken.start, normalizedText.length))
        const safeEnd = Math.max(safeStart, Math.min(activeToken.end, normalizedText.length))
        const before = normalizedText.slice(0, safeStart)
        const after = normalizedText.slice(safeEnd)
        const trimOverlapSpace =
          before.endsWith(' ') && after.startsWith(' ') ? after.slice(1) : after
        const nextText = before + trimOverlapSpace
        scheduleCaretRestore(safeStart, nextText, true)
        onChange(nextText)
        setActiveToken(null)
        setAtLoading(false)
        setAtMatches([])
        return
      }
      const { nextText, nextCaret } = applyComposerTokenReplacement(
        value,
        activeToken,
        item.insertText
      )
      scheduleCaretRestore(nextCaret, nextText, true)
      onChange(nextText)
      setActiveToken(null)
      setAtLoading(false)
      setAtMatches([])
    },
    [activeToken, value, scheduleCaretRestore, onChange, onAddSessionReference]
  )

  const applySlashPaletteSelection = useCallback(
    (item: SlashPaletteItem) => {
      if (item.disabled || !activeToken) return
      if (item.action === 'insert' && item.insertText) {
        const { nextText, nextCaret } = applyComposerTokenReplacement(
          value,
          activeToken,
          item.insertText
        )
        scheduleCaretRestore(nextCaret, nextText, true)
        onChange(nextText)
        setActiveToken(null)
        return
      }
      const nextText =
        activeToken.kind === '/'
          ? removeSlashTokenFromText(value, activeToken.start, activeToken.end)
          : value
      const cmdId = item.workbenchCommandId ?? item.id
      setActiveToken(null)
      if (cmdId === 'clear') {
        onChange('')
        focusTextarea()
        return
      }
      if (cmdId === 'model') {
        onChange(nextText)
        onOpenModelPopover()
        return
      }
      if (cmdId === 'diff') {
        onChange(nextText)
        onOpenVcsPanel?.()
        focusTextarea()
        return
      }
      onChange(nextText)
      onSlashCommand(cmdId)
      focusTextarea()
    },
    [
      activeToken,
      value,
      scheduleCaretRestore,
      onChange,
      focusTextarea,
      onOpenModelPopover,
      onOpenVcsPanel,
      onSlashCommand
    ]
  )

  const handleTogglePinSkillFromPopup = useCallback(
    (item: SlashPaletteItem) => {
      if (!onPinnedSkillChange || !activeToken) return
      const bareName = item.command.replace(/^[/|$]+/, '')
      const isAlreadyPinned = Boolean(
        pinnedSkill && pinnedSkill.name.toLowerCase() === bareName.toLowerCase()
      )
      const nextText = removeSlashTokenFromText(value, activeToken.start, activeToken.end)
      onChange(nextText)
      setActiveToken(null)
      if (isAlreadyPinned) {
        void onPinnedSkillChange(null)
      } else {
        const matchedCatalog = (composerCatalog?.skills ?? []).find(
          (s) => s.name.toLowerCase() === bareName.toLowerCase()
        )
        const binding = buildPinnedSkillBinding({
          name: matchedCatalog?.name ?? bareName,
          label: matchedCatalog?.label ?? item.label,
          description: matchedCatalog?.description ?? item.description,
          source:
            matchedCatalog?.source === 'project' ||
            matchedCatalog?.source === 'user' ||
            matchedCatalog?.source === 'builtin'
              ? matchedCatalog.source
              : undefined
        })
        if (binding) {
          void onPinnedSkillChange(binding)
        }
      }
      focusTextarea()
    },
    [
      onPinnedSkillChange,
      activeToken,
      pinnedSkill,
      value,
      onChange,
      composerCatalog?.skills,
      focusTextarea
    ]
  )

  const triggerTokenFromMenu = useCallback(
    (trigger: ComposerTriggerKind) => {
      const el = textareaRef.current
      const caret = el?.selectionStart ?? normalizedPromptValue.length
      const { nextText, nextCaret, token } = prepareTriggerInsertion(
        normalizedPromptValue,
        caret,
        trigger
      )
      scheduleCaretRestore(nextCaret, nextText, true)
      onChange(nextText)
      if (trigger === '@' && projectId) {
        setAtLoading(true)
        setAtMatches([])
      }
      setActiveToken(token)
    },
    [textareaRef, normalizedPromptValue, scheduleCaretRestore, onChange, projectId]
  )

  const handleInsertVcsChangesFromMenu = useCallback(() => {
    if (vcsFiles.length === 0) return
    const subset = vcsFiles.slice(0, 8).map((f) => `@${f.relPath.replace(/\\/g, '/')}`)
    const suffix = vcsFiles.length > 8 ? ` （共 ${vcsFiles.length} 个变更文件）` : ''
    const snippet = `${subset.join(' ')}${suffix} `
    const el = textareaRef.current
    const caret = el?.selectionStart ?? normalizedPromptValue.length
    const needsSpace = caret > 0 && !/\s/.test(normalizedPromptValue[caret - 1] ?? '')
    const fullInsert = needsSpace ? ` ${snippet}` : snippet
    const next =
      normalizedPromptValue.slice(0, caret) + fullInsert + normalizedPromptValue.slice(caret)
    const nextCaret = caret + fullInsert.length
    scheduleCaretRestore(nextCaret, next, true)
    onChange(next)
  }, [vcsFiles, textareaRef, normalizedPromptValue, scheduleCaretRestore, onChange])

  const resetHistoryBrowsing = useCallback(() => {
    historyIdxRef.current = -1
    browsingHistoryUneditedRef.current = false
  }, [])

  const clearHistoryUnedited = useCallback(() => {
    browsingHistoryUneditedRef.current = false
  }, [])

  const resetCompletionsOnSessionChange = useCallback(() => {
    historyIdxRef.current = -1
    browsingHistoryUneditedRef.current = false
    setActiveToken(null)
  }, [])

  const clearActiveToken = useCallback(() => {
    setActiveToken(null)
  }, [])

  /**
   * Handles keyboard navigation for floating @context / /command / $skill palette.
   * Returns true if the event was consumed (caller should stop further key handling).
   */
  const handleCompletionKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
      const hasNoModifiers = !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey

      if (activeToken?.kind === '@' && atLoading && activeToken.query.length > 0) {
        // Prevent accidental send of partial @query or selecting stale items while debounced search is in flight
        if ((e.key === 'Enter' || e.key === 'Tab') && hasNoModifiers) {
          e.preventDefault()
          return true
        }
      }

      if (activeToken && popupItemsCount > 0) {
        if (e.key === 'ArrowDown' && hasNoModifiers) {
          e.preventDefault()
          if (activeToken.kind === '/' || activeToken.kind === '$') {
            setSelectedIndex((i) => findNextEnabledIndex(slashPaletteItems, i, 1))
          } else {
            setSelectedIndex((i) => (i + 1) % popupItemsCount)
          }
          return true
        }
        if (e.key === 'ArrowUp' && hasNoModifiers) {
          e.preventDefault()
          if (activeToken.kind === '/' || activeToken.kind === '$') {
            setSelectedIndex((i) => findNextEnabledIndex(slashPaletteItems, i, -1))
          } else {
            setSelectedIndex((i) => (i - 1 + popupItemsCount) % popupItemsCount)
          }
          return true
        }
        if ((e.key === 'Enter' || e.key === 'Tab') && hasNoModifiers) {
          if (activeToken.kind === '@') {
            e.preventDefault()
            const match = atMentionItems[selectedIndex]
            if (match) applyAtItemSelection(match)
            return true
          }
          const cmd =
            (selectedIndex >= 0 ? slashPaletteItems[selectedIndex] : undefined) ??
            slashPaletteItems.find((c) => !c.disabled)
          if (cmd && !cmd.disabled) {
            e.preventDefault()
            applySlashPaletteSelection(cmd)
            return true
          }
          // When running/compacting disables immediate /compact or /switch in the palette,
          // allow Enter to close the popup and fall through to queue submission instead of deadlocking.
          if (
            e.key === 'Enter' &&
            (isSending || isCompacting) &&
            canUseEnqueueAction &&
            parseQueuedSlashCommand(value)
          ) {
            setActiveToken(null)
            return false
          }
          e.preventDefault()
          return true
        }
      }

      return false
    },
    [
      activeToken,
      atLoading,
      popupItemsCount,
      slashPaletteItems,
      atMentionItems,
      selectedIndex,
      applyAtItemSelection,
      applySlashPaletteSelection,
      isSending,
      isCompacting,
      canUseEnqueueAction,
      value
    ]
  )

  /**
   * Handles prompt history navigation with ArrowUp / ArrowDown (supports multi-line paging).
   * Returns true if the event was consumed.
   */
  const handleHistoryKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (
        (e.key === 'ArrowUp' || e.key === 'ArrowDown') &&
        !e.shiftKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey
      ) {
        const el = textareaRef.current
        const caret = el?.selectionStart ?? 0
        const selectionEnd = el?.selectionEnd ?? 0
        const nav = resolveHistoryNavigation({
          direction: e.key === 'ArrowUp' ? 'up' : 'down',
          value,
          caret,
          selectionEnd,
          history,
          historyIdx: historyIdxRef.current,
          savedDraft: savedDraftBeforeHistoryRef.current,
          browsingUnedited: browsingHistoryUneditedRef.current
        })
        if (nav.handled) {
          e.preventDefault()
          historyIdxRef.current = nav.nextHistoryIdx
          savedDraftBeforeHistoryRef.current = nav.nextSavedDraft
          browsingHistoryUneditedRef.current = nav.nextBrowsingUnedited
          const normalizedNext = normalizeTextareaLineEndings(nav.nextValue)
          scheduleCaretRestore(nav.nextCaret, normalizedNext, false)
          onChange(normalizedNext)
          return true
        }
      }
      return false
    },
    [textareaRef, value, history, scheduleCaretRestore, onChange]
  )

  return {
    composerCatalog,
    catalogLoading,
    refreshComposerCatalog,
    vcsFiles,
    resolvedVcsBranch,
    activeToken,
    setActiveToken,
    clearActiveToken,
    atLoading,
    selectedIndex,
    setSelectedIndex,
    popupItemRefs,
    slashCommands,
    slashPaletteItems,
    atMentionItems,
    promptSegments,
    hasInlineHighlights,
    updateCaretToken,
    applyAtItemSelection,
    applySlashPaletteSelection,
    handleTogglePinSkillFromPopup,
    triggerTokenFromMenu,
    handleInsertVcsChangesFromMenu,
    resetHistoryBrowsing,
    clearHistoryUnedited,
    resetCompletionsOnSessionChange,
    handleCompletionKeyDown,
    handleHistoryKeyDown
  }
}
