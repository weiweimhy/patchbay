import fs from 'node:fs'
import path from 'node:path'

const REPO_ROOT = path.resolve(__dirname, '../..')

/**
 * Reads a component entry file together with all `.ts`/`.tsx` modules inside
 * its companion subdirectory (in deterministic sorted order) so architectural
 * wiring tests remain decoupled from how a split component is partitioned.
 */
export function readComponentBundle(entryRelPath: string, subDirRelPath: string): string {
  const entryAbs = path.join(REPO_ROOT, entryRelPath)
  const subDirAbs = path.join(REPO_ROOT, subDirRelPath)
  const files = [entryAbs]
  if (fs.existsSync(subDirAbs)) {
    const children = fs
      .readdirSync(subDirAbs)
      .filter((name) => name.endsWith('.ts') || name.endsWith('.tsx'))
      .sort()
      .map((name) => path.join(subDirAbs, name))
    files.push(...children)
  }
  return files.map((file) => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')).join('\n')
}

export function readPromptComposerSource(): string {
  return readComponentBundle(
    'src/renderer/components/PromptComposer.tsx',
    'src/renderer/components/composer'
  )
}

export function readChatPaneSource(): string {
  return readComponentBundle(
    'src/renderer/components/ChatPane.tsx',
    'src/renderer/components/chat'
  )
}
