import { useEffect, useState } from 'react';
import { authToken } from '../../shared/api';
import type { AgentState } from '../../shared/types';
import type { LaneSnapshot } from './lanes';

// 事件流只在有走线的窗口可见时打开；断线、切换订阅或恢复窗口后必须重新取两帧，不能复用旧速率。
export function useLaneTraffic(state: AgentState, visible: boolean) {
  const enabled = visible && !!state.online;
  const profile = state.profiles?.activeId || 'smartrealm';
  const builtin = !!(state.core?.coreRunning || state.core?.mode === 'builtin');
  const [sample, setSample] = useState<LaneSnapshot | null>(null);
  useEffect(() => {
    setSample(null);
    if (!enabled) return;
    const stream = new EventSource(`/api/lanes?t=${encodeURIComponent(authToken)}`);
    let expiry: number;
    stream.onmessage = (event) => {
      const next: LaneSnapshot | null = JSON.parse(event.data);
      setSample(next);
      window.clearTimeout(expiry);
      if (next) expiry = window.setTimeout(() => setSample(null), 2800);
    };
    stream.onerror = () => setSample(null);
    return () => {
      window.clearTimeout(expiry);
      stream.close();
    };
  }, [enabled, profile, builtin]);

  return enabled && sample?.profile === profile && sample.builtin === builtin ? sample : null;
}
