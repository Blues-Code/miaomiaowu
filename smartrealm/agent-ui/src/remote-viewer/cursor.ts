// 远程桌面的鼠标箭头。被控端把箭头的图形发过来，这里直接设成系统光标，
// 移动时完全不等视频画面，所以画面掉帧时箭头仍然跟手。

export interface RemoteCursor {
  /** video：箭头画在视频里（旧版被控端）；local：由本机光标显示 */
  mode: 'video' | 'local';
  visible: boolean;
  png: string;
  hx: number;
  hy: number;
  /** 被控屏幕的像素宽度，用来把箭头缩放到和画面一致 */
  screenW: number;
}

export const VIDEO_CURSOR: RemoteCursor = { mode: 'video', visible: true, png: '', hx: 0, hy: 0, screenW: 0 };

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** 解析被控端发来的 cursor 消息；内容不完整时退回视频光标，避免箭头消失 */
export function parseCursorMessage(m: Record<string, unknown>): RemoteCursor {
  if (m.mode !== 'local') return VIDEO_CURSOR;
  const visible = m.visible !== false;
  const png = typeof m.png === 'string' && /^[A-Za-z0-9+/=]+$/.test(m.png) ? m.png : '';
  if (visible && !png) return VIDEO_CURSOR;
  return { mode: 'local', visible, png, hx: num(m.hx), hy: num(m.hy), screenW: num(m.screenW) };
}

/**
 * 图片像素与显示像素之比。画面缩小显示时箭头跟着缩小，但最多缩到一半，不然会小得看不清；
 * 画面放大时保持原始大小，避免发虚。
 */
export function cursorDensity(screenW: number, shownW: number): number {
  if (screenW <= 0 || shownW <= 0) return 1;
  return Math.min(2, Math.max(1, screenW / shownW));
}

/**
 * 按优先级返回可用的 CSS cursor 写法，调用方逐个尝试，浏览器不认的会被忽略。
 * remoteOnly=false 表示用户选了「使用本机光标」。
 */
export function cursorCss(c: RemoteCursor, remoteOnly: boolean, shownW: number): string[] {
  if (!remoteOnly) return ['default'];
  if (c.mode === 'video' || !c.visible) return ['none'];
  const url = `url("data:image/png;base64,${c.png}")`;
  const d = cursorDensity(c.screenW, shownW);
  const hot = (k: number) => `${Math.round(c.hx / k)} ${Math.round(c.hy / k)}`;
  const plain = `${url} ${hot(1)}, default`;
  if (d <= 1.01) return [plain, 'default'];
  const set = `image-set(${url} ${d.toFixed(2)}x) ${hot(d)}, default`;
  return [set, `-webkit-${set}`, plain, 'default'];
}
