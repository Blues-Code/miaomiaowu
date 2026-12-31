import { useLayoutEffect, useRef, type ButtonHTMLAttributes } from 'react';
import { reduced, springFrames, SWITCH_MS } from '../../shared/motion';

type Props = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'onChange' | 'role' | 'aria-checked'> & {
  checked: boolean;
  compact?: boolean;
  busy?: boolean;
};

/** 只响应状态变化，初次挂载、轮询刷新和单纯按下不模拟开关成功。 */
export function Switch({ checked, compact, busy, 'aria-label': label, ...props }: Props) {
  const thumb = useRef<HTMLSpanElement>(null);
  const previous = useRef(checked);
  useLayoutEffect(() => {
    const el = thumb.current;
    const changed = previous.current !== checked;
    previous.current = checked;
    if (!el || !changed) return;
    const active = el.getAnimations();
    // 快速反向时从当前帧接续；普通切换从上一个端点开始。
    const start = active.length ? getComputedStyle(el).transform : undefined;
    active.forEach(a => a.cancel());
    if (reduced()) return;
    const distance = parseFloat(getComputedStyle(el).getPropertyValue('--switch-travel'));
    el.animate(springFrames(checked, distance, start), { duration: SWITCH_MS, easing: 'ease-out' });
  }, [checked]);

  return (
    <button {...props} type="button" role="switch" aria-label={label} aria-checked={checked}
      className={`switch${compact ? ' compact' : ''}${checked ? ' on' : ''}${busy ? ' busy' : ''}`}>
      <span ref={thumb} className="switch-thumb" aria-hidden="true" />
    </button>
  );
}
