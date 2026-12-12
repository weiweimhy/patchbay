import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { EventEnvelope } from '@shared/events'
import type {
  ChatMessage,
  ChatToolCallItem,
  FileContentResult,
  FileDiffView,
  Project,
  Session,
  TerminalTabInfo,
  VcsKind
} from '@shared/types'
import {
  deriveSessionBackgroundTasks,
  filterVisibleBackgroundTasks,
  getNextBackgroundTaskRevealMs,
  LONG_RUNNING_COMMAND_THRESHOLD_MS
} from '@renderer/utils/backgroundTaskHelpers'
import { createChatStore } from '@renderer/utils/chatStoreFactory'
import { createSubagentPanelStore } from '@renderer/utils/subagentPanelStore'
import { serializeProjectWorkbenchMeta } from '@renderer/utils/workbenchHelpers'

function makeMemoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v)
    },
    removeItem: (k: string) => {
      map.delete(k)
    }
  }
}

function makeStubWorkbenchDeps() {
  return {
    listDirectory: vi.fn(async () => []),
    readProjectFile: vi.fn(
      async (_projectId: string, relPath: string): Promise<FileContentResult> => ({
        relPath,
        absPath: relPath,
        content: '',
        encoding: 'utf8',
        lineEnding: 'LF',
        isBinary: false,
        truncated: false,
        lineCount: 0,
        mtimeMs: 0
      })
    ),
    getFileDiff: vi.fn(
      async (_projectId: string, relPath: string): Promise<FileDiffView> => ({
        relPath,
        baselineSource: 'vcs',
        baselineState: 'snapshot',
        baselineContent: '',
        diskContent: '',
        baselineExists: true,
        diskExists: true,
        isBinary: false,
        canMutate: false,
        diskSha256: 'sha',
        lineEnding: 'LF',
        hunks: [],
        canUndo: false,
        externalConflict: false,
        diskMtimeMs: 0
      })
    ),
    getVcsKind: vi.fn(async (): Promise<VcsKind> => 'none'),
    getVcsStatus: vi.fn(async () => []),
    getVcsLog: vi.fn(async () => []),
    getVcsCommitDiff: vi.fn(async () => []),
    getVcsBlame: vi.fn(async () => []),
    listTerminals: vi.fn(async () => [] as TerminalTabInfo[]),
    createTerminal: vi.fn(
      async (): Promise<TerminalTabInfo> => ({
        terminalId: 't1',
        projectId: 'p1',
        title: 'pwsh',
        cwd: 'E:\\apps\\patchbay',
        shell: 'pwsh.exe',
        alive: true,
        createdAt: 1
      })
    ),
    closeTerminal: vi.fn(async () => {})
  }
}

