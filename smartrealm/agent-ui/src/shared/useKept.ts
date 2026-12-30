import { useEffect, useState } from 'react';

const kept = new Map<string, unknown>();

/**
 * 和 useState 一样用，但离开页面后保留最后一次的值，回来时直接用它画第一帧。
 * 否则每次切回来都先画空白占位、等接口返回再撑开，整页会跳一下。只存在内存里，重启客户端就清空。
 */
export function useKept<T>(key: string, initial: T) {
  const [value, setValue] = useState<T>(() => (kept.has(key) ? (kept.get(key) as T) : initial));
  useEffect(() => {
    kept.set(key, value);
  }, [key, value]);
  return [value, setValue] as const;
}
