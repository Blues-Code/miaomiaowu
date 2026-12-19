import { useEffect, useState } from 'react'

/**
 * 返回"当前时间(Unix 秒)",并按固定间隔自动刷新。
 *
 * 为什么需要它:React 编译器的 purity 规则禁止在渲染期间直接调用 Date.now(),
 * 因为同一份 props 每次渲染得到不同结果,会破坏记忆化。把"现在"放进 state,
 * 由定时器驱动更新,渲染本身就变成纯函数了。
 *
 * 边界:
 * - 初始值用惰性初始化函数取一次,不会出现首帧为 0 的情况;
 * - 只用于"多久之前""最近 N 分钟"这类展示,精度等于刷新间隔,默认 15 秒;
 * - 组件卸载时清理定时器,不会泄漏。
 */
export function useNowSec(intervalMs = 15_000): number {
  const [now, setNow] = useState(() => Date.now() / 1000)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now() / 1000), intervalMs)
    return () => window.clearInterval(timer)
  }, [intervalMs])
  return now
}
