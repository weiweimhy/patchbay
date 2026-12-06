import { create } from 'zustand'
import type { EventEnvelope, WorkflowRunState } from '@shared/events'
import type { IPatchbayTransport } from '@shared/transport'
import type { HandoffFileContent, HandoffFileMeta, WorkflowTemplate } from '@shared/types'
import { applyWorkflowEnvelope, upsertWorkflowRun } from './workflowEventReducer'

export interface WorkflowState {
  templates: WorkflowTemplate[]
  templatesLoaded: boolean
  templatesLoading: boolean
  runsBySession: Record<string, WorkflowRunState[]>
  activeRunIdBySession: Record<string, string | null>
  handoffsBySession: Record<string, HandoffFileMeta[]>
  lastSeqBySession: Record<string, number>
  startingBySession: Record<string, boolean>
  retryingStepKeyBySession: Record<string, string | null>
  abortingRunIdBySession: Record<string, string | null>
  actionErrorBySession: Record<string, string | null>
  drawerHandoff: HandoffFileContent | null
  drawerLoading: boolean
  drawerError: string | null

  loadTemplates(reload?: boolean): Promise<void>
  resetSessionCursor(sessionId: string, latestSeq: number, hostEpochId: string): void
  reset(): void
  loadSessionWorkflows(sessionId: string): Promise<void>
  refreshSessionHandoffs(sessionId: string): Promise<void>
  handleEnvelope(envelope: EventEnvelope): void
  startWorkflow(input: {
    sessionId: string
    templateId: string
    taskPrompt: string
  }): Promise<WorkflowRunState | null>
  retryWorkflowStep(sessionId: string, runId: string, stepId: string): Promise<void>
  abortWorkflow(sessionId: string, runId: string): Promise<void>
  selectRun(sessionId: string, runId: string): void
  openHandoffDrawer(sessionId: string, fileName: string): Promise<void>
  closeHandoffDrawer(): void
  clearSessionError(sessionId: string): void
}

export interface WorkflowStoreDeps {
  transport: Pick<
    IPatchbayTransport,
    | 'listWorkflowTemplates'
    | 'reloadWorkflowTemplates'
    | 'listWorkflowRuns'
    | 'listSessionHandoffs'
    | 'readSessionHandoff'
    | 'startWorkflow'
    | 'retryWorkflowStep'
    | 'abortWorkflow'
  >
  refreshWorkspace: () => Promise<void>
  loadChatSession: (sessionId: string) => Promise<void>
}

