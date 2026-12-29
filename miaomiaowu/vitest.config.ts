import path from 'path'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react-swc'

process.env.TZ = 'Asia/Shanghai' // 按天显示的日期不随运行环境变化

// 不用 vite.config.ts:它会重新生成路由表并按构建规则拆分页面,测试都不需要
export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@': path.resolve(__dirname, './src') } },
  test: {
    environment: 'jsdom',
    environmentOptions: { jsdom: { url: 'https://panel.example' } },
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    testTimeout: 15_000,
  },
})
