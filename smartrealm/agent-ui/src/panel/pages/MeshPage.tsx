import type { ReactNode } from 'react';
import { friendlyOS } from '../../shared/format';
import type { AgentState, MeshPeer } from '../../shared/types';
import { OsIcon } from '../components/Icons';

interface MeshPageProps {
  state: AgentState | null;
  onToggleMesh: () => void;
  onSetMeshMode: (mode: string) => void;
  onCopyMeshIP: () => void;
  onCopyText: (txt: string, okMsg: string) => void;
  onConnectPeer: (peer: MeshPeer) => void;
  onRefresh: () => void;
}

export function MeshPage({
  state,
  onToggleMesh,
  onSetMeshMode,
  onCopyMeshIP,
  onCopyText,
  onConnectPeer,
  onRefresh,
}: MeshPageProps) {
  const s = state || {};
  const m = s.mesh || {};
  const meshOn = (s.meshMode || 'builtin') !== 'off';
  const peers = (m.peers || []).filter((p) => !p.self);
  const onlinePeers = peers.filter((p) => p.online);
  const p2pCnt = onlinePeers.filter((p) => (p.linkType || '').includes('直连')).length;

  let statusCls = 'pill pill-gray';
  let statusNode: ReactNode = '未连接';
  let sub = '内置异地组网待机中，点击右侧开关或刷新重连';
  if (m.running) {
    statusCls = 'pill pill-green';
    statusNode = '已连接';
    sub = '内置加密异地组网在线，同账号设备已自动互联（账号级 ACL 严格隔离）';
  } else if (m.connecting) {
    statusCls = 'pill pill-blue';
    statusNode = (
      <>
        <span className="spin-dot" />
        正在连接…
      </>
    );
    sub = '正在协商国内组网中继与加密隧道，通常需要 1～3 秒…';
  } else if (!meshOn) {
    statusNode = '已关闭';
    sub = '已关闭异地组网（零后台占用），开启后可随时跨网访问同账号设备';
  }

  const sortedPeers = [...peers].sort(
    (a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0) || (a.name || '').localeCompare(b.name || ''),
  );

  return (
    <section className="content">
      <div className="host-bar">
        <div className="host-bar-top">
          <div className="host-left">
            <div className="host-icon">
              <svg viewBox="0 0 24 24" width={20} height={20} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="6" cy="6" r="3" />
                <circle cx="18" cy="6" r="3" />
                <circle cx="12" cy="18" r="3" />
                <line x1="8.7" y1="7.4" x2="15.3" y2="7.4" />
                <line x1="7.4" y1="8.7" x2="10.6" y2="15.3" />
                <line x1="16.6" y1="8.7" x2="13.4" y2="15.3" />
              </svg>
            </div>
            <div>
              <div className="host-name">
                <span>{m.selfName && m.selfName !== '本机' ? `本机专网 · ${m.selfName}` : '本机专网'}</span>
                <span className={statusCls}>{statusNode}</span>
                <span
                  className={`pill ${m.mode === 'external' ? 'pill-purple' : 'pill-blue'}`}
                  data-tip={
                    m.mode === 'external'
                      ? '当前复用本机已安装的系统 Tailscale 虚拟网卡'
                      : '灵域内置 WireGuard/tsnet 引擎，直连自建国内 Headscale 控制面（免装系统 Tailscale）'
                  }
                >
                  {m.mode === 'external' ? '系统 Tailscale 客户端' : '内置 tsnet · 自建国内 Headscale'}
                </span>
                {m.account ? <span className="pill pill-blue">@{m.account}</span> : null}
              </div>
              <div className="host-sub">{sub}</div>
            </div>
          </div>
          <div className="host-right">
            <span className="host-toggle-label">开启异地组网</span>
            <button
              type="button"
              className={`switch${meshOn ? ' on' : ''}${m.connecting ? ' busy' : ''}`}
              disabled={!!m.connecting}
              onClick={onToggleMesh}
            />
          </div>
        </div>

        {m.running ? (
          <div className="code-panel">
            <div className="code-cards">
              <div className="code-box">
                <div className="code-box-head">
                  <span>本机专网 IP</span>
                  <button type="button" className="link-btn" onClick={onCopyMeshIP}>
                    复制
                  </button>
                </div>
                <div className="code-box-val selectable" style={{ fontSize: 17, letterSpacing: '0.02em' }}>
                  {m.selfIP || '分配中…'}
                </div>
                <div className="code-box-foot"><span>账号级隔离内网地址</span></div>
              </div>

              <div className="code-box">
                <div className="code-box-head">
                  <span>在线节点</span>
                  <button type="button" className="link-btn" onClick={onRefresh}>
                    刷新
                  </button>
                </div>
                <div className="code-box-val" style={{ fontSize: 17, letterSpacing: 0 }}>
                  {m.onlineCount || 0} / {m.totalCount || 0} 台在线
                </div>
                <div className="code-box-foot">
                  <span>{p2pCnt > 0 ? `当前 ${p2pCnt} 台 P2P 直连 · 自动国内中继兜底` : '优先 P2P 直连 · 自动国内中继兜底'}</span>
                </div>
              </div>

              <div className="code-box">
                <div className="code-box-head"><span>内网互通能力</span></div>
                <div className="code-box-val" style={{ fontSize: 14.5, letterSpacing: 0 }}>SSH · SMB · Web</div>
                <div className="code-box-foot"><span>直接使用 100.64.x.x 跨网直连</span></div>
              </div>
            </div>
          </div>
        ) : null}

        {!m.running && meshOn && m.lastError ? (
          <div className="controlled-banner" style={{ background: 'var(--red-soft)', borderColor: 'rgba(196,59,59,0.28)' }}>
            <div className="controlled-banner-left">
              <span className="controlled-tag" style={{ color: 'var(--red)' }}>组网异常</span>
              <span className="controlled-sep" />
              <span className="controlled-sub">{m.lastError}</span>
            </div>
            <button className="btn btn-sm" type="button" onClick={() => onSetMeshMode('builtin')}>
              重新连接
            </button>
          </div>
        ) : null}
      </div>

      <div className="sec-head">
        <div className="sec-title">
          <span>组网设备</span>
          <span className="sec-count">
            {!m.running ? (m.connecting ? '连接中…' : '') : !peers.length ? '0 台对端设备' : `${onlinePeers.length} 台在线 · 共 ${peers.length} 台`}
          </span>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="btn btn-sm" onClick={onRefresh}>
            刷新
          </button>
        </div>
      </div>

      {!m.running ? (
        <div className="empty-card">
          <div className="empty-icon">
            <svg viewBox="0 0 24 24" width={24} height={24} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="6" cy="6" r="3" />
              <circle cx="18" cy="6" r="3" />
              <circle cx="12" cy="18" r="3" />
              <line x1="8.7" y1="7.4" x2="15.3" y2="7.4" />
              <line x1="7.4" y1="8.7" x2="10.6" y2="15.3" />
              <line x1="16.6" y1="8.7" x2="13.4" y2="15.3" />
            </svg>
          </div>
          <div className="empty-title">{m.connecting ? '正在连接内置异地组网…' : '开启内置异地组网'}</div>
          <div className="empty-sub">
            {m.lastError
              ? `连接提示：${m.lastError}`
              : '一键连接同一账号下的 Mac、Windows、Linux 服务器与路由器，无需安装 Tailscale，随时使用 100.64 专网地址直连访问。'}
          </div>
          <button type="button" className="btn btn-primary" disabled={!!m.connecting} onClick={() => onSetMeshMode('builtin')}>
            {m.connecting ? '正在连接…' : '一键开启异地组网'}
          </button>
        </div>
      ) : !peers.length ? (
        <div className="empty-card">
          <div className="empty-title">当前专网内暂无其他设备</div>
          <div className="empty-sub">
            在其他 Mac、Windows 电脑或 Linux 服务器上登录同一灵域账号后，会自动加入当前专网并分配 100.64 地址。
          </div>
          <button type="button" className="btn btn-primary" onClick={onRefresh}>
            刷新设备列表
          </button>
        </div>
      ) : (
        <div className="device-grid">
          {sortedPeers.map((p) => {
            const canRemote = !!(p.online && p.deviceId);
            const ipStr = p.ip || '';
            const metaParts = [friendlyOS(p.os), p.online ? p.linkType || '在线' : '离线'];
            return (
              <div key={p.deviceId || ipStr || p.name} className={`device-card ${p.online ? 'ready' : 'offline'}`}>
                <div className="device-top">
                  <div className="device-avatar">
                    <OsIcon os={p.os} />
                  </div>
                  <div className="device-info">
                    <div className="device-name">{p.name || ipStr}</div>
                    <div className="device-meta">
                      <span className={`dot-sm${p.online ? ' on' : ''}`} />
                      <span>{metaParts.join(' · ')}</span>
                    </div>
                  </div>
                </div>
                <div className="device-foot">
                  <span className="device-ip selectable">{ipStr || '—'}</span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    {ipStr ? (
                      <button type="button" className="btn btn-sm" onClick={() => onCopyText(ipStr, `已复制专网 IP：${ipStr}`)}>
                        复制 IP
                      </button>
                    ) : null}
                    {canRemote ? (
                      <button type="button" className="btn btn-sm btn-primary" onClick={() => onConnectPeer(p)}>
                        远程 ↗
                      </button>
                    ) : (
                      <span className="pill pill-gray">{p.online ? '仅组网互通' : '离线'}</span>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
