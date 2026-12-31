/**
 * 按钮按下、开关弹簧和选中块滑动。
 * 统一监听整个页面，各个按钮和页签不用单独接。其余动效在 motion.css。
 */
import './motion.css';

const EASE_OUT = 'cubic-bezier(.22, 1, .36, 1)';
const EASE_SPRING = 'cubic-bezier(.3, 1.35, .45, 1)';
const PRESS_MS = 90;

export const SWITCH_MS = 390;

// 行程按开关尺寸缩放。轻微越过终点，再回到轨道内。
export function springFrames(on: boolean, distance: number, start?: string): Keyframe[] {
  const pose = (x: number, w = 1, h = 1) =>
    `translateX(${(on ? x : 1 - x) * distance}px) scale(${w}, ${h})`;
  return [
    { transform: start || pose(0) },
    { offset: .16, transform: pose(2 / 18, 1.2, .94) },
    { offset: .44, transform: pose(13 / 18, 1.29, .9) },
    { offset: .64, transform: pose(19.5 / 18, .92, 1.06) },
    { offset: .83, transform: pose(17.45 / 18, 1.04, .98) },
    { transform: pose(1) },
  ];
}

/** 有选中块的几组按钮，以及选中块画在哪个伪元素上。 */
const SLIDERS: ReadonlyArray<{ item: string; pseudo: '::before' | '::after' }> = [
  { item: 'rail-item', pseudo: '::before' },
  { item: 'seg-btn', pseudo: '::before' },
  { item: 'sec-tab', pseudo: '::after' },
];

export const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** 按下时缩小多少：大约每边缩 3 像素，小按钮和整行大按钮的手感一致。 */
export function pressScale(width: number): number {
  return width > 0 ? Math.max(0.92, 1 - 6 / width) : 1;
}

function onPointerDown(e: PointerEvent) {
  const el = e.target instanceof Element ? e.target.closest<HTMLElement>('button, [role="button"]') : null;
  // 电源键有自己的按下效果
  if (!el || e.button !== 0 || el.matches(':disabled, .power-btn, .switch') || reduced()) return;
  const small = String(pressScale(el.offsetWidth));
  const began = performance.now();
  const down = el.animate({ scale: ['1', small] }, { duration: PRESS_MS, easing: 'ease-out', fill: 'forwards' });
  const events = ['pointerup', 'pointercancel', 'dragend', 'blur'] as const;
  const release = () => {
    events.forEach((n) => window.removeEventListener(n, release));
    // 点得很快也要先看到按下去，再弹回来
    window.setTimeout(() => {
      el.animate({ scale: [small, '1'] }, { duration: 260, easing: EASE_SPRING });
      down.cancel();
    }, Math.max(0, PRESS_MS - (performance.now() - began)));
  };
  events.forEach((n) => window.addEventListener(n, release));
}

/** 点了页签后要换内容的区域：安全页的工作区、日志页工具栏下面的列表。 */
function panelOf(el: HTMLElement): Element | null | undefined {
  if (el.classList.contains('sec-tab')) return document.querySelector('.sec-wb-body');
  return el.closest('.toolbar')?.parentElement?.lastElementChild;
}

const hasActive = (cls: string | null) => !!cls && cls.split(/\s+/).includes('active');

/** 选中项变化时，让新的选中块从旧位置滑过来。 */
function onClassChange(records: MutationRecord[]) {
  const gained: HTMLElement[] = [];
  const lost: HTMLElement[] = [];
  for (const r of records) {
    const el = r.target as HTMLElement;
    if (r.attributeName !== 'class') {
      // 总览与菜单栏使用整块按钮，不额外叠加滑轨。
      if (r.oldValue === null || r.oldValue === el.getAttribute(r.attributeName!) || reduced()) continue;
      const target = el.matches('.tile[role="switch"]') ? el.querySelector('.tile-ico')
        : el.matches('.act-btn[aria-pressed]') ? el : null;
      target?.animate({ transform: ['none', 'scale(1.09,.91)', 'scale(.97,1.04)', 'none'] },
        { duration: SWITCH_MS, easing: 'ease-out' });
      continue;
    }
    const before = hasActive(r.oldValue);
    const now = el.classList.contains('active');
    if (before !== now) (now ? gained : lost).push(el);
  }
  for (const el of gained) {
    const slider = SLIDERS.find((s) => el.classList.contains(s.item));
    const from = slider && lost.find((x) => x.parentElement === el.parentElement);
    if (!slider || !from || reduced()) continue;
    const dx = from.offsetLeft - el.offsetLeft;
    const dy = from.offsetTop - el.offsetTop;
    if (slider.item === 'rail-item') {
      // 往下切换时新页面从下方进来，往上则相反
      document.documentElement.style.setProperty('--enter-y', dy < 0 ? '12px' : '-12px');
      el.querySelector('svg')?.animate({ scale: ['.82', '1'] }, { duration: 320, easing: EASE_SPRING });
      // 侧栏的选中块只衬在图标后面，滑过去会压到中间几项的文字，所以在原地展开
      el.animate({ transform: ['scaleX(.45)', 'none'], opacity: [0, 1] }, { duration: 240, easing: EASE_OUT, pseudoElement: slider.pseudo });
      continue;
    }
    panelOf(el)?.animate({ opacity: [0, 1], transform: ['translateY(8px)', 'none'] }, { duration: 240, easing: EASE_OUT });
    el.animate(
      { transform: [`translate(${dx}px, ${dy}px)`, 'none'], width: [`${from.offsetWidth}px`, `${el.offsetWidth}px`] },
      { duration: 300, easing: EASE_OUT, pseudoElement: slider.pseudo },
    );
  }
}

export function startMotion() {
  document.addEventListener('pointerdown', onPointerDown, { passive: true });
  new MutationObserver(onClassChange).observe(document.body, {
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'aria-checked', 'aria-pressed'],
    attributeOldValue: true,
  });
}
