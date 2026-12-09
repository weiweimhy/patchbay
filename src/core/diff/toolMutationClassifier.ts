import path from 'node:path'
import type { ToolMutationScope } from '@shared/events'
import { resolveProjectFile } from '../files/FileTreeService'
import { PATCHBAY_HOST_MCP_ALL_TOOLS, PATCHBAY_HOST_MCP_SERVER_NAME } from '../mcp/PatchbayHostMcpServer'

export type { ToolMutationScope }

const READ_ONLY_AGY_KINDS = new Set(['read', 'search', 'think', 'fetch'])
const WRITE_AGY_KINDS = new Set(['edit', 'delete', 'move'])

const READ_ONLY_TOOL_NAMES = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'find_by_name',
  'grep_search',
  'list_dir',
  'search_web',
  'read_url_content',
  'ask_question',
  'update_steps',
  'update_focus',
  'manage_task',
  'schedule',
  'send_message',
  'manage_subagents',
  'define_subagent',
  'list_resources',
  'read_resource',
  'command_status',
  'read_terminal',
  'websearch'
])

const WRITE_TOOL_NAMES = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'delete_file',
  'move_file',
  'rename_file',
  'filechange'
])

const WRITE_INPUT_KEYS = [
  'Target',
  'Replacement',
  'Edits',
  'Content',
  'CodeContent',
  'ReplacementContent',
  'ReplacementChunks',
  'Overwrite',
  'Append'
]

const PATH_INPUT_KEYS = [
  'Path',
  'path',
  'filePath',
  'file_path',
  'TargetFile',
  'target_file',
  'AbsolutePath',
  'source',
  'destination',
  'from',
  'to',
  'oldPath',
  'newPath',
  'src',
  'dest'
]

const READ_ONLY_SHELL_COMMANDS = new Set([
  'rg',
  'ripgrep',
  'grep',
  'egrep',
  'fgrep',
  'findstr',
  'ag',
  'fd',
  'select-string',
  'sls',
  'cat',
  'type',
  'head',
  'tail',
  'wc',
  'ls',
  'dir',
  'tree',
  'pwd',
  'stat',
  'file',
  'diff',
  'fc',
  'get-location',
  'gl',
  'get-childitem',
  'gci',
  'get-item',
  'gi',
  'get-content',
  'gc',
  'test-path',
  'resolve-path',
  'split-path',
  'join-path',
  'get-process',
  'gps',
  'which',
  'where',
  'whoami',
  'hostname',
  'uname',
  'ver',
  'select-object',
  'select',
  'where-object',
  'sort-object',
  'sort',
  'format-table',
  'ft',
  'format-list',
  'fl',
  'measure-object',
  'measure',
  'out-string',
  'write-output',
  'write-host',
  'echo',
  'printf',
  'uniq',
  'cut',
  'tr',
  'jq',
  'more',
  'less'
])

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'rev-parse',
  'rev-list',
  'ls-files',
  'ls-tree',
  'cat-file',
  'blame',
  'shortlog',
  'describe',
  'merge-base',
  'grep',
  'check-ignore',
  'count-objects',
  'name-rev',
  'for-each-ref',
  'symbolic-ref'
])

const GIT_GLOBAL_FLAGS_WITH_VALUE = new Set([
  '-c',
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--config-env'
])

const GIT_GLOBAL_FLAGS_NO_VALUE = new Set([
  '--no-pager',
  '--paginate',
  '-p',
  '-P',
  '--bare',
  '--no-replace-objects',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs'
])

const READ_ONLY_SVN_SUBCOMMANDS = new Set([
  'status',
  'st',
  'diff',
  'di',
  'log',
  'info',
  'cat',
  'blame',
  'praise',
  'annotate',
  'list',
  'ls',
  'propget',
  'pg',
  'proplist',
  'pl'
])

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function parseMaybeJsonRecord(value: unknown): Record<string, unknown> | null {
  const direct = asRecord(value)
  if (direct) return direct
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    return asRecord(JSON.parse(trimmed))
  } catch {
    return null
  }
}

