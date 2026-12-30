import { useEffect, useRef, useState, type ReactNode } from 'react';
import { getMark, getsStartedSince, remainingHold } from '../../shared/pendingGets';
import type { PanelTab } from '../../shared/types';

/** 旧页面淡出的时间，和 motion.css 里 .is-leave 的过渡一致。 */
const LEAVE_MS = 100;
/** 最多等这么久就把页面放出来，慢的部分在页面里自己显示加载状态。 */
const MAX_WAIT_MS = 700;

/** 骨架的样子：每行是 [高度, 列数]，照着各页第一屏的布局。 */
const SKELETON: Record<PanelTab, Array<[number, number]>> = {
  overview: [[310, 1], [74, 4], [216, 2]],
  nodes: [[50, 1], [103, 2], [40, 1], [108, 1], [164, 1]],
  security: [[36, 1], [136, 3], [32, 1], [123, 1], [180, 1]],
  remote: [[262, 1], [36, 1], [114, 2], [114, 2]],
  mesh: [[282, 1], [36, 1], [152, 2], [152, 2]],
  logs: [[36, 1], [36, 1], [56, 1], [56, 1], [56, 1], [56, 1], [56, 1]],
  settings: [[70, 1], [158, 4], [140, 1], [140, 1]],
};

const sleep = (ms: number) => new Promise<void>((r) => window.setTimeout(r, Math.max(0, ms)));

interface PageStageProps {
  tab: PanelTab;
  children: (tab: PanelTab) => ReactNode;
}

/**
 * 页面切换的统一过渡：旧页淡出 → 新页先藏着加载 → 数据到齐后整页一起出现。
 * 以前是各块内容谁先好谁先画，看起来又乱又跳。
 */
export function PageStage({ tab, children }: PageStageProps) {
  const [shown, setShown] = useState(tab);
  const [phase, setPhase] = useState<'idle' | 'leave' | 'load'>('idle');
  const markRef = useRef(0);
  const visited = useRef(new Set<PanelTab>([tab]));

  useEffect(() => {
    if (tab === shown) {
      // 旧页还没退完又点了回来，直接恢复
      setPhase((p) => (p === 'leave' ? 'idle' : p));
      return;
    }
    setPhase('leave');
    const timer = window.setTimeout(() => {
      markRef.current = getMark();
      setShown(tab);
      setPhase('load');
    }, LEAVE_MS);
    return () => window.clearTimeout(timer);
  }, [tab, shown]);

  // 子页面的副作用先执行，所以走到这里时，它挂载时发的请求都已经登记好了
  useEffect(() => {
    if (phase !== 'load') return;
    let live = true;
    const began = performance.now();
    // 来过的页面手里有上次的数据，不用再等
    const waits = visited.current.has(shown) ? [] : getsStartedSince(markRef.current);
    visited.current.add(shown);
    void (async () => {
      if (waits.length) {
        await Promise.race([Promise.allSettled(waits), sleep(MAX_WAIT_MS)]);
        await sleep(remainingHold(performance.now() - began));
      }
      // 留一小段时间让数据画完再显示。不用 requestAnimationFrame：窗口在后台时它不会执行
      await sleep(20);
      if (live) setPhase('idle');
    })();
    return () => {
      live = false;
    };
  }, [phase, shown]);

  return (
    <div className={`page-stage is-${phase}`} aria-busy={phase === 'load'}>
      {children(shown)}
      {phase === 'load' ? (
        <div className={`page-skel${shown === 'overview' ? ' no-head' : ''}`} aria-hidden="true">
          {SKELETON[shown].map(([height, cols], i) => (
            <div key={i} style={{ height }}>
              {Array.from({ length: cols }, (_, n) => <i key={n} />)}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
