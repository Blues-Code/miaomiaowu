import { cleanup, configure } from '@testing-library/react'
import { afterEach, vi } from 'vitest'

// 默认实现会等一个真实计时器,而页面测试用的是模拟时钟
configure({ asyncWrapper: (run) => run() })

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  localStorage.clear()
})

// jsdom 没有排版:补上组件库和虚拟列表要用的接口,元素一律当作 1000x800
class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return []
  }
}
vi.stubGlobal('ResizeObserver', NoopObserver)
vi.stubGlobal('IntersectionObserver', NoopObserver)
Object.assign(Element.prototype, {
  scrollIntoView() {},
  scrollTo() {},
  hasPointerCapture: () => false,
  setPointerCapture() {},
  releasePointerCapture() {},
})
Object.defineProperties(HTMLElement.prototype, {
  offsetWidth: { configurable: true, get: () => 1000 },
  offsetHeight: { configurable: true, get: () => 800 },
})
