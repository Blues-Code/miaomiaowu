import fs from 'fs'
import path from 'path'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react-swc'
import tailwindcss from '@tailwindcss/vite'
import { tanstackRouter } from '@tanstack/router-plugin/vite'

// 前端产物输出到 ../internal/web/dist,由 Go 侧 //go:embed dist/* 打进二进制。
// 仓库里只跟踪 dist/.gitkeep 占位,保证没构建前端时 go build/vet/test ./... 也能编译;
// 但 emptyOutDir 会在每次构建前清空目录把占位删掉,导致工作区出现"已删除"改动,
// 所以构建结束后再把它写回来。占位是空文件,不会出现在 SPA 路由里。
const outDir = path.resolve(__dirname, '../internal/web/dist')

function keepDistPlaceholder(): Plugin {
  return {
    name: 'mmw-keep-dist-placeholder',
    apply: 'build',
    closeBundle() {
      fs.mkdirSync(outDir, { recursive: true })
      fs.writeFileSync(path.join(outDir, '.gitkeep'), '')
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  base: './',
  plugins: [
    keepDistPlaceholder(),
    tanstackRouter({
      target: 'react',
      autoCodeSplitting: true,
    }),
    react(),
    tailwindcss(),
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  build: {
    outDir,
    emptyOutDir: true,
    sourcemap: true,
  },
  css: {
    devSourcemap: true,
  },
  server: {
    proxy: {
      // API 代理到后端（仅开发环境生效）
      '/api': {
        target: process.env.VITE_API_URL || 'http://localhost:8080',
        changeOrigin: true,
      },
      // 临时订阅路径代理到后端（仅开发环境生效）
      '/t/': {
        target: process.env.VITE_API_URL || 'http://localhost:8080',
        changeOrigin: true,
      },
    },
  },
})
