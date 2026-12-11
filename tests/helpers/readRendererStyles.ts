import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_STYLES_ENTRY = path.resolve(__dirname, '../../src/renderer/styles.css')
const CSS_IMPORT_RE = /^\s*@import\s+(?:url\(\s*)?['"]([^'"]+)['"]\s*\)?\s*;\s*$/

export interface RendererStyleModule {
  file: string
  absPath: string
  content: string
}

function resolveStyleGraph(
  entryAbsPath: string,
  visited: Set<string>,
  modules: RendererStyleModule[]
): string {
  const normalized = path.resolve(entryAbsPath)
  if (visited.has(normalized)) return ''
  visited.add(normalized)

  const raw = fs.readFileSync(normalized, 'utf8')
  const dir = path.dirname(normalized)
  const outLines: string[] = []

  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(CSS_IMPORT_RE)
    if (match) {
      const targetRel = match[1]
      if (!/^(?:https?:|data:|\/\/)/i.test(targetRel)) {
        const targetAbs = path.resolve(dir, targetRel)
        const child = resolveStyleGraph(targetAbs, visited, modules)
        modules.push({
          file: path.basename(targetAbs),
          absPath: targetAbs,
          content: child
        })
        outLines.push(child)
        continue
      }
    }
    outLines.push(line)
  }

  return outLines.join('\n')
}

/**
 * Reads `src/renderer/styles.css` and recursively expands local `@import`
 * directives in exact cascade order so CSS invariant tests remain decoupled
 * from how renderer stylesheets are partitioned on disk.
 */
export function readRendererStyles(entryPath: string = DEFAULT_STYLES_ENTRY): string {
  return resolveStyleGraph(entryPath, new Set<string>(), [])
}

/**
 * Returns every leaf stylesheet module imported from `src/renderer/styles.css`
 * in exact cascade order.
 */
export function listRendererStyleModules(
  entryPath: string = DEFAULT_STYLES_ENTRY
): RendererStyleModule[] {
  const modules: RendererStyleModule[] = []
  resolveStyleGraph(entryPath, new Set<string>(), modules)
  return modules
}
