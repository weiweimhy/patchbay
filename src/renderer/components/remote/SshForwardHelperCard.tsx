import React, { useMemo, useState } from 'react'
import { AlertTriangle, Check, ChevronDown, ChevronUp, Copy, Terminal } from 'lucide-react'
import { copyToClipboard } from '../../utils/clipboard'
import { buildSshForwardTemplate } from '../../utils/remoteAccessTemplates'

export interface SshForwardHelperCardProps {
  busy?: boolean
  runningDiag?: boolean
  onApplyUrl: (url: string) => void
  onTestUrl: (url: string) => void
}

export const SshForwardHelperCard: React.FC<SshForwardHelperCardProps> = ({
  busy = false,
  runningDiag = false,
  onApplyUrl,
  onTestUrl
}) => {
  const [expanded, setExpanded] = useState(false)
  const [hostAlias, setHostAlias] = useState('my-home-pc')
  const [localPortInput, setLocalPortInput] = useState('39281')
  const [remotePortInput, setRemotePortInput] = useState('39281')
  const [remoteBindHost, setRemoteBindHost] = useState('127.0.0.1')
  const [copiedKey, setCopiedKey] = useState<'cmd' | 'cfg' | null>(null)

  const tpl = useMemo(
    () =>
      buildSshForwardTemplate({
        sshHostAlias: hostAlias,
        localPort: Number.parseInt(localPortInput, 10),
        remoteGatewayPort: Number.parseInt(remotePortInput, 10),
        remoteBindHost
      }),
    [hostAlias, localPortInput, remotePortInput, remoteBindHost]
  )

  const handleCopy = async (text: string, key: 'cmd' | 'cfg') => {
    const ok = await copyToClipboard(text)
    if (ok) {
      setCopiedKey(key)
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800)
    }
  }

  return (
    <div className="remote-template-box" role="region" aria-label="SSH 本地转发接入辅助">
      <div className="gateway-diag-header">
        <div className="gateway-diag-title">
          <Terminal size={13} />
          <strong>经 SSH 本地转发接入（免装第三方穿透，复用系统 ssh.exe）</strong>
        </div>
        <button
          type="button"
          className="ghost"
          style={{ fontSize: 11.5 }}
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
          {expanded ? '收起向导' : '展开 SSH 模板'}
        </button>
      </div>

      {expanded && (
        <>
          <div style={{ fontSize: 11.5, color: 'var(--text-2)', lineHeight: 1.5 }}>
            在终端使用系统自带 OpenSSH 建立 <code>LocalForward</code> 后，Patchbay 直接连接本机回环端点；密钥与主机指纹校验完全由你的系统 SSH 配置接管。
          </div>

          <div className="remote-template-grid">
            <label className="gateway-field">
              <span>SSH Host 别名（~/.ssh/config）</span>
              <input
                type="text"
                value={hostAlias}
                onChange={(e) => setHostAlias(e.target.value)}
                placeholder="my-home-pc"
              />
            </label>
            <label className="gateway-field">
              <span>本机回环端口</span>
              <input
                type="number"
                min={1024}
                max={65535}
                value={localPortInput}
                onChange={(e) => setLocalPortInput(e.target.value)}
              />
            </label>
            <label className="gateway-field">
              <span>远端目标地址</span>
              <input
                type="text"
                value={remoteBindHost}
                onChange={(e) => setRemoteBindHost(e.target.value)}
                placeholder="127.0.0.1"
              />
            </label>
            <label className="gateway-field">
              <span>远端网关/桥接端口</span>
              <input
                type="number"
                min={1024}
                max={65535}
                value={remotePortInput}
                onChange={(e) => setRemotePortInput(e.target.value)}
              />
            </label>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div className="gateway-diag-header">
              <span style={{ fontSize: 11.5, color: 'var(--text-2)' }}>1. 终端快速启动命令</span>
              <button
                type="button"
                className="ghost"
                style={{ fontSize: 11 }}
                onClick={() => void handleCopy(tpl.cliCommand, 'cmd')}
              >
                {copiedKey === 'cmd' ? <Check size={11} /> : <Copy size={11} />}
                {copiedKey === 'cmd' ? '已复制命令' : '复制命令'}
              </button>
            </div>
            <pre className="remote-template-code">{tpl.cliCommand}</pre>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div className="gateway-diag-header">
              <span style={{ fontSize: 11.5, color: 'var(--text-2)' }}>
                2. 或写入 <code>~/.ssh/config</code>（兼容 ProxyJump）
              </span>
              <button
                type="button"
                className="ghost"
                style={{ fontSize: 11 }}
                onClick={() => void handleCopy(tpl.sshConfigSnippet, 'cfg')}
              >
                {copiedKey === 'cfg' ? <Check size={11} /> : <Copy size={11} />}
                {copiedKey === 'cfg' ? '已复制片段' : '复制 Config'}
              </button>
            </div>
            <pre className="remote-template-code">{tpl.sshConfigSnippet}</pre>
          </div>

          {tpl.browserOriginHint && (
            <div style={{ fontSize: 11.5, color: 'var(--text-2)' }}>{tpl.browserOriginHint}</div>
          )}

          <div className="gateway-loopback-warn" role="status">
            <AlertTriangle size={13} style={{ flexShrink: 0 }} />
            <span>{tpl.portReuseWarning}</span>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            <button
              type="button"
              disabled={busy || runningDiag}
              onClick={() => onTestUrl(tpl.connectUrl)}
            >
              {runningDiag ? '检测中…' : `检测 ${tpl.connectUrl} 通道`}
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => onApplyUrl(tpl.connectUrl)}
            >
              填入地址 {tpl.connectUrl}
            </button>
          </div>
        </>
      )}
    </div>
  )
}
