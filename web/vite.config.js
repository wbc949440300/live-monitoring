import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

// 开发时 /api 代理到本地桥接服务（server-node 或 server/main.py，默认 8765）
// 桥接服务没启动也没关系：前端会自动回退到内置演示数据
export default defineConfig({
  plugins: [vue()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8765',
        // 必须保留浏览器原始 Host：后端写操作会校验 Origin 与 Host 是否同源
        changeOrigin: false,
        timeout: 3000
      }
    }
  }
})
