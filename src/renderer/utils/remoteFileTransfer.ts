import type { IPatchbayTransport } from '@shared/transport'

export function canUseRemoteFileTransfer(
  t: Pick<IPatchbayTransport, 'createFileTransferTicket' | 'resolveRemoteStreamUrl'>
): boolean {
  return (
    typeof t.createFileTransferTicket === 'function' &&
    typeof t.resolveRemoteStreamUrl === 'function'
  )
}

export async function requestRemoteFileUrl(
  t: Pick<IPatchbayTransport, 'createFileTransferTicket' | 'resolveRemoteStreamUrl'>,
  input: {
    projectId: string
    relPath: string
    worktreePath?: string | null
    purpose: 'download' | 'stream'
  }
): Promise<{ url: string; fileName: string; mimeType: string; size: number; expiresAt: number }> {
  if (!t.createFileTransferTicket || !t.resolveRemoteStreamUrl) {
    throw new Error('当前连接不支持远程文件流传输')
  }
  const res = await t.createFileTransferTicket({
    projectId: input.projectId,
    relPath: input.relPath,
    worktreePath: input.worktreePath ?? null,
    purpose: input.purpose
  })
  const url = t.resolveRemoteStreamUrl(res.streamPath)
  if (!url) {
    throw new Error('无法解析远程文件下载地址')
  }
  return {
    url,
    fileName: res.fileName,
    mimeType: res.mimeType,
    size: res.size,
    expiresAt: res.expiresAt
  }
}

export async function triggerRemoteFileDownload(
  t: Pick<IPatchbayTransport, 'createFileTransferTicket' | 'resolveRemoteStreamUrl'>,
  input: {
    projectId: string
    relPath: string
    worktreePath?: string | null
  }
): Promise<string> {
  const { url, fileName } = await requestRemoteFileUrl(t, {
    ...input,
    purpose: 'download'
  })
  if (typeof document !== 'undefined') {
    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    a.rel = 'noopener noreferrer'
    a.style.display = 'none'
    document.body.appendChild(a)
    a.click()
    window.setTimeout(() => {
      a.remove()
    }, 1000)
  }
  return fileName
}

export function dataUrlToBlobUrl(dataUrl: string): string | null {
  try {
    const commaIdx = dataUrl.indexOf(',')
    if (commaIdx < 0) return null
    const header = dataUrl.slice(0, commaIdx)
    const mimeMatch = /^data:([^;]+);base64$/i.exec(header)
    if (!mimeMatch) return null
    const mimeType = mimeMatch[1] || 'application/octet-stream'
    const base64 = dataUrl.slice(commaIdx + 1)
    const binary = atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i)
    }
    const blob = new Blob([bytes], { type: mimeType })
    return URL.createObjectURL(blob)
  } catch {
    return null
  }
}
