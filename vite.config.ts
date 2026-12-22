import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const HELPER_STATUS_FILE = path.join(__dirname, 'search-helper', 'logs', 'helper-status.json')

const VALID_STATES = new Set(['starting', 'installing', 'warming_up', 'ready', 'failed'])

function helperStatusPlugin(): Plugin {
  return {
    name: 'mosaic-helper-status',
    configureServer(server) {
      server.middlewares.use('/__helper-status', (_req, res) => {
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Cache-Control', 'no-store')
        try {
          if (fs.existsSync(HELPER_STATUS_FILE)) {
            const raw = JSON.parse(fs.readFileSync(HELPER_STATUS_FILE, 'utf-8')) as {
              state?: string
              message?: string
            }
            const state = raw.state && VALID_STATES.has(raw.state) ? raw.state : 'starting'
            const message = typeof raw.message === 'string' ? raw.message : ''
            res.end(JSON.stringify({ state, message }))
            return
          }
        } catch {
          // Fall through to default response
        }
        res.end(
          JSON.stringify({
            state: 'failed',
            message: 'Helper is not running (start with npm run dev).',
          }),
        )
      })
    },
  }
}

export default defineConfig({
  plugins: [react(), helperStatusPlugin()],
  optimizeDeps: {
    entries: ['index.html'],
  },
  server: {
    host: true,
    watch: {
      ignored: [
        '**/search-helper/**',
        '**/.venv/**',
        '**/models/**',
        '**/*.db*',
        '**/logs/**',
        '**/backup/**',
      ],
    },
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4545',
        changeOrigin: true,
      },
    },
  },
  preview: {
    host: true,
    port: 4173,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4545',
        changeOrigin: true,
      },
    },
  },
})