export function cleanToolFilePath(raw: string): string {
  const trimmed = raw.trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/')
  if (/^\/[A-Za-z]:\//.test(trimmed)) {
    return trimmed.slice(1)
  }
  return trimmed
}

export function normalizeToolPathForProject(projectRoot: string, rawPath: string): string | null {
  const cleaned = cleanToolFilePath(rawPath)
  if (!cleaned) return null
  try {
    const resolved = resolveProjectFile(projectRoot, cleaned)
    return resolved.relPath
  } catch {
    return null
  }
}

export function mergeToolMutationScopes(
  prev: ToolMutationScope | undefined,
  next: ToolMutationScope | null
): ToolMutationScope {
  if (!next) return prev ?? { kind: 'broad' }
  if (!prev) return next
  if (prev.kind === 'broad' || next.kind === 'broad') return { kind: 'broad' }
  if (prev.kind === 'none') return next
  if (next.kind === 'none') return prev
  const merged = new Set([...prev.paths, ...next.paths])
  return { kind: 'paths', paths: [...merged] }
}

/**
 * Splits a shell command into top-level pipeline/compound segments while rejecting
 * redirections, command substitutions, process substitutions, and PowerShell scriptblocks.
 * Returns null if the command contains any potentially unsafe construct.
 */
function splitSafeCommandSegments(command: string): string[] | null {
  const segments: string[] = []
  let current = ''
  let inSingle = false
  let inDouble = false

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    const next = command[i + 1] ?? ''

    if (inSingle) {
      if (ch === "'") inSingle = false
      current += ch
      continue
    }

    if (inDouble) {
      if (ch === '\\' && next) {
        current += ch + next
        i++
        continue
      }
      if (ch === '`' || (ch === '$' && next === '(')) {
        return null
      }
      if (ch === '"') inDouble = false
      current += ch
      continue
    }

    if (ch === "'") {
      inSingle = true
      current += ch
      continue
    }
    if (ch === '"') {
      inDouble = true
      current += ch
      continue
    }

    // Command/process substitution or PowerShell scriptblocks may run arbitrary side effects
    if (ch === '`' || ch === '{' || ch === '}') {
      return null
    }
    if ((ch === '$' || ch === '<' || ch === '>') && next === '(') {
      return null
    }

    // Allow harmless stderr-to-stdout merge `2>&1` (and `1>&2`) without treating as file redirection
    if ((ch === '2' || ch === '1') && next === '>' && command.slice(i, i + 4).match(/^[12]>&[12]$/)) {
      // Only when preceded by whitespace or start
      const prev = i > 0 ? command[i - 1] : ' '
      if (/\s/.test(prev)) {
        i += 3
        continue
      }
    }

    // Any output redirection writes to a file
    if (ch === '>') {
      return null
    }

    // Compound separators: `;`, `\n`, `\r`, `&&`, `||`, `|`
    if (ch === ';' || ch === '\n' || ch === '\r') {
      segments.push(current)
      current = ''
      continue
    }
    if (ch === '&' && next === '&') {
      segments.push(current)
      current = ''
      i++
      continue
    }
    if (ch === '&') {
      // Background operator or PowerShell call operator `&`
      return null
    }
    if (ch === '|') {
      segments.push(current)
      current = ''
      if (next === '|') i++
      continue
    }

    current += ch
  }

  if (inSingle || inDouble) return null
  segments.push(current)
  return segments
}

function tokenizeSegment(segment: string): string[] {
  const tokens: string[] = []
  let cur = ''
  let inSingle = false
  let inDouble = false

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]
    const next = segment[i + 1] ?? ''
    if (inSingle) {
      if (ch === "'") inSingle = false
      else cur += ch
      continue
    }
    if (inDouble) {
      if (ch === '\\' && next) {
        cur += next
        i++
      } else if (ch === '"') {
        inDouble = false
      } else {
        cur += ch
      }
      continue
    }
    if (ch === "'") {
      inSingle = true
      continue
    }
    if (ch === '"') {
      inDouble = true
      continue
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur)
        cur = ''
      }
      continue
    }
    cur += ch
  }
  if (cur.length > 0) tokens.push(cur)
  return tokens
}

