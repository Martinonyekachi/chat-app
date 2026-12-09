import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const backendTarget = env.API_PROXY_TARGET || 'http://localhost:3001'

  const configureLocalProxy = (proxy) => {
    const setLocalOrigin = (proxyRequest) => {
      proxyRequest.setHeader('Origin', 'http://localhost:5173')
    }

    proxy.on('proxyReq', setLocalOrigin)
    proxy.on('proxyReqWs', setLocalOrigin)
  }

  return {
    plugins: [react()],
    server: {
      host: true,
      port: 5173,
      strictPort: true,
      proxy: {
        '/api': {
          target: backendTarget,
          changeOrigin: true,
          configure: configureLocalProxy,
        },
        '/socket.io': {
          target: backendTarget,
          changeOrigin: true,
          ws: true,
          configure: configureLocalProxy,
        },
      },
    },
  }
})
