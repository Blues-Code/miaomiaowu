import { describe, expect, it } from 'vitest';
import { coreUpdateView } from './coreUpdate';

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

  it('offers the update only while the engine runs and nothing blocks it', () => {
    const update = { version: 'v1', available: 'v2' };
    expect(coreUpdateView({ ...running, update })).toMatchObject({ newVersion: 'v2', button: 'apply' });
    expect(coreUpdateView({ coreInstalled: true, update })).toMatchObject({ newVersion: 'v2', button: 'check' });
    expect(coreUpdateView({ ...running, update: { ...update, blocked: '先重开 TUN' } })).toMatchObject({
      button: 'check',
      problem: '先重开 TUN',
    });
  });

  it('locks the button while busy', () => {
    expect(coreUpdateView({ ...running, update: { busy: 'applying', available: 'v2' } })?.button).toBe('busy');
    expect(coreUpdateView({ ...running, update: { busy: 'checking' } })?.button).toBe('busy');
  });
});
