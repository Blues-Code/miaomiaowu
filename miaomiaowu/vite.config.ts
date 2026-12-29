import crypto from 'crypto'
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

// 内容安全策略写进 index.html 而不是响应头:面板有 Go 内嵌和 Caddy 静态两种托管方式,
// 放在页面里两边自动一致,内联脚本的哈希也由构建时算出。登录令牌存在 JS 可读的 cookie 里,
// 一旦页面能执行注入的脚本就等于账号被盗,所以脚本只允许本站文件和 Turnstile。
function contentSecurityPolicy(): Plugin {
  return {
    name: 'mmw-content-security-policy',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
          ([, code]) =>
            `'sha256-${crypto.createHash('sha256').update(code).digest('base64')}'`
        )
        const turnstile = 'https://challenges.cloudflare.com'
        const policy = [
          "default-src 'self'",
          `script-src 'self' ${hashes.join(' ')} ${turnstile}`,
          "style-src 'self' 'unsafe-inline'",
          "font-src 'self' data:",
          // 壁纸、节点图标、站点图标可以是任意外部地址
          'img-src * data: blob:',
          "media-src 'self' blob:",
          // 连通性检测要访问任意站点;28931 是本机的桌面客户端
          "connect-src 'self' https: wss: http://127.0.0.1:28931",
          `frame-src ${turnstile}`,
          "worker-src 'self'",
          "object-src 'none'",
          "base-uri 'none'",
          "form-action 'self'",
        ].join('; ')
        return html.replace(
          '<head>',
          `<head>\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`
        )
      },
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  base: './',
  plugins: [
    keepDistPlaceholder(),
    contentSecurityPolicy(),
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
