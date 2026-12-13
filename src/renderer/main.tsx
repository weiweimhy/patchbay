import React from 'react'
import ReactDOM from 'react-dom/client'
import './styles-base.css'
import { App } from './App'
import { installGlobalErrorGuards, RootErrorBoundary } from './components/RootErrorBoundary'
import { pushToast } from './stores/toastStore'
import { installMermaidDomRuntime } from './utils/mermaidRenderer'

installGlobalErrorGuards({
  onNotify: (summary, kind) => {
    pushToast({
      id: `global-runtime-${kind}`,
      tone: 'error',
      message: `运行时异常：${summary}`,
      durationMs: 5000
    })
  }
})

installMermaidDomRuntime()

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <RootErrorBoundary>
      <App />
    </RootErrorBoundary>
  </React.StrictMode>
)
