import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const backendTarget = env.API_PROXY_TARGET || 'http://localhost:3001'

  return {
    plugins: [react()],
    server: {
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
      proxy: {
        '/api': {
          target: backendTarget,
          changeOrigin: true,
        },
        '/socket.io': {
          target: backendTarget,
          changeOrigin: true,
          ws: true,
          configure: (proxy) => {
            const addLocalOrigin = (proxyRequest, request) => {
              if (request.headers.origin) return

              const host = request.headers.host
              if (host === 'localhost:5173' || host === '127.0.0.1:5173') {
                proxyRequest.setHeader('Origin', `http://${host}`)
              }
            }

            proxy.on('proxyReq', addLocalOrigin)
            proxy.on('proxyReqWs', addLocalOrigin)
          },
        },
      },
    },
  }
})
