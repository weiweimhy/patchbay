import type {
  ApprovalRule,
  ApprovalRuleKind,
  ApprovalRuleMatchType
} from './types'
import { asRecordOrNull as asRecord } from './runtimeGuards'

export interface HardGuardCheckResult {
  blockedByHardGuard: boolean
  reason?: string
}

export interface ApprovalEvaluationInput {
  kind: 'file' | 'command' | 'other'
  summary: string
  rawPayload?: unknown
  diffPreviews?: ReadonlyArray<{ path?: string; diff?: string }>
}

export interface ApprovalEvaluationOptions {
  isRemoteTriggered?: boolean
  forceApproval?: boolean
  projectRootPath?: string | null
}

export interface ApprovalEvaluationResult {
  autoAllow: boolean
  blockedByHardGuard: boolean
  reason?: string
  matchedRule?: ApprovalRule
}

export interface QuickApprovalRuleDraft {
  kind: ApprovalRuleKind
  pattern: string
  matchType: ApprovalRuleMatchType
  label: string
}

const MAX_PAYLOAD_SCAN_DEPTH = 6
const MAX_PAYLOAD_STRINGS = 120

const COMMAND_KEYS = ['command', 'CommandLine', 'cmd', 'parsedCmd', 'argv', 'script', 'shellCommand']
const FILE_KEYS = [
  'path',
  'Path',
  'filePath',
  'file_path',
  'targetFile',
  'TargetFile',
  'targetPath',
  'TargetPath',
  'file',
  'files',
  'paths',
  'destination',
  'dest',
  'uri'
]
const NESTED_RECORD_KEYS = ['params', 'input', 'arguments', 'args', 'toolCall', 'payload']

interface HardGuardRule {
  pattern: RegExp
  reason: string
}

// Git global options supporting short flags (-C "path with spaces", -c key="val"),
// long flags with =value (--git-dir=.git, --work-tree="C:\repo"), and standalone flags (--no-pager)
// without exponential backtracking when multiple flags precede a benign subcommand.
const GIT_EQ_VALUE = `(?:"[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\s;&|"'\\r\\n]+)`
const GIT_SPACE_VALUE = `(?:"[^"\\r\\n]*"|'[^'\\r\\n]*'|[^-\\s;&|"'\\r\\n]+(?:=(?:"[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\s;&|"'\\r\\n]*))?)`
const GIT_GLOBAL_OPTS = `(?:\\s+(?:-[A-Za-z](?:\\s+${GIT_SPACE_VALUE})?|--[\\w-]+(?:=${GIT_EQ_VALUE}|\\s+${GIT_SPACE_VALUE})?))*`

/**
 * Unbypassable hard-guard patterns for destructive commands, irreversible VCS/remote writes,
 * piped remote script execution, privilege escalation, path traversal, and credential paths.
 */