function normalizeExecutableName(rawToken: string): string {
  const base = path.win32.basename(rawToken.replace(/\//g, '\\')).toLowerCase()
  return base.endsWith('.exe') ? base.slice(0, -4) : base
}

function isReadOnlyGitInvocation(tokens: string[]): boolean {
  let idx = 1
  while (idx < tokens.length) {
    const tok = tokens[idx]
    if (GIT_GLOBAL_FLAGS_NO_VALUE.has(tok)) {
      idx++
      continue
    }
    if (GIT_GLOBAL_FLAGS_WITH_VALUE.has(tok)) {
      idx += 2
      continue
    }
    if (
      tok.startsWith('--git-dir=') ||
      tok.startsWith('--work-tree=') ||
      tok.startsWith('--namespace=') ||
      tok.startsWith('--config-env=')
    ) {
      idx++
      continue
    }
    break
  }

  const sub = tokens[idx]?.toLowerCase()
  if (!sub) return false
  const rest = tokens.slice(idx + 1)

  // Guard against file-output flags such as `git diff --output=patch.diff`
  if (rest.some((t) => t === '-o' || t === '--output' || t.startsWith('--output='))) {
    return false
  }

  if (READ_ONLY_GIT_SUBCOMMANDS.has(sub)) {
    return true
  }

  if (sub === 'branch') {
    const allowedFlags = new Set([
      '--show-current',
      '-a',
      '--all',
      '-r',
      '--remotes',
      '-v',
      '-vv',
      '--verbose',
      '-l',
      '--list',
      '--merged',
      '--no-merged',
      '--contains',
      '--no-contains'
    ])
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]
      if (arg.startsWith('--format=') || arg.startsWith('--sort=')) continue
      if (allowedFlags.has(arg)) {
        if (arg === '--contains' || arg === '--no-contains' || arg === '--merged' || arg === '--no-merged') {
          i++
        }
        continue
      }
      return false
    }
    return true
  }

  if (sub === 'remote') {
    if (rest.length === 0) return true
    if (rest.length === 1 && (rest[0] === '-v' || rest[0] === '--verbose')) return true
    if (rest[0] === 'show' || rest[0] === 'get-url') return true
    return false
  }

  if (sub === 'stash') {
    return rest[0] === 'list' || rest[0] === 'show'
  }

  if (sub === 'config') {
    return (
      rest.length > 0 &&
      rest.some((t) =>
        t === '--list' ||
        t === '-l' ||
        t === '--get' ||
        t === '--get-all' ||
        t === '--get-regexp' ||
        t === '--show-origin'
      ) &&
      !rest.some((t) =>
        t === '--unset' ||
        t === '--unset-all' ||
        t === '--add' ||
        t === '--replace-all' ||
        t === '--remove-section' ||
        t === '--rename-section' ||
        t === '-e' ||
        t === '--edit'
      )
    )
  }

  return false
}

function isReadOnlySvnInvocation(tokens: string[]): boolean {
  const sub = tokens[1]?.toLowerCase()
  return Boolean(sub && READ_ONLY_SVN_SUBCOMMANDS.has(sub))
}

function isReadOnlySegment(segment: string): boolean {
  const tokens = tokenizeSegment(segment)
  if (tokens.length === 0) return true

  const exe = normalizeExecutableName(tokens[0])
  if (exe === 'git') return isReadOnlyGitInvocation(tokens)
  if (exe === 'svn') return isReadOnlySvnInvocation(tokens)
  if (!READ_ONLY_SHELL_COMMANDS.has(exe)) return false

  // `sort -o file` writes to disk; reject output flags on `sort`
  if (exe === 'sort' && tokens.slice(1).some((t) => t === '-o' || t === '--output' || t.startsWith('--output='))) {
    return false
  }
  return true
}

