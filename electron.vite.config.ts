import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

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
    plugins: [react()],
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