export function createWorkflowStore(deps: WorkflowStoreDeps) {
  const { transport, refreshWorkspace, loadChatSession } = deps
  const sessionEpochs = new Map<string, string>()
  let generation = 0
  let drawerRequestId = 0

  return create<WorkflowState>((set, get) => ({
    templates: [],
    templatesLoaded: false,
    templatesLoading: false,
    runsBySession: {},
    activeRunIdBySession: {},
    handoffsBySession: {},
    lastSeqBySession: {},
    startingBySession: {},
    retryingStepKeyBySession: {},
    abortingRunIdBySession: {},
    actionErrorBySession: {},
    drawerHandoff: null,
    drawerLoading: false,
    drawerError: null,

    resetSessionCursor(sessionId, latestSeq, hostEpochId) {
      sessionEpochs.set(sessionId, hostEpochId)
      set((state) => ({
        lastSeqBySession: { ...state.lastSeqBySession, [sessionId]: latestSeq }
      }))
    },

    reset() {
      generation++
      drawerRequestId++
      sessionEpochs.clear()
      set({
        templates: [],
        templatesLoaded: false,
        templatesLoading: false,
        runsBySession: {},
        activeRunIdBySession: {},
        handoffsBySession: {},
        lastSeqBySession: {},
        startingBySession: {},
        retryingStepKeyBySession: {},
        abortingRunIdBySession: {},
        actionErrorBySession: {},
        drawerHandoff: null,
        drawerLoading: false,
        drawerError: null
      })
    },

    async loadTemplates(reload = false) {
      set({ templatesLoading: true })
      try {
        const templates = reload
          ? await transport.reloadWorkflowTemplates()
          : await transport.listWorkflowTemplates()
        set({ templates, templatesLoaded: true, templatesLoading: false })
      } catch {
        set({ templatesLoading: false })
      }
    },

    async loadSessionWorkflows(sessionId) {
      const epoch = sessionEpochs.get(sessionId)
      const request = generation
      const previousRuns = get().runsBySession[sessionId]
      const [runs, handoffs] = await Promise.all([
        transport.listWorkflowRuns(sessionId),
        transport.listSessionHandoffs(sessionId)
      ])
      set((state) => {
        if (
          request !== generation ||
          epoch !== sessionEpochs.get(sessionId) ||
          previousRuns !== state.runsBySession[sessionId]
        ) {
          return state
        }
        const currentSelected = state.activeRunIdBySession[sessionId] ?? null
        const stillExists = currentSelected && runs.some((r) => r.runId === currentSelected)
        return {
          runsBySession: { ...state.runsBySession, [sessionId]: runs },
          handoffsBySession: { ...state.handoffsBySession, [sessionId]: handoffs },
          activeRunIdBySession: {
            ...state.activeRunIdBySession,
            [sessionId]: stillExists ? currentSelected : runs[0]?.runId ?? null
          }
        }
      })
    },

    async refreshSessionHandoffs(sessionId) {
      try {
        const handoffs = await transport.listSessionHandoffs(sessionId)
        set((state) => ({
          handoffsBySession: { ...state.handoffsBySession, [sessionId]: handoffs }
        }))
      } catch {
        // Ignore transient read errors
      }
    },

    handleEnvelope(envelope) {
      const res = applyWorkflowEnvelope(
        {
          runsBySession: get().runsBySession,
          activeRunIdBySession: get().activeRunIdBySession,
          lastSeqBySession: get().lastSeqBySession
        },
        envelope
      )
      if (!res.applied) return

      set({
        runsBySession: res.nextState.runsBySession,
        activeRunIdBySession: res.nextState.activeRunIdBySession,
        lastSeqBySession: res.nextState.lastSeqBySession
      })

      if (res.shouldRefreshHandoffs) {
        void get().refreshSessionHandoffs(envelope.sessionId)
        void loadChatSession(envelope.sessionId)
      }
      if (res.shouldRefreshWorkspace) {
        void refreshWorkspace()
      }
    },

    async startWorkflow(input) {
      set((state) => ({
        startingBySession: { ...state.startingBySession, [input.sessionId]: true },
        actionErrorBySession: { ...state.actionErrorBySession, [input.sessionId]: null }
      }))
      try {
        const run = await transport.startWorkflow(input)
        set((state) => ({
          startingBySession: { ...state.startingBySession, [input.sessionId]: false },
          runsBySession: {
            ...state.runsBySession,
            [input.sessionId]: upsertWorkflowRun(state.runsBySession[input.sessionId], run)
          },
          activeRunIdBySession: {
            ...state.activeRunIdBySession,
            [input.sessionId]: run.runId
          }
        }))
        void refreshWorkspace()
        return run
      } catch (err) {
        set((state) => ({
          startingBySession: { ...state.startingBySession, [input.sessionId]: false },
          actionErrorBySession: {
            ...state.actionErrorBySession,
            [input.sessionId]: err instanceof Error ? err.message : String(err)
          }
        }))
        return null
      }
    },

    async retryWorkflowStep(sessionId, runId, stepId) {
      const stepKey = `${runId}:${stepId}`
      const current = get()
      if (
        current.retryingStepKeyBySession[sessionId] ||
        current.abortingRunIdBySession[sessionId]
      ) {
        return
      }
      set((state) => ({
        retryingStepKeyBySession: { ...state.retryingStepKeyBySession, [sessionId]: stepKey },
        actionErrorBySession: { ...state.actionErrorBySession, [sessionId]: null }
      }))
      try {
        const run = await transport.retryWorkflowStep(runId, stepId)
        set((state) => ({
          runsBySession: {
            ...state.runsBySession,
            [sessionId]: upsertWorkflowRun(state.runsBySession[sessionId], run)
          },
          activeRunIdBySession: {
            ...state.activeRunIdBySession,
            [sessionId]: run.runId
          }
        }))
        void refreshWorkspace()
      } catch (err) {
        set((state) => ({
          actionErrorBySession: {
            ...state.actionErrorBySession,
            [sessionId]: err instanceof Error ? err.message : String(err)
          }
        }))
      } finally {
        set((state) => ({
          retryingStepKeyBySession: { ...state.retryingStepKeyBySession, [sessionId]: null }
        }))
      }
    },

    async abortWorkflow(sessionId, runId) {
      if (get().abortingRunIdBySession[sessionId] === runId) {
        return
      }
      set((state) => ({
        abortingRunIdBySession: { ...state.abortingRunIdBySession, [sessionId]: runId },
        actionErrorBySession: { ...state.actionErrorBySession, [sessionId]: null }
      }))
      try {
        const run = await transport.abortWorkflow(runId)
        set((state) => ({
          runsBySession: {
            ...state.runsBySession,
            [sessionId]: upsertWorkflowRun(state.runsBySession[sessionId], run)
          }
        }))
        void refreshWorkspace()
      } catch (err) {
        set((state) => ({
          actionErrorBySession: {
            ...state.actionErrorBySession,
            [sessionId]: err instanceof Error ? err.message : String(err)
          }
        }))
      } finally {
        set((state) => ({
          abortingRunIdBySession: { ...state.abortingRunIdBySession, [sessionId]: null }
        }))
      }
    },

    selectRun(sessionId, runId) {
      set((state) => ({
        activeRunIdBySession: { ...state.activeRunIdBySession, [sessionId]: runId }
      }))
    },

    async openHandoffDrawer(sessionId, fileName) {
      const reqId = ++drawerRequestId
      const reqGen = generation
      set({ drawerLoading: true, drawerError: null })
      try {
        const file = await transport.readSessionHandoff(sessionId, fileName)
        if (reqId !== drawerRequestId || reqGen !== generation) return
        set({ drawerHandoff: file, drawerLoading: false, drawerError: null })
      } catch (err) {
        if (reqId !== drawerRequestId || reqGen !== generation) return
        set({
          drawerLoading: false,
          drawerError: err instanceof Error ? err.message : String(err)
        })
      }
    },

    closeHandoffDrawer() {
      drawerRequestId++
      set({ drawerHandoff: null, drawerLoading: false, drawerError: null })
    },

    clearSessionError(sessionId) {
      set((state) => ({
        actionErrorBySession: { ...state.actionErrorBySession, [sessionId]: null }
      }))
    }
  }))
}
