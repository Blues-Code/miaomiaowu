import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { AgentState } from '../../shared/types';
import { Snowfall } from '../../shared/Snowfall';
import { SettingsPage } from './SettingsPage';

vi.mock('../../shared/api', () => ({ apiPost: vi.fn() }));
vi.mock('../components/DeploymentGuide', () => ({ DeploymentGuide: () => null }));

const draw = (state: AgentState | null, visible = true) =>
  renderToStaticMarkup(<Snowfall state={state} visible={visible} />);

function renderSettings(state: AgentState) {
  const noop = vi.fn();
  return renderToStaticMarkup(
    <SettingsPage
      state={state} themePref="system" onApplyTheme={noop} onAction={noop}
      onToggleSnow={noop} savingSnow={false} onToggleAutoStart={noop} onToggleAutoUpgrade={noop}
      onToggleLocalAutoCheck={noop} savingAutoCheck={false} onOpenChangelog={noop}
      onToggleDesktopNotify={noop} onOpenUnbindModal={noop} onSignIn={noop}
    />,
  );
}

describe('更新设置', () => {
  const local = { profiles: { localOnly: true }, version: '2.7.18', updateSourceConfigured: true } as AgentState;

  it('本地模式只允许主动开启检查，旧的静默更新偏好不代表用户同意联网', () => {
    const html = renderSettings({ ...local, autoUpgrade: true });
    expect(html).toContain('aria-label="自动检查更新" aria-checked="false"');
    expect(html).not.toContain('静默更新');
    expect(renderSettings({ ...local, localAutoCheck: true })).toContain('aria-label="自动检查更新" aria-checked="true"');
  });

  it('没有发布源时保留版本和更新日志，隐藏不可用的开关', () => {
    const html = renderSettings({ ...local, updateSourceConfigured: false });
    expect(html).toContain('未配置更新源');
    expect(html).toContain('v2.7.18');
    expect(html).toContain('更新日志');
    expect(html).not.toMatch(/自动检查更新|静默更新|自动更新内核/);
  });

  it.each([true, false])('已登录设备保留静默更新偏好：%s', (autoUpgrade) => {
    const html = renderSettings({ autoUpgrade, updateSourceConfigured: true });
    expect(html).toContain(`aria-label="自动静默更新客户端" aria-checked="${autoUpgrade}"`);
    expect(html).not.toContain('自动检查更新');
  });
});

describe('飘雪', () => {
  it.each([
    { state: {}, enabled: true },
    { state: { atmosphere: { enabled: true } }, enabled: true },
    { state: { atmosphere: { enabled: false } }, enabled: false },
  ])('装饰层和设置开关一致：$state', ({ state, enabled }) => {
    const settings = renderSettings(state);
    expect(settings).toContain(`aria-label="飘雪" aria-checked="${enabled}"`);
    expect(settings).not.toMatch(/天气城市|整窗预览|播放一天|背景强度|固定此景/);
    expect(draw(state).includes('class="snowfall" aria-hidden="true"')).toBe(enabled);
  });

  it('读取配置前、首次登记和窗口不可见时不挂载', () => {
    expect(draw(null)).toBe('');
    expect(draw({ needsEnroll: true })).toBe('');
    expect(draw({}, false)).toBe('');
  });
});