describe('backgroundTaskHelpers dual-engine derivation', () => {
  it('ignores quick synchronous Agy run_command while tracking daemon, async backgrounded command, schedule, workflow, and folding manage_task lifecycle', () => {
    const messages: Array<Pick<ChatMessage, 'createdAt' | 'toolCalls'>> = [
      {
        createdAt: 1000,
        toolCalls: [
          {
            callId: 'tc-sync',
            name: 'Run run_command',
            argsPreview: JSON.stringify({ CommandLine: 'git status --short', WaitMsBeforeAsync: 5000 }),
            status: 'done',
            outputPreview: 'Command exited with code 0.\nM src/a.ts'
          },
          {
            callId: 'tc-daemon',
            name: 'Run run_command',
            argsPreview: JSON.stringify({
              CommandLine: 'npm run dev',
              toolSummary: 'Dev server startup',
              IsDaemon: true,
              WaitMsBeforeAsync: 500
            }),
            status: 'done',
            outputPreview: 'Command is running in the background.\nTaskId: task-dev-001'
          },
          {
            callId: 'tc-cron',
            name: 'Run schedule',
            argsPreview: JSON.stringify({
              CronExpression: '*/5 * * * *',
              Prompt: 'Check CI pipeline status'
            }),
            status: 'done',
            outputPreview: 'Scheduled job created. TaskId: sched-ci-99'
          },
          {
            callId: 'tc-wf',
            name: 'run_workflow',
            argsPreview: JSON.stringify({
              Description: 'Fan-out code audit across modules'
            }),
            status: 'done',
            outputPreview: 'Workflow started in background. TaskId: wf-42'
          }
        ]
      },
      {
        createdAt: 5000,
        toolCalls: [
          {
            callId: 'tc-status',
            name: 'Run manage_task',
            argsPreview: JSON.stringify({ Action: 'status', TaskId: 'task-dev-001' }),
            status: 'done',
            outputPreview: 'Local: http://localhost:5173/'
          },
          {
            callId: 'tc-kill',
            name: 'manage_task',
            argsPreview: JSON.stringify({ Action: 'kill', TaskId: 'sched-ci-99' }),
            status: 'done',
            outputPreview: 'Killed task sched-ci-99'
          }
        ]
      }
    ]

    const tasks = deriveSessionBackgroundTasks({
      messages,
      isSessionRunning: false,
      now: 6000
    })

    // Sync git status command MUST NOT appear; manage_task MUST NOT appear as standalone cards
    expect(tasks.map((t) => t.callId)).not.toContain('tc-sync')
    expect(tasks.map((t) => t.callId)).not.toContain('tc-status')
    expect(tasks.map((t) => t.callId)).not.toContain('tc-kill')
    expect(tasks).toHaveLength(3)

    const daemon = tasks.find((t) => t.callId === 'tc-daemon')!
    expect(daemon.kind).toBe('daemon')
    expect(daemon.status).toBe('tracking')
    expect(daemon.isInferredStatus).toBe(true)
    expect(daemon.taskId).toBe('task-dev-001')
    expect(daemon.outputPreview).toContain('localhost:5173')
    expect(daemon.events).toHaveLength(2)
    expect(daemon.events[1]?.action).toBe('status')

    const wf = tasks.find((t) => t.callId === 'tc-wf')!
    expect(wf.kind).toBe('workflow')
    expect(wf.status).toBe('tracking')

    const cron = tasks.find((t) => t.callId === 'tc-cron')!
    expect(cron.kind).toBe('schedule')
    expect(cron.status).toBe('stopped')
    expect(cron.isInferredStatus).toBe(false)
    expect(cron.events.some((e) => e.action === 'kill')).toBe(true)
  })

  it('handles Codex raw-string commandExecution with anti-flicker threshold and clears when turn ends', () => {
    const runningCmd: ChatToolCallItem = {
      callId: 'codex-cmd-1',
      name: 'commandExecution',
      argsPreview: 'pnpm test -- --run',
      status: 'running'
    }

    const tasks = deriveSessionBackgroundTasks({
      streamingToolCalls: [runningCmd],
      toolTimingByCallId: {
        'codex-cmd-1': { startedAt: 10_000, updatedAt: 10_500 }
      },
      isSessionRunning: true,
      now: 11_000
    })

    expect(tasks).toHaveLength(1)
    expect(tasks[0]?.commandOrTarget).toBe('pnpm test -- --run')
    expect(tasks[0]?.visibleAfterMs).toBe(10_000 + LONG_RUNNING_COMMAND_THRESHOLD_MS)

    // Hidden before 3s threshold
    expect(filterVisibleBackgroundTasks(tasks, 11_000)).toHaveLength(0)
    expect(getNextBackgroundTaskRevealMs(tasks, 11_000)).toBe(2000)

    // Revealed once threshold passes
    expect(filterVisibleBackgroundTasks(tasks, 13_000)).toHaveLength(1)
    expect(getNextBackgroundTaskRevealMs(tasks, 13_000)).toBeNull()

    // Cleared once turn finishes
    const afterTurn = deriveSessionBackgroundTasks({
      messages: [{ createdAt: 10_000, toolCalls: [{ ...runningCmd, status: 'done' }] }],
      isSessionRunning: false,
      now: 15_000
    })
    expect(afterTurn).toHaveLength(0)
  })

  it('deduplicates callId across messages and streamingToolCalls (turn.steered safety)', () => {
    const tasks = deriveSessionBackgroundTasks({
      messages: [
        {
          createdAt: 1000,
          toolCalls: [
            {
              callId: 'tc-1',
              name: 'run_command',
              argsPreview: JSON.stringify({ CommandLine: 'npm run build', IsDaemon: true }),
              status: 'running'
            }
          ]
        }
      ],
      streamingToolCalls: [
        {
          callId: 'tc-1',
          name: 'run_command',
          argsPreview: JSON.stringify({ CommandLine: 'npm run build', IsDaemon: true }),
          status: 'done',
          outputPreview: 'Command is running in the background. TaskId: bg-99'
        }
      ],
      isSessionRunning: true,
      now: 2000
    })

    expect(tasks).toHaveLength(1)
    expect(tasks[0]?.status).toBe('tracking')
    expect(tasks[0]?.taskId).toBe('bg-99')
  })

  it('does not false-positive on code diffs mentioning TaskId/background task and keeps task.id unique per callId', () => {
    const messages: Array<Pick<ChatMessage, 'createdAt' | 'toolCalls'>> = [
      {
        createdAt: 1000,
        toolCalls: [
          {
            callId: 'tc-diff',
            name: 'Run run_command',
            argsPreview: JSON.stringify({ CommandLine: 'git diff -- src/', WaitMsBeforeAsync: 5000 }),
            status: 'done',
            outputPreview:
              'diff --git a/src/a.ts b/src/a.ts\n@@ -1,3 +1,5 @@\n+ // background task helper\n+ "TaskId": "task_runner"\n'
          },
          {
            callId: 'tc-grep',
            name: 'Run run_command',
            argsPreview: JSON.stringify({ CommandLine: 'rg TaskId src/', WaitMsBeforeAsync: 5000 }),
            status: 'done',
            outputPreview: '42: const id = "TaskId": "task_runner" // running in the background'
          },
          {
            callId: 'tc-daemon-a',
            name: 'Run run_command',
            argsPreview: JSON.stringify({ CommandLine: 'npm run dev:a', IsDaemon: true }),
            status: 'done',
            outputPreview: 'Started task_runner for app A'
          },
          {
            callId: 'tc-daemon-b',
            name: 'Run run_command',
            argsPreview: JSON.stringify({ CommandLine: 'npm run dev:b', IsDaemon: true }),
            status: 'done',
            outputPreview: 'Started task_runner for app B'
          },
          {
            callId: 'tc-agy-slash-id',
            name: 'Run run_command',
            argsPreview: JSON.stringify({ CommandLine: 'npm run test:run', WaitMsBeforeAsync: 5000 }),
            status: 'done',
            outputPreview:
              'Tool is running as a background task with task id: 174563f9-28d5-4501-adcf-804d1215bcd0/task-8\nLog output:\n11:26:21 [vite] ready on http://localhost:5173\n3000: listening'
          }
        ]
      }
    ]

    const tasks = deriveSessionBackgroundTasks({ messages, isSessionRunning: false, now: 2000 })
    // Diff & grep dumps must not be misclassified as active background tasks
    expect(tasks.map((t) => t.callId)).not.toContain('tc-diff')
    expect(tasks.map((t) => t.callId)).not.toContain('tc-grep')
    // Daemons with identical common words in output keep distinct callId-based IDs and no bogus taskId
    const daemonA = tasks.find((t) => t.callId === 'tc-daemon-a')!
    const daemonB = tasks.find((t) => t.callId === 'tc-daemon-b')!
    expect(daemonA.id).not.toBe(daemonB.id)
    expect(daemonA.taskId).toBeUndefined()
    expect(daemonB.taskId).toBeUndefined()
    // Real Agy slash-delimited task ID is extracted cleanly
    const agyTask = tasks.find((t) => t.callId === 'tc-agy-slash-id')!
    expect(agyTask.status).toBe('tracking')
    expect(agyTask.taskId).toBe('174563f9-28d5-4501-adcf-804d1215bcd0/task-8')
  })
})