export function isProvablyReadOnlyCommand(command: string): boolean {
  const trimmed = command.trim()
  if (!trimmed) return true
  const segments = splitSafeCommandSegments(trimmed)
  if (!segments) return false
  return segments.every((seg) => isReadOnlySegment(seg))
}

function extractAgyPaths(update: Record<string, unknown>, input: Record<string, unknown> | null): string[] {
  const found = new Set<string>()
  const add = (val: unknown) => {
    if (typeof val !== 'string') return
    const cleaned = cleanToolFilePath(val)
    if (cleaned) found.add(cleaned)
  }

  if (input) {
    for (const key of PATH_INPUT_KEYS) {
      add(input[key])
    }
  }

  if (Array.isArray(update.locations)) {
    for (const loc of update.locations) {
      const rec = asRecord(loc)
      if (rec) add(rec.path)
    }
  }

  if (Array.isArray(update.content)) {
    for (const item of update.content) {
      const rec = asRecord(item)
      if (rec && rec.type === 'diff') add(rec.path)
    }
  }

  const title = typeof update.title === 'string' ? update.title.trim() : ''
  if (title.startsWith('File ')) {
    add(title.slice(5))
  }

  return [...found]
}

export function classifyAgyToolCall(
  update: Record<string, unknown>,
  opts?: { hasExisting?: boolean }
): ToolMutationScope | null {
  const acpKind = typeof update.kind === 'string' ? update.kind.trim().toLowerCase() : ''
  const rawName = typeof update.name === 'string' ? update.name.trim().toLowerCase() : ''
  const title = typeof update.title === 'string' ? update.title.trim() : ''
  const input = parseMaybeJsonRecord(update.rawInput ?? update.args)
  const hasStructuredSignal =
    Boolean(acpKind) ||
    Boolean(rawName) ||
    input !== null ||
    (Array.isArray(update.locations) && update.locations.length > 0) ||
    (Array.isArray(update.content) && update.content.length > 0)

  if (!hasStructuredSignal) {
    if (opts?.hasExisting || !title) return null
    if (title.startsWith('File ')) {
      const paths = extractAgyPaths(update, null)
      return paths.length > 0 ? { kind: 'paths', paths } : { kind: 'broad' }
    }
    return isProvablyReadOnlyCommand(title) ? { kind: 'none' } : { kind: 'broad' }
  }

  if (READ_ONLY_AGY_KINDS.has(acpKind)) {
    return { kind: 'none' }
  }

  if (rawName && READ_ONLY_TOOL_NAMES.has(rawName)) {
    return { kind: 'none' }
  }

  if (rawName === 'invoke_subagent') {
    const typeName = typeof input?.TypeName === 'string' ? input.TypeName.trim().toLowerCase() : ''
    return typeName === 'research' ? { kind: 'none' } : { kind: 'broad' }
  }

  if (rawName === 'call_mcp_tool' && input) {
    const serverName =
      typeof input.ServerName === 'string'
        ? input.ServerName.trim()
        : typeof input.serverName === 'string'
          ? input.serverName.trim()
          : ''
    const toolName =
      typeof input.ToolName === 'string'
        ? input.ToolName.trim()
        : typeof input.toolName === 'string'
          ? input.toolName.trim()
          : ''
    if (serverName === PATCHBAY_HOST_MCP_SERVER_NAME && PATCHBAY_HOST_MCP_ALL_TOOLS.has(toolName)) {
      return { kind: 'none' }
    }
  }

  const hasWriteInputKeys = Boolean(input && WRITE_INPUT_KEYS.some((k) => input[k] !== undefined))

  if (WRITE_AGY_KINDS.has(acpKind) || (rawName && WRITE_TOOL_NAMES.has(rawName)) || hasWriteInputKeys) {
    const paths = extractAgyPaths(update, input)
    return paths.length > 0 ? { kind: 'paths', paths } : { kind: 'broad' }
  }

  // Real agy acp read_file often reports title="File /E:/..." + rawInput={Path, StartLine, EndLine}
  if (
    title.startsWith('File ') &&
    input &&
    (typeof input.Path === 'string' || typeof input.path === 'string') &&
    !hasWriteInputKeys &&
    (!acpKind || acpKind === 'read')
  ) {
    return { kind: 'none' }
  }

  const cmd =
    typeof input?.CommandLine === 'string'
      ? input.CommandLine
      : typeof input?.command === 'string'
        ? input.command
        : acpKind === 'execute' && title
          ? title
          : null

  if (cmd !== null || acpKind === 'execute' || rawName === 'run_command') {
    return cmd !== null && isProvablyReadOnlyCommand(cmd) ? { kind: 'none' } : { kind: 'broad' }
  }

  return { kind: 'broad' }
}

