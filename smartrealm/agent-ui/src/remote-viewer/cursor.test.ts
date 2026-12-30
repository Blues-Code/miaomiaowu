import { describe, expect, it } from 'vitest';
import { VIDEO_CURSOR, cursorCss, cursorDensity, parseCursorMessage } from './cursor';

const local = { type: 'cursor', mode: 'local', visible: true, png: 'aGk=', hx: 8, hy: 4, screenW: 2560 };

describe('远程鼠标箭头', () => {
  it('旧版被控端或内容不完整时，继续用视频里的箭头', () => {
    expect(parseCursorMessage({ mode: 'video' })).toEqual(VIDEO_CURSOR);
    expect(parseCursorMessage({ ...local, png: '' })).toEqual(VIDEO_CURSOR);
    expect(parseCursorMessage({ ...local, png: 'x"),url(http://a' })).toEqual(VIDEO_CURSOR);
    expect(cursorCss(VIDEO_CURSOR, true, 1280)).toEqual(['none']);
  });

  it('本机箭头随画面缩放，热点一起换算', () => {
    const css = cursorCss(parseCursorMessage(local), true, 1280);
    expect(css[0]).toBe('image-set(url("data:image/png;base64,aGk=") 2.00x) 4 2, default');
    expect(css).toContain('url("data:image/png;base64,aGk=") 8 4, default');
  });

  it('缩放有上下限', () => {
    expect(cursorDensity(3840, 400)).toBe(2);
    expect(cursorDensity(1280, 2560)).toBe(1);
    expect(cursorDensity(0, 1280)).toBe(1);
  });

  it('对方隐藏了鼠标就不显示；用户选本机光标时始终显示系统箭头', () => {
    const hidden = parseCursorMessage({ mode: 'local', visible: false });
    expect(cursorCss(hidden, true, 1280)).toEqual(['none']);
    expect(cursorCss(hidden, false, 1280)).toEqual(['default']);
  });
});
