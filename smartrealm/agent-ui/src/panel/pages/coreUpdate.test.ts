import { describe, expect, it } from 'vitest';
import { coreUpdateName, coreUpdateView } from './coreUpdate';

const running = { coreInstalled: true, coreRunning: true };

describe('coreUpdateView', () => {
  it('is hidden until an engine is installed', () => {
    expect(coreUpdateView({})).toBeNull();
  });

  it('offers a check, and says when the last one found nothing', () => {
    expect(coreUpdateView({ ...running, update: { version: 'v1' } })).toMatchObject({ text: '当前 v1', button: 'check' });
    const now = Math.floor(Date.now() / 1000);
    expect(coreUpdateView({ ...running, update: { version: 'v1', checkedAt: now } })?.text).toContain('已是最新');
  });

  it('never claims to be up to date after a failure', () => {
    const v = coreUpdateView({ ...running, update: { version: 'v1', checkedAt: 1, error: '下载失败' } });
    expect(v?.text).not.toContain('已是最新');
    expect(v?.problem).toBe('下载失败');
  });

  it('lets the user choose and never promises a change nobody agreed to', () => {
    const update = { version: 'v1', available: 'v2' };
    expect(coreUpdateView({ ...running, update })).toMatchObject({ badge: '新版 v2', button: 'choose' });
    expect(coreUpdateView({ ...running, update })?.text).not.toContain('自动换上');
    for (const consent of [{ auto: true }, { scheduled: true }]) {
      expect(coreUpdateView({ ...running, update: { ...update, ...consent } })?.text).toContain('自动换上');
    }
    const blocked = coreUpdateView({ ...running, update: { ...update, auto: true, blocked: '先重开 TUN' } });
    expect(blocked?.text).not.toContain('自动换上');
    expect(blocked?.problem).toBe('先重开 TUN');
  });

  it('names data files that come without a new engine', () => {
    const core = { ...running, update: { version: 'v1', dataOnly: true } };
    expect(coreUpdateView(core)).toMatchObject({ badge: '新分流数据', button: 'choose' });
    expect(coreUpdateName(core)).toBe('分流数据');
    expect(coreUpdateName({ ...running, update: { version: 'v1' } })).toBe('');
  });

  it('locks the button while busy', () => {
    expect(coreUpdateView({ ...running, update: { busy: 'applying', available: 'v2' } })?.button).toBe('busy');
    expect(coreUpdateView({ ...running, update: { busy: 'checking' } })?.button).toBe('busy');
  });
});
