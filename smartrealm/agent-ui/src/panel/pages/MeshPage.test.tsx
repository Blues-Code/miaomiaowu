import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { TAILSCALE_CONTROL } from '../../shared/serviceStatus';
import type { MeshState } from '../../shared/types';
import { MeshPage } from './MeshPage';

vi.mock('../../shared/api', () => ({ apiPost: vi.fn(), apiGet: vi.fn(), authToken: '', isWindowsOS: false }));

vi.mock('../components/DeploymentGuide', () => ({ DeploymentGuide: () => null }));

function render(mesh: MeshState) {
  const noop = vi.fn();
  return renderToStaticMarkup(
    <MeshPage
      state={{ mesh, meshMode: 'builtin', profiles: {
        localOnly: true, activeId: '', activeKind: 'custom', activeName: '', profiles: [],
        smartRealmReady: false, smartRealmState: 'missing', servicesAllowed: false,
        meshAllowed: true, meshUsingCustom: true, customMeshControlUrl: TAILSCALE_CONTROL,
      } }}
      onToggleMesh={noop} onSetMeshMode={noop} onCopyMeshIP={noop} onCopyText={noop}
      onRefresh={noop} onOpenSelfHostedMesh={noop} onSwitchSmartRealm={noop} onToast={noop}
    />,
  );
}

describe('组网设备能力', () => {
  it.each([
    { online: true, dropReady: false, sshReady: false },
    { online: true, dropReady: true, sshReady: false },
    { online: true, dropReady: false, sshReady: true },
    { online: true, dropReady: true, sshReady: true },
    { online: false, dropReady: true, sshReady: true },
  ])('在线 $online，文件 $dropReady，终端 $sshReady', (caps) => {
    const html = render({ running: true, peers: [{ name: 'peer', ip: '100.64.0.4', os: 'linux', self: false, ...caps }] });
    expect(html.includes('>传文件</button>')).toBe(caps.online && caps.dropReady);
    expect(html.includes('拖入文件即可发送')).toBe(caps.online && caps.dropReady);
    expect(html.includes('>终端 &gt;_</button>')).toBe(caps.online && caps.sshReady);
  });

  it('审批时可主动关闭，不提示重试或更换密钥', () => {
    const html = render({ connecting: true, awaitingApproval: true });
    expect(html).toContain('等待管理员批准');
    expect(html).toContain('批准后会自动连接');
    expect(html).not.toMatch(/重新连接|正在连接|disabled="" role="switch" aria-label="开启异地组网"/);
  });
});
