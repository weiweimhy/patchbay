import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Plugin } from 'vite'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { PRODUCTION_RENDERER_META_CSP } from './src/shared/rendererCsp'

export function resolveRendererManualChunk(id: string): string | undefined {
  const normalized = id.replace(/\\/g, '/')
  if (/\/node_modules\/(?:react|react-dom|scheduler|zustand)\//.test(normalized)) {
    return 'vendor-react'
  }
  if (
    /\/node_modules\/(?:@codemirror\/[^/]+|codemirror|@lezer\/[^/]+|crelt|style-mod|w3c-keyname)\//.test(
      normalized
    )
  ) {
    return 'vendor-codemirror'
  }
  if (/\/node_modules\/@xterm\/(?:xterm|addon-fit)\//.test(normalized)) {
    return 'vendor-xterm'
  }
  return undefined
}

export function resolveRendererChunkFileName(chunkInfo: {
  name: string
  facadeModuleId?: string | null
}): string {
  const facade = chunkInfo.facadeModuleId?.replace(/\\/g, '/') ?? ''
  if (
    chunkInfo.name === 'MobilePwaShell' ||
    /\/src\/renderer\/mobile\/MobilePwaShell\.tsx$/.test(facade)
  ) {
    return 'assets/mobile-shell-[hash].js'
  }
  return 'assets/[name]-[hash].js'
}

// Inject static CSP <meta> ONLY in production builds so packaged `file://`
// BrowserWindows enforce CSP directly without relying solely on HTTP headers.
export function productionRendererCspMeta(csp: string = PRODUCTION_RENDERER_META_CSP): Plugin {
  return {
    name: 'patchbay-production-csp-meta',
    apply: 'build',
    transformIndexHtml() {
      return [
        {
          tag: 'meta',
          attrs: {
            'http-equiv': 'Content-Security-Policy',
            content: csp
          },
          injectTo: 'head-prepend'
        }
      ]
    }
  }
}

// Renderer libraries are bundled from devDependencies; npm --omit=dev misses them.
function distributionNotices(): Plugin {
  return {
    name: 'patchbay-distribution-notices',
    apply: 'build',
    generateBundle(_, bundle) {
      const packages = new Set([
        'node_modules/better-sqlite3',
        'node_modules/ws',
        'node_modules/@lydell/node-pty',
        `node_modules/@lydell/node-pty-${process.platform}-${process.arch}`
      ])
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk') continue
        for (const id of Object.keys(chunk.modules)) {
          const root = id.replace(/^\0/, '').replaceAll('\\', '/')
            .match(/^(.+\/node_modules\/(?:@[^/]+\/)?[^/]+)/)?.[1]
          if (root) packages.add(root)
        }
      }
      const notices = [...packages].map(dir => {
        const { name, version } = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8'))
        const file = readdirSync(dir).find(f => /^licen[cs]e(\.(md|txt))?$/i.test(f))
        if (!file) throw new Error(`Missing license for ${name}@${version}`)
        return `${name}@${version}\n\n${readFileSync(resolve(dir, file), 'utf8').trim()}`
      })
      this.emitFile({ type: 'asset', fileName: 'THIRD-PARTY-NOTICES.txt',
        source: notices.sort().join('\n\n----------------------------------------\n\n') + '\n' })
    }
  }
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
        '@core': resolve('src/core')
      }
    },
    build: {
      minify: 'esbuild',
      rollupOptions: {
        external: ['better-sqlite3', '@lydell/node-pty', 'node:sqlite']
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      minify: 'esbuild'
    },
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    }
  },
  renderer: {
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
        '@renderer': resolve('src/renderer')
      }
    },
    plugins: [react(), productionRendererCspMeta(), distributionNotices()],
    build: {
      minify: 'esbuild',
      cssMinify: true,
      rollupOptions: {
        output: {
          manualChunks: resolveRendererManualChunk,
          chunkFileNames: resolveRendererChunkFileName
        }
      }
    }
  }
})