const DANGEROUS_COMMAND_RULES: readonly HardGuardRule[] = [
  {
    pattern: /(?:^|[\s;&|`(])rm\s+(?:[^\n;&|]*\s)?(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\b/i,
    reason: '高危硬拦截：检测到递归删除命令 (rm -r / rm -rf)'
  },
  {
    pattern: /(?:^|[\s;&|`(])(?:Remove-Item|ri|del|erase)\b[^\n;&|]*-(?:Recurse|r)\b/i,
    reason: '高危硬拦截：检测到递归删除命令 (Remove-Item -Recurse)'
  },
  {
    pattern: /(?:^|[\s;&|`(])(?:del|erase)\b[^\n;&|]*\/s\b/i,
    reason: '高危硬拦截：检测到 Windows 递归删除命令 (del /s)'
  },
  {
    pattern: /(?:^|[\s;&|`(])(?:rmdir|rd)\b[^\n;&|]*\/s\b/i,
    reason: '高危硬拦截：检测到 Windows 目录强制删除命令 (rmdir /s)'
  },
  {
    pattern: /(?:^|[\s;&|`(])(?:format\s+[a-z]:|mkfs(?:\.[a-z0-9]+)?\b|dd\s+if=|Clear-Disk\b|shred\b)/i,
    reason: '高危硬拦截：检测到磁盘格式化或底层覆写命令'
  },
  {
    pattern: new RegExp(`\\bgit(?:\\.exe)?\\b${GIT_GLOBAL_OPTS}\\s+push\\b`, 'i'),
    reason: '高危硬拦截：检测到 Git 远程推送命令 (git push)'
  },
  {
    pattern: new RegExp(`\\bgit(?:\\.exe)?\\b${GIT_GLOBAL_OPTS}\\s+reset\\b[^\\n;&|]*--hard\\b`, 'i'),
    reason: '高危硬拦截：检测到 Git 不可逆重置命令 (git reset --hard)'
  },
  {
    pattern: new RegExp(
      `\\bgit(?:\\.exe)?\\b${GIT_GLOBAL_OPTS}\\s+clean\\b[^\\n;&|]*(?:-[a-zA-Z]*f[a-zA-Z]*|--force)\\b`,
      'i'
    ),
    reason: '高危硬拦截：检测到 Git 不可逆清理命令 (git clean -f)'
  },
  {
    pattern: /\bsvn(?:\.exe)?\b[^\n;&|]*\b(?:commit|ci)\b/i,
    reason: '高危硬拦截：检测到 SVN 远程提交命令 (svn commit)'
  },
  {
    pattern:
      /\b(?:curl|wget|Invoke-WebRequest|iwr|irm|Invoke-RestMethod)\b[^\n]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|fish|pwsh(?:\.exe)?|powershell(?:\.exe)?|cmd(?:\.exe)?|iex|Invoke-Expression|python3?|node)\b/i,
    reason: '高危硬拦截：检测到远程脚本管道执行 (curl/wget | sh/bash/iex)'
  },
  {
    pattern: /(?:^|[\s;&|`(|])(?:iex|Invoke-Expression)\b/i,
    reason: '高危硬拦截：检测到动态代码执行命令 (iex / Invoke-Expression)'
  },
  {
    pattern: /(?:^|[\s;&|`(])sudo\b/i,
    reason: '高危硬拦截：检测到提权命令 (sudo)'
  },
  {
    pattern: /(?:^|[\s;&|`(])runas(?:\.exe)?\b/i,
    reason: '高危硬拦截：检测到 Windows 提权命令 (runas)'
  },
  {
    pattern: /(?:^|[\s;&|`(])doas\b|-Verb\s+['"]?RunAs['"]?/i,
    reason: '高危硬拦截：检测到系统提权命令'
  }
]

const SENSITIVE_PATH_RULES: readonly HardGuardRule[] = [
  {
    pattern: /(?:^|[\\/\s'"=:])\.\.(?:[\\/\s'":;,)]|$)/,
    reason: '高危硬拦截：检测到路径穿越 (..)'
  },
  {
    pattern: /(?:^|[\\/\s'"=:])\.env(?:\.[a-zA-Z0-9._-]+)?(?=$|[\\/\s'":;,)])/i,
    reason: '高危硬拦截：检测到敏感环境文件 (.env)'
  },
  {
    pattern: /(?:^|[\\/\s'"=:])\.ssh(?=$|[\\/\s'":;,)])/i,
    reason: '高危硬拦截：检测到 SSH 凭据目录 (.ssh)'
  },
  {
    pattern: /(?:^|[\\/\s'"=:])(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.[a-zA-Z0-9_-]+)?(?=$|[\\/\s'":;,)])/i,
    reason: '高危硬拦截：检测到私钥文件 (id_rsa / SSH Key)'
  },
  {
    pattern:
      /(?:^|[\\/\s'"=:])(?:auth\.json|oauth_creds\.json|cookies\.txt|\.npmrc|\.netrc|\.pypirc)(?=$|[\\/\s'":;,)])/i,
    reason: '高危硬拦截：检测到敏感认证凭据文件 (auth.json / oauth_creds.json / cookies.txt)'
  }
]

const SHELL_CHAIN_OR_REDIR_RE = /(?:&&|\|\||[;&|`<>]|\$\(|\r|\n)/

const BARE_SHELL_INTERPRETERS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'fish',
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'wsl',
  'wsl.exe'
])

function collectCandidateRecords(rawPayload: unknown): Record<string, unknown>[] {
  const root = asRecord(rawPayload)
  if (!root) return []
  const records: Record<string, unknown>[] = [root]
  for (const key of NESTED_RECORD_KEYS) {
    const nested = asRecord(root[key])
    if (nested) records.push(nested)
  }
  return records
}

function collectAllPayloadStrings(rawPayload: unknown): string[] {
  const out: string[] = []
  const seen = new WeakSet<object>()

  const visit = (val: unknown, depth: number): void => {
    if (out.length >= MAX_PAYLOAD_STRINGS || depth > MAX_PAYLOAD_SCAN_DEPTH || val == null) return
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed) out.push(trimmed)
      return
    }
    if (Array.isArray(val)) {
      if (seen.has(val)) return
      seen.add(val)
      const joinedStrings = val
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim())
      if (joinedStrings.length > 1 && out.length < MAX_PAYLOAD_STRINGS) {
        out.push(joinedStrings.join(' '))
      }
      for (const item of val) {
        if (out.length >= MAX_PAYLOAD_STRINGS) break
        visit(item, depth + 1)
      }
      return
    }
    if (typeof val === 'object') {
      if (seen.has(val)) return
      seen.add(val)
      for (const child of Object.values(val as Record<string, unknown>)) {
        if (out.length >= MAX_PAYLOAD_STRINGS) break
        visit(child, depth + 1)
      }
    }
  }

  visit(rawPayload, 0)
  return out
}

export function normalizeCommandPattern(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ')
}

export function normalizeFilePattern(raw: string, projectRootPath?: string | null): string {
  let cleaned = raw.trim().replace(/^['"]+|['"]+$/g, '')
  cleaned = cleaned.replace(/^file:\/\//i, '')
  cleaned = cleaned.replace(/^\/+([A-Za-z]:[\\/])/, '$1')
  cleaned = cleaned.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
  cleaned = cleaned.replace(/^\.\//, '')

  if (projectRootPath && projectRootPath.trim()) {
    const normRoot = projectRootPath
      .trim()
      .replace(/\\/g, '/')
      .replace(/\/{2,}/g, '/')
      .replace(/\/+$/, '')
    if (normRoot) {
      const rootLower = normRoot.toLowerCase()
      const cleanedLower = cleaned.toLowerCase()
      if (cleanedLower === rootLower) {
        return ''
      }
      if (cleanedLower.startsWith(`${rootLower}/`)) {
        cleaned = cleaned.slice(normRoot.length + 1)
      }
    }
  }

  if (cleaned.length > 1) {
    cleaned = cleaned.replace(/\/+$/, '')
  }
  return cleaned
}

export function normalizeRulePattern(
  kind: ApprovalRuleKind,
  pattern: string,
  projectRootPath?: string | null
): string {
  if (kind === 'command') {
    return normalizeCommandPattern(pattern)
  }
  return normalizeFilePattern(pattern, projectRootPath)
}

function isAbsolutePathLike(p: string): boolean {
  return /^[a-zA-Z]:\//.test(p) || p.startsWith('/') || p.startsWith('//')
}

function normalizePathForCompare(p: string): string {
  if (/^[a-zA-Z]:\//.test(p)) {
    return p.toLowerCase()
  }
  return p
}

function extractStringOrList(val: unknown, asCommand: boolean): string[] {
  if (typeof val === 'string') {
    const trimmed = val.trim()
    return trimmed ? [trimmed] : []
  }
  if (Array.isArray(val)) {
    const parts = val
      .filter((item): item is string | number => typeof item === 'string' || typeof item === 'number')
      .map((item) => String(item).trim())
      .filter(Boolean)
    if (parts.length === 0) return []
    return asCommand ? [parts.join(' ')] : parts
  }
  return []
}

function stripLeadingApprovalLabel(kind: 'command' | 'file', summary: string): string {
  const trimmed = summary.trim()
  if (!trimmed) return ''
  // Strip optional workflow prefix like `[编排:step1/AGY] ...`
  const noWf = trimmed.replace(/^\[编排:[^\]]+\]\s*/, '')
  if (kind === 'command') {
    return noWf
      .replace(/^(?:运行命令|执行命令|Run command|Execute command|Command)\s*[:：]\s*/i, '')
      .trim()
  }
  return noWf
    .replace(
      /^(?:修改文件|编辑文件|写入文件|创建文件|删除文件|文件修改|Edit file|Write file|Create file|Modify file|File)\s*[:：]?\s*/i,
      ''
    )
    .trim()
}

function isApprovalPayloadIncomplete(rawPayload: unknown): boolean {
  const rec = asRecord(rawPayload)
  if (!rec) return false
  return rec.truncated === true || rec.targetMissing === true
}

export function extractApprovalTargets(
  kind: 'file' | 'command' | 'other',
  summary: string,
  rawPayload?: unknown,
  projectRootPath?: string | null,
  diffPreviews?: ReadonlyArray<{ path?: string }>
): string[] {
  if (kind === 'other') return []
  const records = collectCandidateRecords(rawPayload)
  const keys = kind === 'command' ? COMMAND_KEYS : FILE_KEYS
  const found: string[] = []

  for (const rec of records) {
    for (const key of keys) {
      const extracted = extractStringOrList(rec[key], kind === 'command')
      for (const item of extracted) {
        const normalized = normalizeRulePattern(kind, item, projectRootPath)
        if (normalized && !found.includes(normalized)) {
          found.push(normalized)
        }
      }
    }
  }

  const previewList: ReadonlyArray<{ path?: string }> = Array.isArray(diffPreviews)
    ? (diffPreviews as ReadonlyArray<{ path?: string }>)
    : []
  if (kind === 'file' && previewList.length > 0) {
    for (const preview of previewList) {
      if (typeof preview?.path === 'string' && preview.path.trim()) {
        const normalized = normalizeRulePattern('file', preview.path, projectRootPath)
        if (normalized && !found.includes(normalized)) {
          found.push(normalized)
        }
      }
    }
  }

  if (found.length === 0 && !isApprovalPayloadIncomplete(rawPayload) && typeof summary === 'string' && summary.trim()) {
    const fallback = normalizeRulePattern(
      kind,
      stripLeadingApprovalLabel(kind, summary),
      projectRootPath
    )
    if (fallback) found.push(fallback)
  }

  return found
}

/**
 * Unbypassable hard guard: inspects summary + all rawPayload strings for dangerous
 * commands, irreversible VCS/remote writes, piped remote scripts, privilege escalation,
 * path traversal, and sensitive credential paths.
 */
export function isDangerousApproval(
  kind: 'file' | 'command' | 'other',
  summary: string,
  rawPayload?: unknown,
  diffPreviews?: ReadonlyArray<{ path?: string }>
): HardGuardCheckResult {
  const texts: string[] = []
  if (typeof summary === 'string' && summary.trim()) {
    texts.push(summary.trim())
  }
  for (const str of collectAllPayloadStrings(rawPayload)) {
    texts.push(str)
  }
  if (Array.isArray(diffPreviews)) {
    for (const preview of diffPreviews) {
      if (typeof preview?.path === 'string' && preview.path.trim()) {
        texts.push(preview.path.trim())
      }
    }
  }

  for (const text of texts) {
    if (text.includes('\0')) {
      return { blockedByHardGuard: true, reason: '高危硬拦截：检测到非法空字节控制字符' }
    }
    for (const rule of SENSITIVE_PATH_RULES) {
      if (rule.pattern.test(text)) {
        return { blockedByHardGuard: true, reason: rule.reason }
      }
    }
    if (kind === 'command' || kind === 'other') {
      for (const rule of DANGEROUS_COMMAND_RULES) {
        if (rule.pattern.test(text)) {
          return { blockedByHardGuard: true, reason: rule.reason }
        }
      }
    }
  }

  return { blockedByHardGuard: false }
}

/**
 * Validates whether a user/config whitelist rule pattern is forbidden by hard guard
 * or overly broad (e.g., wildcard, filesystem root, bare shell interpreter).
 */
export function isDangerousRulePattern(
  kind: ApprovalRuleKind,
  rawPattern: string
): { dangerous: boolean; reason?: string } {
  const normalized = normalizeRulePattern(kind, rawPattern)
  if (!normalized) {
    return { dangerous: true, reason: '规则匹配模式不能为空' }
  }
  if (normalized.includes('\0')) {
    return { dangerous: true, reason: '规则模式禁止包含空字节控制字符' }
  }

  const guard = isDangerousApproval(kind, normalized, null)
  if (guard.blockedByHardGuard) {
    return { dangerous: true, reason: guard.reason }
  }

  if (kind === 'file') {
    if (
      normalized === '/' ||
      normalized === '.' ||
      normalized === './' ||
      normalized === '*' ||
      normalized === '**' ||
      /^[a-zA-Z]:\/?$/.test(normalized)
    ) {
      return { dangerous: true, reason: '高危硬拦截：禁止将根目录或通配符加入文件白名单' }
    }
  } else {
    if (normalized === '*' || normalized === '**') {
      return { dangerous: true, reason: '高危硬拦截：禁止使用通配符作为命令白名单' }
    }
    if (SHELL_CHAIN_OR_REDIR_RE.test(normalized)) {
      return {
        dangerous: true,
        reason: '高危硬拦截：命令白名单模式禁止包含管道、重定向或命令串联符号'
      }
    }
    if (BARE_SHELL_INTERPRETERS.has(normalized.toLowerCase())) {
      return {
        dangerous: true,
        reason: `高危硬拦截：禁止将裸 Shell 解释器（${normalized}）加入白名单`
      }
    }
  }

  return { dangerous: false }
}

function matchSingleTarget(
  kind: ApprovalRuleKind,
  target: string,
  rule: ApprovalRule,
  projectRootPath?: string | null
): boolean {
  if (rule.kind !== kind) return false
  const normPattern = normalizeRulePattern(kind, rule.pattern, projectRootPath)
  if (!normPattern) return false
  if (isDangerousRulePattern(kind, normPattern).dangerous) return false

  if (kind === 'command') {
    const normTarget = normalizeCommandPattern(target)
    if (!normTarget) return false
    if (rule.matchType === 'exact') {
      return normTarget === normPattern
    }
    // Prefix rule must never allow chained/piped/redirected compound shell commands
    if (SHELL_CHAIN_OR_REDIR_RE.test(normTarget)) {
      return false
    }
    return normTarget === normPattern || normTarget.startsWith(`${normPattern} `)
  }

  // kind === 'file'
  const normTarget = normalizeFilePattern(target, projectRootPath)
  if (!normTarget) return false
  // If we know the project root, never auto-allow an absolute path that stayed outside the project
  if (projectRootPath && isAbsolutePathLike(normTarget) && !isAbsolutePathLike(normPattern)) {
    return false
  }
  const cmpTarget = normalizePathForCompare(normTarget)
  const cmpPattern = normalizePathForCompare(normPattern)
  if (rule.matchType === 'exact') {
    return cmpTarget === cmpPattern
  }
  return cmpTarget === cmpPattern || cmpTarget.startsWith(`${cmpPattern}/`)
}

/**
 * Evaluates an approval request against unbypassable hard guards, remote/forceApproval locks,
 * session-scoped rules (checked first), and project-scoped rules.
 */
export function evaluateApproval(
  input: ApprovalEvaluationInput,
  sessionRules: readonly ApprovalRule[],
  projectRules: readonly ApprovalRule[],
  opts: ApprovalEvaluationOptions = {}
): ApprovalEvaluationResult {
  const guard = isDangerousApproval(input.kind, input.summary, input.rawPayload, input.diffPreviews)
  if (guard.blockedByHardGuard) {
    return {
      autoAllow: false,
      blockedByHardGuard: true,
      reason: guard.reason
    }
  }

  if (isApprovalPayloadIncomplete(input.rawPayload)) {
    return {
      autoAllow: false,
      blockedByHardGuard: false,
      reason: '审批目标内容过长被截断或缺少完整目标路径/命令，禁止白名单自动放行'
    }
  }

  if (opts.isRemoteTriggered) {
    return {
      autoAllow: false,
      blockedByHardGuard: false,
      reason: '远端触发的任务强制走人工审批，禁止白名单自动放行'
    }
  }

  if (opts.forceApproval) {
    return {
      autoAllow: false,
      blockedByHardGuard: false,
      reason: '当前任务已启用强制人工审批，禁止白名单自动放行'
    }
  }

  if (input.kind !== 'command' && input.kind !== 'file') {
    return { autoAllow: false, blockedByHardGuard: false }
  }

  const targets = extractApprovalTargets(
    input.kind,
    input.summary,
    input.rawPayload,
    opts.projectRootPath,
    input.diffPreviews
  )
  if (targets.length === 0) {
    return { autoAllow: false, blockedByHardGuard: false }
  }

  const orderedRules: ApprovalRule[] = [...sessionRules, ...projectRules]
  if (orderedRules.length === 0) {
    return { autoAllow: false, blockedByHardGuard: false }
  }

  // Every extracted target must match a valid rule (prevents piggybacking an unauthorized file)
  let firstMatchedRule: ApprovalRule | undefined
  for (const target of targets) {
    const matched = orderedRules.find((rule) =>
      matchSingleTarget(input.kind as ApprovalRuleKind, target, rule, opts.projectRootPath)
    )
    if (!matched) {
      return { autoAllow: false, blockedByHardGuard: false }
    }
    if (!firstMatchedRule) {
      firstMatchedRule = matched
    }
  }

  return {
    autoAllow: true,
    blockedByHardGuard: false,
    matchedRule: firstMatchedRule
  }
}

/**
 * Derives a safe quick-whitelist rule draft for an approval request (used by UI quick buttons).
 * Returns null if blocked by hard guard, kind is 'other', target is outside project, or ambiguous.
 */
export function deriveQuickApprovalRuleDraft(
  kind: 'file' | 'command' | 'other',
  summary: string,
  rawPayload?: unknown,
  projectRootPath?: string | null
): QuickApprovalRuleDraft | null {
  if (kind !== 'file' && kind !== 'command') return null
  if (isApprovalPayloadIncomplete(rawPayload)) return null
  const guard = isDangerousApproval(kind, summary, rawPayload)
  if (guard.blockedByHardGuard) return null

  const targets = extractApprovalTargets(kind, summary, rawPayload, projectRootPath)
  if (targets.length !== 1) return null
  const target = targets[0]!

  if (kind === 'file') {
    if (projectRootPath && isAbsolutePathLike(target)) {
      // File sits outside the active project workspace; do not offer quick whitelist
      return null
    }
    const lastSlash = target.lastIndexOf('/')
    if (lastSlash > 0) {
      const dirPattern = target.slice(0, lastSlash)
      if (!isDangerousRulePattern('file', dirPattern).dangerous) {
        return {
          kind: 'file',
          pattern: dirPattern,
          matchType: 'prefix',
          label: `目录 ${dirPattern}/*`
        }
      }
    }
    if (!isDangerousRulePattern('file', target).dangerous) {
      return {
        kind: 'file',
        pattern: target,
        matchType: 'exact',
        label: `文件 ${target}`
      }
    }
    return null
  }

  // kind === 'command'
  if (isDangerousRulePattern('command', target).dangerous) return null
  return {
    kind: 'command',
    pattern: target,
    matchType: 'prefix',
    label: `命令 ${target}`
  }
}

/**
 * Sanitizes persisted project-level approval rules from settings.json,
 * dropping malformed entries, duplicates, and any dangerous patterns.
 */
export function sanitizeApprovalRulesByProject(
  raw: unknown
): Record<string, ApprovalRule[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {}
  }

  const result: Record<string, ApprovalRule[]> = {}
  for (const [rawProjectId, list] of Object.entries(raw as Record<string, unknown>)) {
    const projectId = rawProjectId.trim()
    if (!projectId || !Array.isArray(list)) continue

    const cleaned: ApprovalRule[] = []
    const dedup = new Set<string>()

    for (const item of list) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const rec = item as Partial<ApprovalRule>
      const kind: ApprovalRuleKind | null =
        rec.kind === 'command' || rec.kind === 'file' ? rec.kind : null
      const matchType: ApprovalRuleMatchType | null =
        rec.matchType === 'prefix' || rec.matchType === 'exact' ? rec.matchType : null
      if (!kind || !matchType || typeof rec.pattern !== 'string') continue

      const pattern = normalizeRulePattern(kind, rec.pattern)
      if (!pattern || isDangerousRulePattern(kind, pattern).dangerous) continue

      const dedupKey = `${kind}:${matchType}:${kind === 'file' ? normalizePathForCompare(pattern) : pattern}`
      if (dedup.has(dedupKey)) continue
      dedup.add(dedupKey)

      const id =
        typeof rec.id === 'string' && rec.id.trim().length > 0
          ? rec.id.trim()
          : `rule-${projectId}-${cleaned.length + 1}`
      const createdAt =
        typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt)
          ? rec.createdAt
          : Date.now()
      const label =
        typeof rec.label === 'string' && rec.label.trim().length > 0
          ? rec.label.trim().slice(0, 120)
          : undefined

      cleaned.push({
        id,
        scope: 'project',
        projectId,
        kind,
        pattern,
        matchType,
        createdAt,
        ...(label ? { label } : {})
      })
      if (cleaned.length >= 200) break
    }

    if (cleaned.length > 0) {
      result[projectId] = cleaned
    }
  }

  return result
}
