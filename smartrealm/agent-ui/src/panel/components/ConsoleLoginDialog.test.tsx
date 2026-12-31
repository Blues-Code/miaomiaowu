import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { ConsoleLoginDialog } from './ConsoleLoginDialog';

vi.mock('../../shared/api', () => ({ apiPost: vi.fn() }));

function render(needsPassword = false, needsCode = false, ttl = 120) {
  const prompt = {
    id: 'request-id', username: 'alice', site: 'https://own.example', browser: 'macOS · Chrome',
    number: '123456', needsPassword, needsCode, expiresAt: Date.now() + ttl * 1000,
  };
  return renderToStaticMarkup(<ConsoleLoginDialog prompt={prompt} onComplete={vi.fn()} />);
}

it('确认前展示账号、目标和核对码；已验证的电脑无需再填密码', () => {
  const html = render();
  for (const label of ['核对码 123456', 'alice', 'https://own.example', 'macOS · Chrome', '取消', '确认登录']) {
    expect(html).toContain(label);
  }
  expect(html).not.toContain('<input');
  expect(html).not.toContain('request-id');
});

it('按服务端的验证要求显示输入框，不提供过期的确认按钮', () => {
  expect(render(true)).toContain('type="password"');
  expect(render(false, true)).toContain('autoComplete="one-time-code"');
  expect(render(false, true)).toContain('输入验证器的动态码，不是上方核对码');
  expect(render(false, true)).not.toContain('type="password"');
  expect(render(true, true, -1)).toBe('');
});