describe('subagentPanelStore activity targets, popover pin, and cross-pane jump bridge', () => {
  it('persists popoverPinned, resolves target selection, and manages pendingToolJump', () => {
    const storage = makeMemoryStorage()
    const store = createSubagentPanelStore(storage)

    expect(store.getState().popoverPinned).toBe(false)
    expect(store.getState().togglePopoverPinned()).toBe(true)
    expect(store.getState().popoverPinned).toBe(true)

    const reloaded = createSubagentPanelStore(storage)
    expect(reloaded.getState().popoverPinned).toBe(true)

    store.getState().selectActivityTarget('s1', { kind: 'task', id: 'bg:task-1' })
    expect(store.getState().bySession.s1?.selectedTarget).toEqual({
      kind: 'task',
      id: 'bg:task-1'
    })

    store.getState().requestToolCallJump('s1', 'call-42')
    const jump = store.getState().pendingToolJump
    expect(jump?.sessionId).toBe('s1')
    expect(jump?.callId).toBe('call-42')

    // Clearing with mismatched nonce is ignored
    store.getState().clearToolCallJump((jump?.nonce ?? 0) + 10)
    expect(store.getState().pendingToolJump).not.toBeNull()

    store.getState().clearToolCallJump(jump?.nonce)
    expect(store.getState().pendingToolJump).toBeNull()
  })

  it('persists independent collapse states for right-workbench subagent and background task sections and recovers from corrupted storage', () => {
    const storage = makeMemoryStorage()
    const store = createSubagentPanelStore(storage)

    expect(store.getState().collapsedSections).toEqual({
      hubSubagents: false,
      hubBackgroundTasks: false,
      activitySubagents: false,
      activityBackgroundTasks: false
    })

    expect(store.getState().toggleSectionCollapsed('hubSubagents')).toBe(true)
    expect(store.getState().toggleSectionCollapsed('activityBackgroundTasks')).toBe(true)
    store.getState().setSectionCollapsed('hubBackgroundTasks', true)

    const reloaded = createSubagentPanelStore(storage)
    expect(reloaded.getState().collapsedSections).toEqual({
      hubSubagents: true,
      hubBackgroundTasks: true,
      activitySubagents: false,
      activityBackgroundTasks: true
    })

    // Corrupted JSON falls back cleanly to expanded defaults
    storage.setItem('patchbay.activitySections.collapsed.v1', '{not-json')
    const recovered = createSubagentPanelStore(storage)
    expect(recovered.getState().collapsedSections).toEqual({
      hubSubagents: false,
      hubBackgroundTasks: false,
      activitySubagents: false,
      activityBackgroundTasks: false
    })
  })
})

