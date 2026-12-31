import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { LoginEnrollForm } from './LoginEnrollForm';

vi.mock('./api', () => ({ apiPost: vi.fn(), ApiError: Error }));

function render(defaultLoginAvailable: boolean, initialMode?: 'self' | 'default') {
  return renderToStaticMarkup(
    <LoginEnrollForm
      classes={{ form: '', field: '', label: '', input: '', submit: '', link: '', error: '' }}
      logo={null}
      defaultLoginAvailable={defaultLoginAvailable}
      initialMode={initialMode}
      onEnrolled={vi.fn()}
      onUseLocal={initialMode ? undefined : vi.fn()}
      onClose={initialMode ? vi.fn() : undefined}
    />,
  );
}

describe('首次使用与主动登录', () => {
  it('首次先选择使用方式，不默认显示账号密码表单', () => {
    const html = render(true);
    expect(html).toMatch(/直接使用.*连接自建服务器.*登录灵域账号/);
    expect(html).not.toContain('<input');
  });

  it('无默认站点时只提供本地使用和自建后台，主动进入登录也不能回到默认站点', () => {
    expect(render(false)).toMatch(/直接使用.*连接自建服务器/);
    expect(render(false)).not.toContain('登录灵域账号');
    for (const mode of ['self', 'default'] as const) {
      const html = render(false, mode);
      expect(html).toMatch(/服务器地址.*账号.*密码.*使用激活码/);
      expect(html).not.toMatch(/登录灵域账号|默认服务器|直接使用/);
    }
  });

  it('已配置默认站点时，两种主动登录各自进入对应表单', () => {
    expect(render(true, 'self')).toContain('服务器地址');
    const account = render(true, 'default');
    expect(account).toContain('登录灵域账号');
    expect(account).not.toContain('服务器地址');
  });
});
