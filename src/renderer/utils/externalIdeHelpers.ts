import type { ExternalIdePresetId } from '@shared/types'

export const PRESET_DEFAULT_ARGS: Record<ExternalIdePresetId, readonly string[]> = {
  vscode: ['--goto', '{file}:{line}:{col}'],
  cursor: ['--goto', '{file}:{line}:{col}'],
  antigravity: ['--goto', '{file}:{line}:{col}'],
  rider: ['--line', '{line}', '--column', '{col}', '{file}'],
  custom: ['--goto', '{file}:{line}:{col}']
}

export function formatArgsTemplateLines(argsTemplate: ReadonlyArray<string>): string {
  return argsTemplate.join('\n')
}

export function parseArgsTemplateLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

export function clampContextMenuPosition(
  x: number,
  y: number,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  padding = 8
): { left: number; top: number } {
  const maxLeft = Math.max(padding, viewportWidth - menuWidth - padding)
  const maxTop = Math.max(padding, viewportHeight - menuHeight - padding)
  return {
    left: Math.min(Math.max(padding, Math.round(x)), Math.round(maxLeft)),
    top: Math.min(Math.max(padding, Math.round(y)), Math.round(maxTop))
  }
}

export function formatExternalIdeMenuLabel(
  relPath?: string | null,
  line?: number | null,
  isDirectory = false
): string {
  if (!relPath) {
    return '在外部 IDE 打开项目根目录'
  }
  if (isDirectory) {
    return '在外部 IDE 打开此目录'
  }
  const safeLine = typeof line === 'number' && Number.isFinite(line) && line >= 1 ? Math.floor(line) : null
  if (safeLine !== null) {
    return `在外部 IDE 打开（定位 :${safeLine}）`
  }
  return '在外部 IDE 打开'
}

export function externalIdePresetDisplayName(preset: ExternalIdePresetId): string {
  switch (preset) {
    case 'vscode':
      return 'VS Code'
    case 'cursor':
      return 'Cursor'
    case 'antigravity':
      return 'Antigravity IDE'
    case 'rider':
      return 'JetBrains Rider'
    case 'custom':
      return '自定义外部 IDE'
  }
}