describe('Right workbench collapsible subagent and background task sections', () => {
  it('wires both WorkbenchHubView and WorkbenchActivityView subagent and background task groups as collapsible buttons with chevron indicators', async () => {
    const repoRoot = path.resolve(__dirname, '..')
    const hubSrc = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/components/WorkbenchHubView.tsx'),
      'utf8'
    )
    const activitySrc = fs.readFileSync(
      path.join(repoRoot, 'src/renderer/components/WorkbenchActivityView.tsx'),
      'utf8'
    )

    // Hub view wires independent collapse toggles & aria-expanded for both sections
    expect(hubSrc).toContain("toggleSectionCollapsed('hubSubagents')")
    expect(hubSrc).toContain("toggleSectionCollapsed('hubBackgroundTasks')")
    expect(hubSrc).toContain('aria-expanded={!subagentsCollapsed}')
    expect(hubSrc).toContain('aria-expanded={!backgroundTasksCollapsed}')
    expect(hubSrc).toContain('{!subagentsCollapsed && (')
    expect(hubSrc).toContain('{!backgroundTasksCollapsed && (')

    // Activity view wires independent collapse toggles & aria-expanded for both rail groups
    expect(activitySrc).toContain("toggleSectionCollapsed('activitySubagents')")
    expect(activitySrc).toContain("toggleSectionCollapsed('activityBackgroundTasks')")
    expect(activitySrc).toContain('aria-expanded={!subagentsCollapsed}')
    expect(activitySrc).toContain('aria-expanded={!backgroundTasksCollapsed}')

    // Render smoke test via dynamic imports (keeps tsconfig.node.json free of DOM/React ambient types)
    const reactMod = 'react'
    const reactDomServerMod = 'react-dom/server'
    const React = (await import(reactMod)) as {
      createElement: (comp: unknown, props: Record<string, unknown>) => unknown
    }
    const { renderToStaticMarkup } = (await import(reactDomServerMod)) as {
      renderToStaticMarkup: (element: unknown) => string
    }
    const { WorkbenchHubView } = await vi.importActual<{
      WorkbenchHubView: unknown
    }>('../src/renderer/components/WorkbenchHubView')
    const { WorkbenchActivityView } = await vi.importActual<{
      WorkbenchActivityView: unknown
    }>('../src/renderer/components/WorkbenchActivityView')

    const project: Project = {
      id: 'proj-collapse',
      groupId: null,
      name: 'Patchbay',
      rootPath: 'D:\\WorkSapce\\apps\\patchbay',
      vcsType: 'git',
      sortOrder: 0,
      defaultEngine: 'agy',
      defaultModel: null,
      defaultMode: null,
      createdAt: 1000
    }
    const session: Session = {
      id: 'session-collapse-test',
      projectId: project.id,
      groupId: null,
      title: 'Collapse Test Session',
      engine: 'agy',
      externalSessionId: null,
      model: null,
      mode: 'auto',
      status: 'running',
      unread: false,
      pinned: false,
      neverExpire: false,
      sortOrder: 0,
      tags: [],
      lastActiveAt: 2000,
      archivedAt: null,
      createdAt: 1000,
      parentSessionId: null,
      handoffPath: null
    }
    const terminals: TerminalTabInfo[] = [
      {
        terminalId: 'term-1',
        projectId: project.id,
        title: 'Dev Server Terminal',
        cwd: project.rootPath,
        shell: 'pwsh.exe',
        alive: true,
        createdAt: 1000
      }
    ]

    const hubHtml = renderToStaticMarkup(
      React.createElement(WorkbenchHubView, {
        project,
        scopedSession: session,
        sessionDiffs: [],
        vcsKind: 'git',
        vcsBranch: 'main',
        vcsStatus: [],
        pendingReviewCommentCount: 0,
        terminals,
        terminalTitleOverrides: {},
        terminalExitCodes: {},
        enabledPluginCount: 0,
        showDetachedPopout: false,
        onOpenReview: () => {},
        onOpenFiles: () => {},
        onOpenVcs: () => {},
        onOpenTerminal: () => {},
        onOpenPlugins: () => {},
        onOpenActivity: () => {},
        onOpenFilePreview: () => {},
        onOpenFileDiff: () => {},
        onOpenDetachedPopout: () => {},
        onRefreshWorkspace: () => {}
      })
    )
    expect(hubHtml).toContain('class="workbench-hub-section-header"')
    expect(hubHtml).toContain('aria-expanded="true"')
    expect(hubHtml).toContain('fold-chevron open')
    expect(hubHtml).toContain('Dev Server Terminal')

    const activityHtml = renderToStaticMarkup(
      React.createElement(WorkbenchActivityView, {
        scopedSession: session,
        onBackToHub: () => {}
      })
    )
    expect(activityHtml).toContain('data-testid="workbench-activity-view"')
  })
})

