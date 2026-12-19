import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // same route as production (deploy/nginx-binance-proxy.conf)
    proxy: {
      // server/narrator.mjs (claude -p on the host); same path as production
      '/api/narrate': { target: 'http://127.0.0.1:8791', changeOrigin: false },
      '/api/deribit': {
        target: 'https://www.deribit.com',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/deribit/, ''),
      },
      '/api/binance-spot': {
        target: 'https://api.binance.com',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/binance-spot/, ''),
      },
      '/api/binance': {
        target: 'https://fapi.binance.com',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/binance/, ''),
      },
    },
  },
})
