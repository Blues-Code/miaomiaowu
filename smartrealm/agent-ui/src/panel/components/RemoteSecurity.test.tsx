import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { RemoteSecurity } from '../../shared/types';
import { RemotePage } from '../pages/RemotePage';
import { RemoteGuard, RemotePolicy } from './RemoteSecurity';

vi.mock('./DeploymentGuide', () => ({ DeploymentGuide: () => null }));
vi.mock('../../shared/api', () => ({ apiPost: vi.fn() }));

const props = { onToast: vi.fn(), onRefresh: vi.fn() };
const security: RemoteSecurity = {
  mode: 'assist', active: 0, privacy: false, privacySupported: false, hasPassword: false, lock: false,
  trusted: [], history: [], perms: { input: true, audio: true, files: true, system: true, clipboard: true },
};
const request = { id: '1', method: '临时协助', peer: '访客', canTrust: false, expires: Date.now() + 60000 };

describe('本机远程授权', () => {
  it('临时协助从仅查看开始，不沿用可信设备的权限，不提供持久信任入口', () => {
    const html = renderToStaticMarkup(<RemoteGuard {...props} security={{ ...security, pending: request }} />);
    expect(html.match(/type="checkbox"/g)).toHaveLength(5);
    expect(html).not.toContain('checked');
    expect(html).toContain('允许查看');
    expect(html).toContain('秒后自动拒绝');
    expect(html).not.toContain('允许控制');
    expect(html).not.toContain('始终信任');
    expect(html).not.toContain('本机正在被控');
  });
  it('可建立信任时默认仅本次；过期后不再可批准', () => {
    const pending = { ...request, canTrust: true };
    const html = renderToStaticMarkup(<RemoteGuard {...props} security={{ ...security, pending }} />);
    expect(html).toMatch(/checked=""\/>仅本次/);
    expect(html).toContain('信任 24 小时');
    expect(html).toContain('始终信任');
    expect(renderToStaticMarkup(<RemoteGuard {...props} security={{ ...security, pending: { ...pending, expires: 1 } }} />))
      .not.toContain('<dialog');
  });
  it('已附加的会话常驻提醒，提供断开和紧急禁止', () => {
    const html = renderToStaticMarkup(<RemoteGuard {...props} security={{ ...security, active: 2 }} />);
    expect(html).toContain('本机正在被控 · 2 个会话');
    expect(html).toContain('断开全部');
    expect(html).toContain('紧急禁止被控');
    expect(html).toContain('Ctrl + Shift + F12（仅主窗口在前台时）');
    const global = renderToStaticMarkup(<RemoteGuard {...props} security={{ ...security, active: 1, globalShortcut: true }} />);
    expect(global).toContain('Ctrl + Shift + F12（系统全局）');
  });
  it('本地模式禁用可信和无人值守，不支持黑屏时禁止选择', () => {
    const html = renderToStaticMarkup(<RemotePolicy {...props} security={security} busy={false} localOnly running />);
    expect(html).toMatch(/disabled=""[^>]*>可信设备/);
    expect(html).toMatch(/disabled=""[^>]*>无人值守/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*role="switch"[^>]*><span[^>]*><\/span><\/button>本机隐私黑屏/);
  });
  it('服务关闭仍可查看历史、撤销设备', () => {
    const s: RemoteSecurity = {
      ...security, mode: 'off', trusted: [{ label: '测试机', id: 'abc', expires: 0, perms: security.perms }],
      history: [{ at: Date.now(), event: '连接结束', peer: '测试机', detail: '签名设备' }],
    };
    const html = renderToStaticMarkup(<RemotePolicy {...props} security={s} busy={false} localOnly={false} running={false} />);
    expect(html).toContain('撤销信任');
    expect(html).toContain('连接结束');
    expect(html).not.toContain('保存设置');
  });
});

function renderHost(mode?: RemoteSecurity['mode']) {
  const noop = vi.fn();
  return renderToStaticMarkup(
    <RemotePage
      state={{
        remote: { supported: true, running: true, publicReady: true, tempCode: '123456' },
        remoteSecurity: mode ? { ...security, mode } : undefined,
      }}
      hostRemotePending={null} connectingPeers={{}} findRemoteSession={() => null}
      onToggleHostRemote={noop} onConnectPeer={noop} onResumeRemote={noop} onCloseRemoteTab={noop}
      onOpenConnectModal={noop} onOpenPermPassModal={noop} onOpenMacPermModal={noop}
      onOpenSelfHostedRemote={noop} onSetMeshMode={noop} onSelectTab={noop} onSwitchSmartRealm={noop}
      onCopyText={noop} {...props}
    />,
  );
}

describe('本机临时码的显示、分享和刷新', () => {
  it('临时协助允许使用临时码，初始隐藏原文', () => {
    const html = renderHost('assist');
    expect(html).toContain('临时验证码');
    expect(html).toContain('一键复制');
    expect(html).toContain('临时码刷新');
    expect(html).not.toContain('123456');
  });
  it.each(['trusted', 'unattended', 'off', undefined] as const)('%s 即使收到旧码也不提供临时码入口', mode => {
    const html = renderHost(mode);
    expect(html).not.toMatch(/临时验证码|一键复制|临时码刷新|123456|提供本机设备 ID 和验证码/);
    if (mode === 'trusted') expect(html).toContain('请从同账号桌面客户端发起连接');
  });
});