describe('RightWorkbench activity tab & persistence boundary', () => {
  it('opens builtin:activity on demand without mutating default builtin tabs and strips it from persistence', async () => {
    const storeModule = '@renderer/stores/workbenchStore'
    const { createWorkbenchStore } = await import(storeModule)
    const storage = makeMemoryStorage()
    const onRevealWorkbench = vi.fn()
    const store = createWorkbenchStore(makeStubWorkbenchDeps(), {
      storage,
      persistThrottleMs: 0,
      onRevealWorkbench
    })

    store.getState().ensureProject('proj-1')
    store.getState().openActivityTab('proj-1')
    expect(onRevealWorkbench).toHaveBeenCalledTimes(1)
    expect(store.getState().byProject['proj-1']?.activeTabId).toBe('builtin:activity')
    expect(store.getState().byProject['proj-1']?.tabs.map((t: { id: string }) => t.id)).toEqual([
      'builtin:hub',
      'builtin:diff',
      'builtin:files',
      'builtin:vcs',
      'builtin:terminal',
      'builtin:plugins'
    ])

    // Persisted meta falls back to builtin:hub when activeTabId was builtin:activity
    const serialized = serializeProjectWorkbenchMeta({
      tabs: store.getState().byProject['proj-1']!.tabs,
      activeTabId: 'builtin:activity',
      expandedDirs: {},
      tabScrollById: {}
    })
    expect(serialized.activeTabId).toBe('builtin:hub')
    expect(serialized.tabs.some((t) => t.id === 'builtin:activity')).toBe(false)
  })
})