export function classifyCodexItem(item: Record<string, unknown>): ToolMutationScope {
  const itemType = String(item.type ?? '')

  if (itemType === 'webSearch') {
    return { kind: 'none' }
  }

  if (itemType === 'fileChange') {
    const paths = new Set<string>()
    if (Array.isArray(item.changes)) {
      for (const entry of item.changes) {
        const rec = asRecord(entry)
        if (!rec) continue
        if (typeof rec.path === 'string' && rec.path.trim()) {
          paths.add(cleanToolFilePath(rec.path))
        }
        const kindRec = asRecord(rec.kind)
        if (kindRec && typeof kindRec.move_path === 'string' && kindRec.move_path.trim()) {
          paths.add(cleanToolFilePath(kindRec.move_path))
        }
      }
    }
    return paths.size > 0 ? { kind: 'paths', paths: [...paths] } : { kind: 'broad' }
  }

  if (itemType === 'commandExecution') {
    const cmd = typeof item.command === 'string' ? item.command : ''
    if (cmd && isProvablyReadOnlyCommand(cmd)) {
      return { kind: 'none' }
    }
    if (Array.isArray(item.commandActions) && item.commandActions.length > 0) {
      const allReadOnlyActions = item.commandActions.every((action) => {
        const rec = asRecord(action)
        const actionType = typeof rec?.type === 'string' ? rec.type : ''
        return actionType === 'read' || actionType === 'listFiles' || actionType === 'search'
      })
      if (allReadOnlyActions && (!cmd || splitSafeCommandSegments(cmd) !== null)) {
        return { kind: 'none' }
      }
    }
    return { kind: 'broad' }
  }

  if (itemType === 'mcpToolCall') {
    const serverName = typeof item.server === 'string' ? item.server.trim() : ''
    const toolName = typeof item.tool === 'string' ? item.tool.trim() : ''
    if (serverName === PATCHBAY_HOST_MCP_SERVER_NAME && PATCHBAY_HOST_MCP_ALL_TOOLS.has(toolName)) {
      return { kind: 'none' }
    }
    return item.readOnlyHint === true ? { kind: 'none' } : { kind: 'broad' }
  }

  return { kind: 'broad' }
}

export function classifyFallbackToolCallEvent(event: {
  name: string
  argsPreview: string
}): ToolMutationScope {
  const lowerName = event.name.trim().toLowerCase()
  if (READ_ONLY_TOOL_NAMES.has(lowerName)) return { kind: 'none' }

  const parsedArgs = parseMaybeJsonRecord(event.argsPreview)
  if (parsedArgs) {
    const classified = classifyAgyToolCall({
      name: event.name,
      title: event.name,
      rawInput: parsedArgs
    })
    if (classified) return classified
  }

  if (lowerName === 'commandexecution' && event.argsPreview) {
    return isProvablyReadOnlyCommand(event.argsPreview) ? { kind: 'none' } : { kind: 'broad' }
  }

  if (event.name.trim() && isProvablyReadOnlyCommand(event.name)) {
    return { kind: 'none' }
  }

  return { kind: 'broad' }
}
