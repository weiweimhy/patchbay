import type { MouseEvent } from 'react'
import { transport } from '../transport/ElectronIpcTransport'

export async function handleMarkdownLink(event: MouseEvent, projectId: string | undefined,
  openFile: (rel: string, range: { startLine?: number; endLine?: number }) => void | Promise<void>) {
  const anchor = (event.target as Element).closest('a')
  const href = anchor?.getAttribute('href')
  if (!href) return
  event.preventDefault()
  if (/^https?:\/\//i.test(href)) {
    window.open(href, '_blank', 'noopener,noreferrer')
    return
  }
  if (!projectId) throw new Error('请先选择文件所属项目')
  const resolved = await transport.resolveWorkspaceLink(projectId, href)
  if (!resolved.isWorkspaceFile || !resolved.relPath) throw new Error('链接不是可打开的工作区文件')
  await openFile(resolved.relPath, { startLine: resolved.startLine, endLine: resolved.endLine })
}