describe('chatStoreFactory backgroundTasksBySession integration', () => {
  it('tracks live tool.call timestamps, folds manage_task kill, clears running commands on abortTurn, and restores history on loadSession', async () => {
    const historyMessages: ChatMessage[] = [
      {
        id: 'm1',
        sessionId: 's-hist',
        role: 'assistant',
        content: 'Started cron watcher',
        createdAt: 5000,
        toolCalls: [
          {
            callId: 'hist-cron-1',
            name: 'Run schedule',
            argsPreview: JSON.stringify({ CronExpression: '0 * * * *', Prompt: 'Hourly check' }),
            status: 'done',
            outputPreview: 'TaskId: sched-hist-1'
          }
        ]
      }
    ]

    const chatStore = createChatStore({
      transport: {
        getSessionMessages: vi.fn(async (sid: string) => (sid === 's-hist' ? historyMessages : [])),
        getSessionRuntime: vi.fn(async (sid: string) => ({
          sessionId: sid,
          models: [],
          pendingApprovals: [],
          supportsSteer: false
        })),
        getSessionUsageSummary: vi.fn(async (sid: string) => ({
          sessionId: sid,
          turnCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          latestContextUsed: null,
          latestContextWindow: null,
          cacheHitRate: 0
        })),
        sendPrompt: vi.fn(async () => {}),
        setSessionMode: vi.fn(async () => ({} as never)),
        respondApproval: vi.fn(async () => {}),
        abortTurn: vi.fn(async () => {}),
        resumeSession: vi.fn(async (sid: string) => ({
          sessionId: sid,
          models: [],
          pendingApprovals: [],
          supportsSteer: false
        })),
        triggerCompact: vi.fn(async () => {})
      },
      refreshWorkspace: vi.fn(async () => {})
    })

    // 1. Live streaming envelopes record envelope.timestamp and update backgroundTasksBySession
    const envelopes: EventEnvelope[] = [
      {
        seq: 1,
        sessionId: 's-live',
        timestamp: 20_000,
        event: { type: 'turn.started', turnId: 'turn-1' }
      },
      {
        seq: 2,
        sessionId: 's-live',
        timestamp: 20_100,
        event: {
          type: 'tool.call',
          callId: 'call-daemon',
          name: 'Run run_command',
          argsPreview: JSON.stringify({ CommandLine: 'npm run dev', IsDaemon: true }),
          status: 'done',
          outputPreview: 'Running in background. TaskId: dev-77'
        }
      },
      {
        seq: 3,
        sessionId: 's-live',
        timestamp: 20_500,
        event: {
          type: 'tool.call',
          callId: 'call-codex-long',
          name: 'commandExecution',
          argsPreview: 'npm run build',
          status: 'running'
        }
      }
    ]
    chatStore.getState().handleEnvelopes(envelopes)

    const liveTasks = chatStore.getState().backgroundTasksBySession['s-live'] ?? []
    expect(liveTasks).toHaveLength(2)
    const codexTask = liveTasks.find((t) => t.callId === 'call-codex-long')!
    expect(codexTask.startedAt).toBe(20_500)
    expect(codexTask.visibleAfterMs).toBe(20_500 + LONG_RUNNING_COMMAND_THRESHOLD_MS)

    // 2. manage_task(kill) folds into daemon task cleanly
    chatStore.getState().handleEnvelopes([
      {
        seq: 4,
        sessionId: 's-live',
        timestamp: 25_000,
        event: {
          type: 'tool.call',
          callId: 'call-kill',
          name: 'manage_task',
          argsPreview: JSON.stringify({ Action: 'kill', TaskId: 'dev-77' }),
          status: 'done',
          outputPreview: 'Killed task dev-77'
        }
      }
    ])
    const afterKill = chatStore.getState().backgroundTasksBySession['s-live'] ?? []
    expect(afterKill.find((t) => t.callId === 'call-daemon')?.status).toBe('stopped')

    // 3. abortTurn clears in-flight streaming command cleanly
    await chatStore.getState().abortTurn('s-live')
    expect(chatStore.getState().backgroundTasksBySession['s-live']).toBeUndefined()

    // 4. loadSession restores persisted schedule tasks from messages
    await chatStore.getState().loadSession('s-hist')
    const histTasks = chatStore.getState().backgroundTasksBySession['s-hist'] ?? []
    expect(histTasks).toHaveLength(1)
    expect(histTasks[0]?.kind).toBe('schedule')
    expect(histTasks[0]?.status).toBe('scheduled')

    // 5. Failed rewind sendPrompt restores previous messages AND recomputes backgroundTasksBySession
    const failingStore = createChatStore({
      transport: {
        getSessionMessages: vi.fn(async (): Promise<ChatMessage[]> => [
          { id: 'u1', sessionId: 's-rw', role: 'user', content: 'start', createdAt: 1000 },
          ...historyMessages.map((m) => ({ ...m, sessionId: 's-rw' }))
        ]),
        getSessionRuntime: vi.fn(async (sid: string) => ({
          sessionId: sid,
          models: [],
          pendingApprovals: [],
          supportsSteer: false
        })),
        getSessionUsageSummary: vi.fn(async (sid: string) => ({
          sessionId: sid,
          turnCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedReadTokens: 0,
          cachedWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
          latestContextUsed: null,
          latestContextWindow: null,
          cacheHitRate: 0
        })),
        sendPrompt: vi.fn(async () => {
          throw new Error('network failed')
        }),
        setSessionMode: vi.fn(async () => ({} as never)),
        respondApproval: vi.fn(async () => {}),
        abortTurn: vi.fn(async () => {}),
        resumeSession: vi.fn(async (sid: string) => ({
          sessionId: sid,
          models: [],
          pendingApprovals: [],
          supportsSteer: false
        })),
        triggerCompact: vi.fn(async () => {})
      },
      refreshWorkspace: vi.fn(async () => {})
    })
    await failingStore.getState().loadSession('s-rw')
    expect(failingStore.getState().backgroundTasksBySession['s-rw']).toHaveLength(1)
    const ok = await failingStore
      .getState()
      .sendPrompt({ sessionId: 's-rw', text: 'retry', rewindFromMessageId: 'u1' })
    expect(ok).toBe(false)
    expect(failingStore.getState().backgroundTasksBySession['s-rw']).toHaveLength(1)
    expect(failingStore.getState().backgroundTasksBySession['s-rw']?.[0]?.callId).toBe('hist-cron-1')
  })
})
