import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FolderOpen,
  ShieldCheck
} from 'lucide-react'
import { formatBytes } from '@shared/runtimeGuards'
import type { DiagnosticZipExportResult } from '@shared/types'
import { transport } from '../../transport/ElectronIpcTransport'

export interface DoctorDiagnosticZipControlsProps {
  isReadOnlyRemote: boolean
  disabledReason?: string | null
  initialResult?: DiagnosticZipExportResult | null
}

export const DoctorDiagnosticZipControls: React.FC<DoctorDiagnosticZipControlsProps> = ({
  isReadOnlyRemote,
  disabledReason,
  initialResult = null
}) => {
  const [includeMainLog, setIncludeMainLog] = useState(true)
  const [includeRemoteAudit, setIncludeRemoteAudit] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [result, setResult] = useState<DiagnosticZipExportResult | null>(initialResult)
  const [error, setError] = useState<string | null>(null)
  const [openingFolder, setOpeningFolder] = useState(false)

  const mountedRef = useRef(true)
  const inFlightRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const remoteReason = disabledReason ?? '远端只读模式不支持导出主机诊断包 (.zip)'

  const handleExportZip = useCallback(async () => {
    if (isReadOnlyRemote || exporting || inFlightRef.current) return
    inFlightRef.current = true
    setExporting(true)
    setError(null)
    try {
      const exported = await transport.exportDiagnosticsZip({
        includeMainLog,
        includeRemoteAudit
      })
      if (!mountedRef.current) return
      if (!exported.canceled) {
        setResult(exported)
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      inFlightRef.current = false
      if (mountedRef.current) {
        setExporting(false)
      }
    }
  }, [isReadOnlyRemote, exporting, includeMainLog, includeRemoteAudit])

  const handleRevealInFolder = useCallback(async () => {
    if (isReadOnlyRemote || !result?.savedPath || openingFolder) return
    if (typeof transport.openLocalPath !== 'function') return
    setOpeningFolder(true)
    try {
      await transport.openLocalPath(result.savedPath, {
        revealInFolder: true,
        literalPath: true
      })
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (mountedRef.current) {
        setOpeningFolder(false)
      }
    }
  }, [isReadOnlyRemote, result?.savedPath, openingFolder])

  return (
    <div className="doctor-zip-controls" data-testid="doctor-zip-controls">
      <div className="doctor-zip-head">
        <div className="doctor-zip-title-wrap">
          <ShieldCheck size={14} className="doctor-zip-shield" aria-hidden="true" />
          <strong>导出脱敏诊断包 (.zip)</strong>
        </div>
        <button
          type="button"
          className="primary"
          data-testid="doctor-export-zip-btn"
          disabled={isReadOnlyRemote || exporting}
          title={
            isReadOnlyRemote
              ? remoteReason
              : '经系统文件保存对话框导出严格脱敏、零凭据的诊断 ZIP 归档'
          }
          onClick={() => void handleExportZip()}
        >
          <Download size={13} />
          {exporting ? '正在打包导出…' : '一键导出诊断 ZIP'}
        </button>
      </div>

      <p className="doctor-zip-desc">
        严格白名单采集 <code>manifest.json</code>、Doctor 报告、运行态计数与脱敏设置摘要；
        <strong>绝不含对话正文、SQLite 主库、私钥、Token、Cookie 或环境变量</strong>，导出前自动执行二次脱敏与泄露自检。
      </p>

      <div className="doctor-zip-options">
        <label className="doctor-zip-check">
          <input
            type="checkbox"
            checked={includeMainLog}
            disabled={isReadOnlyRemote || exporting}
            onChange={(e) => setIncludeMainLog(e.target.checked)}
          />
          <span>附带脱敏主日志（<code>main.log</code> 最近 256 KB）</span>
        </label>
        <label className="doctor-zip-check">
          <input
            type="checkbox"
            checked={includeRemoteAudit}
            disabled={isReadOnlyRemote || exporting}
            onChange={(e) => setIncludeRemoteAudit(e.target.checked)}
          />
          <span>附带脱敏远端审计元数据（<code>remote-audit</code>，已剥离 IP 与设备敏感字段）</span>
        </label>
      </div>

      {isReadOnlyRemote && (
        <div className="doctor-zip-remote-note" data-testid="doctor-zip-remote-note">
          {remoteReason}
        </div>
      )}

      {error && (
        <div className="settings-inline-notice error" role="alert">
          <AlertTriangle size={13} />
          <span>导出诊断包失败：{error}</span>
        </div>
      )}

      {result && !result.canceled && result.savedPath && (
        <div className="doctor-zip-result" data-testid="doctor-zip-result">
          <div className="doctor-zip-result-main">
            <CheckCircle2 size={13} className="doctor-zip-result-icon" aria-hidden="true" />
            <span className="ellipsis" title={result.savedPath}>
              已导出 <code>{result.fileName ?? result.savedPath}</code>（
              {formatBytes(result.sizeBytes)} · {result.entryCount} 个文件 · 自动脱敏{' '}
              {result.redactionCount + result.postAuditRedactions} 处）
            </span>
          </div>
          <button
            type="button"
            className="ghost doctor-zip-open-btn"
            data-testid="doctor-zip-open-folder-btn"
            disabled={isReadOnlyRemote || openingFolder}
            onClick={() => void handleRevealInFolder()}
          >
            <FolderOpen size={12} />
            打开所在目录
          </button>
        </div>
      )}
    </div>
  )
}
