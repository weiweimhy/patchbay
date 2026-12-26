import type {
  OrchestrationDispatchKind,
  OrchestrationTopologyNode,
  OrchestrationTreeSnapshot,
  OrchestrationTreeSummary
} from '@shared/types'

export function formatDispatchKindLabel(kind: OrchestrationDispatchKind | null): string {
  switch (kind) {
    case 'mcp-create':
      return 'MCP 派单'
    case 'mcp-fork':
      return 'MCP 分叉'
    case 'switch-engine':
      return '切换引擎'
    case 'manual-fork':
      return '会话分叉'
    case 'runbook':
      return 'Runbook'
    default:
      return '根节点'
  }
}

export function formatOrchestrationStatusMeta(
  node: Pick<
    OrchestrationTopologyNode,
    'status' | 'hasActiveTurn' | 'pendingApprovalsCount' | 'stalledSince'
  >
): { label: string; tone: 'approval' | 'running' | 'stalled' | 'error' | 'idle' } {
  if (node.pendingApprovalsCount > 0 || node.status === 'waiting-approval') {
    return {
      label: node.pendingApprovalsCount > 0 ? `待审批 (${node.pendingApprovalsCount})` : '待审批',
      tone: 'approval'
    }
  }
  if (node.stalledSince !== null && (node.hasActiveTurn || node.status === 'running')) {
    return { label: '疑似卡顿', tone: 'stalled' }
  }
  if (node.hasActiveTurn || node.status === 'running') {
    return { label: '运行中', tone: 'running' }
  }
  if (node.status === 'error') {
    return { label: '报错', tone: 'error' }
  }
  return { label: '空闲', tone: 'idle' }
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0'
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`
  return String(Math.round(tokens))
}

export function formatContextPercent(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return '—'
  return `${Math.round(Math.max(0, Math.min(1, ratio)) * 100)}%`
}

export function formatRelativeAge(ts: number, now = Date.now()): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—'
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000))
  if (diffSec < 60) return '刚刚'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`
  return `${Math.floor(diffSec / 86400)} 天前`
}

/**
 * Produces DFS pre-order node rows with visual tree connectors so arbitrary
 * multi-branch orchestration DAGs render as an easy-to-scan hierarchy.
 */
export interface RenderedTopologyRow {
  node: OrchestrationTopologyNode
  indentDepth: number
  isLastChild: boolean
  hasActiveSubtree: boolean
}

export function buildOrderedTopologyRows(
  snapshot: OrchestrationTreeSnapshot | null
): RenderedTopologyRow[] {
  if (!snapshot || snapshot.nodes.length === 0) return []
  const byId = new Map(snapshot.nodes.map((n) => [n.sessionId, n]))
  const rootId = snapshot.summary.rootSessionId
  if (!byId.has(rootId)) return []

  const activeMemo = new Map<string, boolean>()
  const computeSubtreeActive = (sid: string, visiting: Set<string>): boolean => {
    if (activeMemo.has(sid)) return activeMemo.get(sid)!
    if (visiting.has(sid)) return false
    visiting.add(sid)
    const n = byId.get(sid)
    if (!n) return false
    let active = n.hasActiveTurn || n.status === 'running' || n.pendingApprovalsCount > 0
    for (const cid of n.childSessionIds) {
      if (computeSubtreeActive(cid, visiting)) active = true
    }
    visiting.delete(sid)
    activeMemo.set(sid, active)
    return active
  }

  const visited = new Set<string>()
  const rows: RenderedTopologyRow[] = []

  const dfs = (sid: string, depth: number, isLastChild: boolean): void => {
    if (visited.has(sid)) return
    const node = byId.get(sid)
    if (!node) return
    visited.add(sid)
    rows.push({
      node,
      indentDepth: depth,
      isLastChild,
      hasActiveSubtree: computeSubtreeActive(sid, new Set())
    })
    const liveChildren = node.childSessionIds.filter((cid) => byId.has(cid) && !visited.has(cid))
    liveChildren.forEach((cid, idx) => {
      dfs(cid, depth + 1, idx === liveChildren.length - 1)
    })
  }

  dfs(rootId, 0, true)

  // Include any remaining detached nodes safely
  for (const node of snapshot.nodes) {
    if (!visited.has(node.sessionId)) {
      dfs(node.sessionId, node.depth, true)
    }
  }

  return rows
}

export function resolveInitialSelectedTreeRoot(
  trees: readonly OrchestrationTreeSummary[],
  focusSessionId: string | null,
  focusTree: OrchestrationTreeSnapshot | null
): string | null {
  if (focusTree) return focusTree.summary.rootSessionId
  if (focusSessionId && trees.some((t) => t.rootSessionId === focusSessionId)) {
    return focusSessionId
  }
  return trees[0]?.rootSessionId ?? null
}
