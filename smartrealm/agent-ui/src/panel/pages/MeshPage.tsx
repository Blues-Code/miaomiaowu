import { useRef, useState, type DragEvent, type ReactNode } from 'react';
import { apiGet, apiPost, authToken } from '../../shared/api';
import { fmtBytes, fmtRate, friendlyOS } from '../../shared/format';
import type {
  AgentState,
  MeshLocalPortCandidate,
  MeshPeer,
  MeshPortForwardInfo,
  MeshSharedPort,
} from '../../shared/types';
import { OsIcon } from '../components/Icons';
import { CustomSelect } from '../components/CustomSelect';
import { isShareablePort } from './meshPorts';
import { FeatureSetup } from '../components/ProfileGate';
import { isTailscale, isMeshAllowed, shortHostOfURL, needsMeshSetup } from '../../shared/serviceStatus';

function canSendFiles(peer: MeshPeer) {
  return peer.online && !!peer.ip && !!peer.dropReady;
}

function canOpenTerminal(peer: MeshPeer) {
  return peer.online && !!peer.ip && !!peer.sshReady;
}

interface MeshPageProps {
  state: AgentState | null;
  switchingProfile?: boolean;
  onToggleMesh: () => void;
  onSetMeshMode: (mode: string) => void;
  onCopyMeshIP: () => void;
  onCopyText: (txt: string, okMsg: string) => void;
  onRefresh: () => void;
  onOpenSelfHostedMesh: () => void;
  onSwitchSmartRealm: () => void;
  onToast: (msg: string, isErr?: boolean) => void;
}

export function MeshPage({
  state,
  switchingProfile,
  onToggleMesh,
  onSetMeshMode,
  onCopyMeshIP,
  onCopyText,
  onRefresh,
  onOpenSelfHostedMesh,
  onSwitchSmartRealm,
  onToast,
}: MeshPageProps) {
  const s = state || {};
  const m = s.mesh || {};
  const meshOn = (s.meshMode || 'builtin') !== 'off';
  const usingCustomMesh = !!s.profiles?.meshUsingCustom;
  const customMeshHost = shortHostOfURL(s.profiles?.customMeshControlUrl);
  const manualSetup = needsMeshSetup(s);
  const tailscale = isTailscale(s.profiles?.customMeshControlUrl);
  const meshName = tailscale ? 'Tailscale' : usingCustomMesh ? 'Headscale' : '异地组网';
  const joinHint = tailscale
    ? '在其他设备上加入同一个 Tailscale 网络。使用灵域内置组网时，每台设备单独生成一枚 Auth Key。'
    : '在其他设备上填写同一个 Headscale 地址，并为每台新设备生成预授权密钥。';
  const peers = (m.peers || []).filter((p) => !p.self);
  const onlinePeers = peers.filter((p) => p.online);
  const p2pCnt = onlinePeers.filter((p) => (p.linkType || '').includes('直连')).length;
  const sharedPorts = m.sharedPorts || [];
  const forwards = m.forwards || [];
  const transfers = m.transfers || [];

  const [pingingKey, setPingingKey] = useState<string>('');
  const [termBusyIP, setTermBusyIP] = useState<string>('');
  const [dragOverIP, setDragOverIP] = useState<string>('');
  const [portModalOpen, setPortModalOpen] = useState(false);
  const [scanningPorts, setScanningPorts] = useState(false);
  const [detectedPorts, setDetectedPorts] = useState<MeshLocalPortCandidate[]>([]);
  const [draftPorts, setDraftPorts] = useState<MeshSharedPort[]>([]);
  const [manualPort, setManualPort] = useState('');
  const [manualLabel, setManualLabel] = useState('');
  const [manualProto, setManualProto] = useState<'http' | 'tcp'>('http');
  const [savingPorts, setSavingPorts] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);

  // Local inbox directory modal
  const [dropDirModalOpen, setDropDirModalOpen] = useState(false);
  const [dropDirDraft, setDropDirDraft] = useState('');
  const [savingDropDir, setSavingDropDir] = useState(false);

  // Send-file target path modal
  const [sendModalPeer, setSendModalPeer] = useState<MeshPeer | null>(null);
  const [sendDestPreset, setSendDestPreset] = useState<'default' | 'desktop' | 'downloads' | 'custom'>('default');
  const [sendDestCustom, setSendDestCustom] = useState('');

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const uploadTargetRef = useRef<{ peer: MeshPeer; dest: string } | null>(null);

  let statusCls = 'pill pill-gray';
  let statusNode: ReactNode = '未连接';
  let sub = `尚未连接${meshName}，可在下方重试。`;
  if (m.running) {
    statusCls = 'pill pill-green';
    statusNode = '已连接';
    sub = `已接入 ${meshName}。可用的共享服务会显示在设备卡片上。`;
  } else if (m.awaitingApproval) {
    statusCls = 'pill pill-blue';
    statusNode = '等待管理员批准';
    sub = '本机已登记，批准后会自动连接。无需重新填写密钥。';
  } else if (m.connecting) {
    statusCls = 'pill pill-blue';
    statusNode = (
      <>
        <span className="spin-dot" />
        正在连接…
      </>
    );
    sub = `正在接入${meshName}，等待服务器分配专网地址…`;
  } else if (!meshOn) {
    statusNode = '已关闭';
    sub = `打开右侧开关即可接入${meshName}。`;
  }

  if (manualSetup) {
    sub = '如果自建服务器不自动签发组网密钥，请点「配置组网」连接 Headscale 或 Tailscale。';
  }

  const sortedPeers = [...peers].sort(
    (a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0) || (a.name || '').localeCompare(b.name || ''),
  );

  async function handlePing(ip = '') {
    const key = ip || '__all__';
    setPingingKey(key);
    try {
      await apiPost('/api/mesh/ping', ip ? { ip } : {});
      onRefresh();
      onToast(ip ? '已刷新链路延迟与共享服务' : '已完成全部在线节点测通');
    } catch (e) {
      onToast(e instanceof Error ? e.message : '测通失败', true);
    } finally {
      setPingingKey((cur) => (cur === key ? '' : cur));
    }
  }

  async function handleOpenTerminal(peer: MeshPeer) {
    if (!canOpenTerminal(peer)) return;
    const ip = peer.ip;
    setTermBusyIP(ip);
    try {
      const res = await apiPost<{ sshCmd?: string; localPort?: number; launched?: boolean }>('/api/mesh/terminal', {
        peerIP: ip,
        peerName: peer.name || ip,
        peerOS: peer.os || '',
      });
      if (res.launched === false && res.sshCmd) {
        onCopyText(res.sshCmd, '未能自动拉起终端窗口，已复制 60 秒免密命令，请直接粘贴运行');
      } else if (res.sshCmd) {
        onToast(`已免密直连「${peer.name || ip}」内置终端（加密隧道 :${res.localPort || ''}）`);
      } else {
        onToast(`已打开「${peer.name || ip}」免密终端`);
      }
    } catch (e) {
      onToast(e instanceof Error ? e.message : '无法打开终端', true);
    } finally {
      setTermBusyIP((cur) => (cur === ip ? '' : cur));
    }
  }

  async function sendFilesToPeer(peer: MeshPeer, fileList: FileList | File[], dest = 'default') {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    if (!peers.some((p) => p.ip === peer.ip && p.name === peer.name && canSendFiles(p))) {
      onToast('对端暂时无法接收文件，请刷新设备列表。', true);
      return;
    }
    for (const file of files) {
      if (file.size === 0 && !file.name) continue;
      onToast(`正在加密直传 ${file.name} → ${peer.name || peer.ip}…`);
      try {
        const qs = new URLSearchParams({
          t: authToken,
          peerIP: peer.ip,
          peerName: peer.name || peer.ip,
          name: file.name,
          dest: dest || 'default',
        });
        const res = await fetch(`/api/mesh/send-file?${qs.toString()}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: file,
        });
        let data: { ok?: boolean; error?: string; transfer?: { savedPath?: string } } = {};
        try {
          data = (await res.json()) as { ok?: boolean; error?: string; transfer?: { savedPath?: string } };
        } catch {
          // ignore
        }
        if (!res.ok || data.ok === false) {
          throw new Error(typeof data.error === 'string' && data.error ? data.error : `发送失败 (${res.status})`);
        }
        const savedPath = data.transfer?.savedPath || '';
        onToast(
          savedPath
            ? `已送达 ${peer.name || peer.ip}：${savedPath}`
            : `已送达：${file.name} → ${peer.name || peer.ip}`,
        );
        onRefresh();
      } catch (e) {
        onToast(e instanceof Error ? e.message : `发送 ${file.name} 失败`, true);
        onRefresh();
      }
    }
  }

  function openSendModal(peer: MeshPeer) {
    setSendModalPeer(peer);
    setSendDestPreset('default');
    setSendDestCustom('');
  }

  function confirmSendPickFiles() {
    if (!sendModalPeer) return;
    let dest = 'default';
    if (sendDestPreset === 'desktop') dest = 'desktop';
    else if (sendDestPreset === 'downloads') dest = 'downloads';
    else if (sendDestPreset === 'custom') {
      const c = sendDestCustom.trim();
      if (!c) {
        onToast('请输入目标电脑上的子文件夹，或选择快捷目录', true);
        return;
      }
      dest = `custom:${c}`;
    }
    uploadTargetRef.current = { peer: sendModalPeer, dest };
    setSendModalPeer(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
      fileInputRef.current.click();
    }
  }

  function openDropDirModal() {
    setDropDirDraft(m.dropDir || '');
    setDropDirModalOpen(true);
  }

  async function saveDropDir(overrideDir?: string) {
    setSavingDropDir(true);
    try {
      const target = overrideDir !== undefined ? overrideDir : dropDirDraft.trim();
      const res = await apiPost<{ dropDir?: string }>('/api/mesh/drop-dir', { dir: target });
      onToast(`收件箱目录已更新：${res.dropDir || target || '默认下载/SmartRealm'}`);
      setDropDirModalOpen(false);
      onRefresh();
    } catch (e) {
      onToast(e instanceof Error ? e.message : '更新目录失败', true);
    } finally {
      setSavingDropDir(false);
    }
  }

  function formatShortDir(p?: string, stripFile = false) {
    let raw = (p || '').trim();
    if (!raw) return '~/Downloads/SmartRealm';
    if (stripFile) {
      const slash = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\'));
      if (slash > 0) raw = raw.slice(0, slash);
    }
    const norm = raw.replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/[^/]+/, '~').replace(/^[A-Za-z]:\\Users\\[^\\]+/i, '~');
    return norm.length > 32 ? `…${norm.slice(-30)}` : norm;
  }

  function handleCardDragOver(e: DragEvent<HTMLDivElement>, peer: MeshPeer) {
    e.preventDefault();
    if (!canSendFiles(peer)) {
      e.dataTransfer.dropEffect = 'none';
      return;
    }
    e.dataTransfer.dropEffect = 'copy';
    if (dragOverIP !== peer.ip) setDragOverIP(peer.ip);
  }

  function handleCardDragLeave(e: DragEvent<HTMLDivElement>, peer: MeshPeer) {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    if (dragOverIP === peer.ip) setDragOverIP('');
  }

  function handleCardDrop(e: DragEvent<HTMLDivElement>, peer: MeshPeer) {
    e.preventDefault();
    setDragOverIP('');
    if (!canSendFiles(peer)) return;
    const items = e.dataTransfer.items;
    if (items && items.length > 0) {
      for (let i = 0; i < items.length; i++) {
        const entry = (items[i] as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory?: boolean } | null }).webkitGetAsEntry?.();
        if (entry?.isDirectory) {
          onToast('暂不支持直接拖入文件夹，请压缩打包或选择单个/多个文件发送', true);
          return;
        }
      }
    }
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      void sendFilesToPeer(peer, e.dataTransfer.files);
    }
  }

  async function openPortModal() {
    setPortModalOpen(true);
    setDraftPorts(sharedPorts);
    await scanLocalPorts();
  }

  async function scanLocalPorts() {
    setScanningPorts(true);
    try {
      const res = await apiGet<{ detected?: MeshLocalPortCandidate[]; shared?: MeshSharedPort[] }>('/api/mesh/local-ports');
      setDetectedPorts(Array.isArray(res.detected) ? res.detected : []);
      if (Array.isArray(res.shared)) setDraftPorts(res.shared);
    } catch {
      // ignore
    } finally {
      setScanningPorts(false);
    }
  }

  function toggleDraftPort(cand: MeshLocalPortCandidate) {
    setDraftPorts((prev) => {
      if (prev.some((p) => p.port === cand.port)) {
        return prev.filter((p) => p.port !== cand.port);
      }
      return [...prev, { port: cand.port, label: cand.label, proto: cand.proto }].sort((a, b) => a.port - b.port);
    });
  }

  function addManualPort() {
    const portNum = parseInt(manualPort.trim(), 10);
    if (!isShareablePort(portNum)) {
      onToast('请输入 1024～65535 之间的端口号，或 22 / 80 / 443', true);
      return;
    }
    if (draftPorts.some((p) => p.port === portNum)) {
      onToast(`端口 :${portNum} 已在共享列表中`);
      return;
    }
    const lbl = manualLabel.trim() || `端口 ${portNum}`;
    setDraftPorts((prev) => [...prev, { port: portNum, label: lbl, proto: manualProto }].sort((a, b) => a.port - b.port));
    setManualPort('');
    setManualLabel('');
  }

  async function saveSharedPorts() {
    setSavingPorts(true);
    try {
      await apiPost('/api/mesh/shared-ports', { ports: draftPorts });
      onToast(`已保存本机共享端口（共 ${draftPorts.length} 个）`);
      setPortModalOpen(false);
      onRefresh();
    } catch (e) {
      onToast(e instanceof Error ? e.message : '保存失败', true);
    } finally {
      setSavingPorts(false);
    }
  }

  async function saveMeshSettings(patch: { terminal?: boolean; trustSelfHostedUser?: boolean }, okMsg: string) {
    setSavingSettings(true);
    try {
      await apiPost('/api/mesh/settings', patch);
      onToast(okMsg);
      onRefresh();
    } catch (e) {
      onToast(e instanceof Error ? e.message : '保存失败', true);
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleClickPeerPort(peer: MeshPeer, sp: MeshSharedPort, activeFwd?: MeshPortForwardInfo) {
    try {
      const res = await apiPost<{ forward?: MeshPortForwardInfo }>('/api/mesh/forward/start', {
        peerIP: peer.ip,
        peerName: peer.name || peer.ip,
        remotePort: sp.port,
        label: sp.label,
        proto: sp.proto || 'http',
        openBrowser: sp.proto !== 'tcp',
      });
      const fwd = res.forward || activeFwd;
      if (fwd) {
        if (fwd.proto === 'tcp') {
          onCopyText(`127.0.0.1:${fwd.localPort}`, `已映射并复制本地地址：127.0.0.1:${fwd.localPort}`);
        } else {
          onToast(`已映射至 http://127.0.0.1:${fwd.localPort} 并打开浏览器`);
        }
      }
      onRefresh();
    } catch (e) {
      onToast(e instanceof Error ? e.message : '启动端口映射失败', true);
    }
  }

  async function handleStopForward(id: string) {
    try {
      await apiPost('/api/mesh/forward/stop', { id });
      onToast('已断开本地端口映射');
      onRefresh();
    } catch (e) {
      onToast(e instanceof Error ? e.message : '断开失败', true);
    }
  }

  async function handleReveal(path = '') {
    try {
      await apiPost('/api/mesh/reveal', { path });
    } catch (e) {
      onToast(e instanceof Error ? e.message : '无法打开目录', true);
    }
  }

  async function handleCancelTransfer(id: string) {
    try {
      await apiPost('/api/mesh/transfer/cancel', { id });
      onRefresh();
    } catch {
      // ignore
    }
  }

  async function handleClearTransfers() {
    try {
      await apiPost('/api/mesh/transfer/clear', {});
      onRefresh();
    } catch {
      // ignore
    }
  }

  const hasActivity = transfers.length > 0 || forwards.length > 0;
  const hasFinishedTransfers = transfers.some((t) => t.status !== 'transferring');

  if (!isMeshAllowed(s.profiles)) {
    return (
      <FeatureSetup
        kind="mesh"
        state={s}
        switching={switchingProfile}
        onConfigure={onOpenSelfHostedMesh}
        onSwitchSmartRealm={onSwitchSmartRealm}
      />
    );
  }

  return (
    <section className="content">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          const target = uploadTargetRef.current;
          if (target && e.target.files && e.target.files.length > 0) {
            void sendFilesToPeer(target.peer, e.target.files, target.dest);
          }
        }}
      />

      {/* Band 1: Local Mesh Node + Shared Services Summary */}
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
                {usingCustomMesh ? (
                  <button
                    type="button"
                    className="pill pill-blue pill-click"
                    onClick={onOpenSelfHostedMesh}
                    data-tip={`${meshName}：${customMeshHost}，点击修改或清除`}
                  >
                    <span style={{ maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis' }}>{tailscale ? 'Tailscale' : `Headscale · ${customMeshHost}`}</span>
                  </button>
                ) : m.account ? (
                  <span className="pill pill-blue">@{m.account}</span>
                ) : null}
              </div>
              <div className="host-sub">{sub}</div>
            </div>
          </div>
          <div className="host-right">
            <button type="button" className={manualSetup ? 'btn btn-sm btn-primary' : 'btn btn-sm'} onClick={onOpenSelfHostedMesh}>
              配置组网
            </button>
            <span className="host-toggle-label">开启异地组网</span>
            <button
              type="button"
              className={`switch${meshOn ? ' on' : ''}${m.connecting && !m.awaitingApproval ? ' busy' : ''}`}
              disabled={!!m.connecting && !m.awaitingApproval}
              role="switch"
              aria-label="开启异地组网"
              aria-checked={meshOn}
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
                <div className="code-box-val selectable">
                  {m.selfIP || '分配中…'}
                </div>
                <div className="code-box-foot">
                  <span
                    style={{ cursor: 'help', borderBottom: '1px dotted var(--border-strong)' }}
                    data-tip={
                      '链路说明：\n• P2P 直连：设备间点对点直通（同局域网或公网 UDP 打洞成功），延迟最低、不限中继带宽。\n• 中继：设备无法直连时，由中继节点转发加密流量。'
                    }
                  >
                    {m.onlineCount || 0}/{m.totalCount || 0} 台在线
                    {p2pCnt > 0 ? ` · ${p2pCnt} 台 P2P 直连` : ''}
                  </span>
                </div>
              </div>

              <div className="code-box">
                <div className="code-box-head">
                  <span>本机共享端口</span>
                  <button type="button" className="link-btn" onClick={openPortModal}>
                    管理
                  </button>
                </div>
                <div className="code-box-val" style={{ fontSize: 17, letterSpacing: 0 }}>
                  {sharedPorts.length > 0 ? `已共享 ${sharedPorts.length} 个服务` : '未共享本地端口'}
                </div>
                <div className="code-box-foot">
                  <span>
                    {sharedPorts.length > 0
                      ? sharedPorts.slice(0, 3).map((p) => `:${p.port}`).join(' · ') + (sharedPorts.length > 3 ? ` 等` : '')
                      : '将本机服务共享给专网设备'}
                  </span>
                </div>
              </div>

              <div className="code-box">
                <div className="code-box-head">
                  <span>隔空直传收件箱</span>
                  <div style={{ display: 'flex', gap: 10 }}>
                    <button type="button" className="link-btn" onClick={openDropDirModal}>
                      修改目录
                    </button>
                    <button type="button" className="link-btn" onClick={() => void handleReveal(m.dropDir || '')}>
                      打开
                    </button>
                  </div>
                </div>
                <div className="code-box-val" style={{ fontSize: 17, letterSpacing: 0 }} title={m.dropDir || ''}>
                  {formatShortDir(m.dropDir)}
                </div>
                <div className="code-box-foot">
                  <span>接收其他灵域设备发来的文件</span>
                </div>
              </div>
            </div>
            <div className="switch-row">
              <div className="switch-meta">
                <span className="switch-name">允许受信任的设备免密打开本机终端</span>
                <span className="switch-desc">
                  {usingCustomMesh ? '对方须通过身份验证。' : '对方须通过设备签名证明属于同一账号。'}
                  关闭后会立即断开正在使用的终端。
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={!m.terminalDisabled}
                aria-label="允许受信任的设备免密打开本机终端"
                className={`switch${m.terminalDisabled ? '' : ' on'}`}
                disabled={savingSettings}
                onClick={() =>
                  void saveMeshSettings(
                    { terminal: !!m.terminalDisabled },
                    m.terminalDisabled ? '已允许受信任的设备打开本机终端' : '已关闭本机免密终端',
                  )
                }
              />
            </div>
            {usingCustomMesh ? (
              <div className="switch-row">
                <div className="switch-meta">
                  <span className="switch-name">信任组网内同一用户</span>
                  <span className="switch-desc">
                    仅当该组网用户下的设备都属于你时开启。这些设备将能向本机发送文件，若已允许免密终端，还可操作本机终端。
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={!!m.trustSelfHostedUser}
                  aria-label="信任组网内同一用户"
                  className={`switch${m.trustSelfHostedUser ? ' on' : ''}`}
                  disabled={savingSettings}
                  onClick={() =>
                    void saveMeshSettings(
                      { trustSelfHostedUser: !m.trustSelfHostedUser },
                      m.trustSelfHostedUser ? '已停止信任组网内同一用户' : '已信任组网内同一用户',
                    )
                  }
                />
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Band 2: Mesh Peers Grid */}
      <div className="sec-head">
        <div className="sec-title">
          <span>组网设备</span>
          <span className="sec-count">
            {!m.running ? (m.awaitingApproval ? '待审批' : m.connecting ? '连接中…' : '') : !peers.length ? '0 台对端设备' : `${onlinePeers.length} 台在线 · 共 ${peers.length} 台`}
          </span>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          {m.running && onlinePeers.length > 0 ? (
            <button
              type="button"
              className="btn btn-sm"
              disabled={pingingKey !== ''}
              onClick={() => void handlePing('')}
            >
              {pingingKey === '__all__' ? '测通中…' : '全部测通'}
            </button>
          ) : null}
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
          <div className="empty-title">
            {m.awaitingApproval ? '请管理员批准这台设备' : m.connecting ? `正在连接${meshName}…` : meshOn ? `${meshName}未连接` : `开启${meshName}`}
          </div>
          <div className="empty-sub">
            {m.awaitingApproval
              ? (tailscale ? '请在 Tailscale 管理台的 Machines 中找到这台设备并批准。' : '请在组网管理后台批准这台设备。')
              : meshOn && !m.connecting && m.lastError
                ? m.lastError
                : usingCustomMesh
                  ? joinHint
                  : manualSetup
                    ? '如果服务器支持自动签发密钥，可以直接连接账号组网。'
                    : '在其他设备上登录同一账号并开启组网，连接后即可查看专网 IP。'}
          </div>
          {!m.connecting && (
            <button type="button" className={manualSetup ? 'btn' : 'btn btn-primary'} onClick={() => onSetMeshMode('builtin')}>
              {meshOn ? '重新连接' : `开启${meshName}`}
            </button>
          )}
        </div>
      ) : !peers.length ? (
        <div className="empty-card">
          <div className="empty-title">当前专网内暂无其他设备</div>
          <div className="empty-sub">
            {usingCustomMesh
              ? joinHint
              : '在另一台设备上登录同一账号并开启组网，连接后刷新列表。'}
          </div>
          <button type="button" className="btn btn-primary" onClick={onRefresh}>
            刷新设备列表
          </button>
        </div>
      ) : (
        <div className="device-grid">
          {sortedPeers.map((p) => {
            const ipStr = p.ip || '';
            const peerPorts = p.sharedPorts || [];
            const canSend = canSendFiles(p);
            const canOpen = canOpenTerminal(p);
            const isDraggingHere = canSend && dragOverIP === ipStr;
            const isPinging = pingingKey === ipStr || pingingKey === '__all__';
            const isP2P = (p.linkType || '').includes('直连');
            const isRelay = (p.linkType || '').includes('中继');
            const linkType = p.linkType === '国内中继' ? '中继' : p.linkType || '在线';
            const linkLabel = `${linkType}${p.latencyMs && p.latencyMs > 0 ? ` · ${p.latencyMs} ms` : ''}`;
            const linkTip = isP2P
              ? '设备间通过加密隧道直接传输。点击重新测通并刷新共享端口。'
              : isRelay
                ? '设备间暂未建立直连，中继节点正在转发加密流量。点击重新测通并刷新共享端口。'
                : '点击测通并刷新共享端口。';

            return (
              <div
                key={p.deviceId || ipStr || p.name}
                className={`device-card mesh-peer-card ${p.online ? 'ready' : 'offline'}${isDraggingHere ? ' drag-over' : ''}`}
                onDragOver={(e) => handleCardDragOver(e, p)}
                onDragLeave={(e) => handleCardDragLeave(e, p)}
                onDrop={(e) => handleCardDrop(e, p)}
              >
                {isDraggingHere ? (
                  <div className="mesh-drop-overlay">
                    <span>松开即可加密直传至「{p.name || ipStr}」</span>
                  </div>
                ) : null}

                <div className="device-top">
                  <div className="device-avatar">
                    <OsIcon os={p.os} />
                  </div>
                  <div className="device-info">
                    <div className="device-name">{p.name || ipStr}</div>
                    <div className="device-meta">
                      <span>{friendlyOS(p.os)}</span>
                      {ipStr ? (
                        <>
                          <span>·</span>
                          <button
                            type="button"
                            className="mesh-ip-copy"
                            data-tip="点击复制该设备的专网 IP"
                            onClick={() => onCopyText(ipStr, `已复制专网 IP：${ipStr}`)}
                          >
                            {ipStr}
                          </button>
                        </>
                      ) : null}
                    </div>
                  </div>
                  {p.online && ipStr ? (
                    <button
                      type="button"
                      className={`mesh-ping-pill${isP2P ? ' p2p' : ''}`}
                      disabled={isPinging}
                      data-tip={linkTip}
                      onClick={() => void handlePing(ipStr)}
                    >
                      <span className="dot-sm on" />
                      <span>{isPinging ? '测通中…' : linkLabel}</span>
                    </button>
                  ) : (
                    <span className="pill pill-gray">离线</span>
                  )}
                </div>

                {/* Middle: Peer's Shared Services (or subtle drag-drop hint) */}
                {p.online ? (
                  <div className="mesh-svc-area">
                    {peerPorts.length > 0 ? (
                      <div className="mesh-svc-row">
                        {peerPorts.map((sp) => {
                          const fwdKey = `${ipStr}:${sp.port}`;
                          const activeFwd = forwards.find((f) => f.id === fwdKey);
                          return (
                            <span key={sp.port} className={`mesh-svc-pill${activeFwd ? ' active' : ''}`}>
                              <button
                                type="button"
                                className="mesh-svc-main"
                                title={
                                  activeFwd
                                    ? `已映射至 localhost:${activeFwd.localPort}，点击再次打开`
                                    : `一键映射 ${p.name}:${sp.port} 到本机 localhost`
                                }
                                onClick={() => void handleClickPeerPort(p, sp, activeFwd)}
                              >
                                <span className={`dot-sm${activeFwd ? ' on' : ''}`} />
                                <span>{sp.label}</span>
                                <em>:{activeFwd ? activeFwd.localPort : sp.port}</em>
                              </button>
                              {activeFwd ? (
                                <button
                                  type="button"
                                  className="mesh-svc-close"
                                  title="断开该端口映射"
                                  onClick={() => void handleStopForward(activeFwd.id)}
                                >
                                  ×
                                </button>
                              ) : null}
                            </span>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="mesh-svc-empty">
                        {canSend ? '拖入文件即可发送到对端收件箱' : canOpen ? '对端暂无共享端口' : '未检测到灵域服务'}
                      </div>
                    )}
                  </div>
                ) : null}

                {/* Footer: Clean 2-action bar (Send File + Terminal) */}
                <div className="device-foot">
                  <span className="mesh-foot-hint">
                    {!p.online ? '设备离线' : canOpen
                      ? `终端就绪${p.osUser ? ` · ${p.osUser}` : ''}`
                      : canSend ? '可接收文件' : peerPorts.length ? '可访问共享服务' : '点击右上角链路状态重新检测'}
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    {canSend && (
                      <button type="button" className="btn btn-sm" onClick={() => openSendModal(p)}>
                        传文件
                      </button>
                    )}
                    {canOpen && (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={termBusyIP === ipStr}
                        onClick={() => void handleOpenTerminal(p)}
                      >
                        {termBusyIP === ipStr ? '连接中…' : '终端 >_'}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Band 3: Collapsible Activity Strip (only renders when transfers or active port forwards exist) */}
      {hasActivity ? (
        <div className="mesh-activity-card">
          <div className="mesh-activity-head">
            <span>活动传输与端口映射</span>
            {hasFinishedTransfers ? (
              <button type="button" className="link-btn" onClick={() => void handleClearTransfers()}>
                清空已完成记录
              </button>
            ) : null}
          </div>

          {forwards.map((f) => (
            <div key={f.id} className="mesh-activity-row">
              <div className="mesh-activity-info">
                <span className="pill pill-green">映射中</span>
                <strong className="mesh-activity-title">
                  localhost:{f.localPort} → {f.peerName}:{f.remotePort}
                </strong>
                <span className="mesh-activity-sub">{f.label}</span>
              </div>
              <div className="mesh-activity-actions">
                {f.proto !== 'tcp' ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() =>
                      void handleClickPeerPort(
                        { name: f.peerName, ip: f.peerIP, os: '', online: true, self: false },
                        { port: f.remotePort, label: f.label, proto: f.proto },
                        f,
                      )
                    }
                  >
                    打开
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => onCopyText(`127.0.0.1:${f.localPort}`, `已复制 127.0.0.1:${f.localPort}`)}
                  >
                    复制地址
                  </button>
                )}
                <button type="button" className="btn btn-sm" onClick={() => void handleStopForward(f.id)}>
                  断开
                </button>
              </div>
            </div>
          ))}

          {transfers.map((tr) => {
            const pct =
              tr.bytesTotal > 0 ? Math.min(100, Math.round((tr.bytesDone / tr.bytesTotal) * 100)) : tr.status === 'done' ? 100 : 0;
            const dirLabel = tr.direction === 'in' ? `来自 ${tr.peerName}` : `发往 ${tr.peerName}`;
            return (
              <div key={tr.id} className="mesh-activity-row">
                <div className="mesh-activity-info">
                  <span
                    className={`pill ${
                      tr.status === 'done'
                        ? 'pill-green'
                        : tr.status === 'transferring'
                          ? 'pill-blue'
                          : 'pill-red'
                    }`}
                  >
                    {tr.status === 'done'
                      ? tr.direction === 'in'
                        ? '已收到'
                        : '已送达'
                      : tr.status === 'transferring'
                        ? `${pct}%`
                        : tr.status === 'canceled'
                          ? '已取消'
                          : '失败'}
                  </span>
                  <strong className="mesh-activity-title" title={tr.fileName}>
                    {tr.fileName}
                  </strong>
                  <span className="mesh-activity-sub" title={tr.savedPath || ''}>
                    {dirLabel} · {fmtBytes(tr.bytesDone)}
                    {tr.status === 'transferring' && tr.speedBps > 0 ? ` · ${fmtRate(tr.speedBps)}` : ''}
                    {tr.status === 'done' && tr.savedPath ? ` · ${formatShortDir(tr.savedPath, true)}` : ''}
                    {tr.error ? ` · ${tr.error}` : ''}
                  </span>
                </div>
                <div className="mesh-activity-actions">
                  {tr.status === 'transferring' ? (
                    <button type="button" className="btn btn-sm" onClick={() => void handleCancelTransfer(tr.id)}>
                      取消
                    </button>
                  ) : tr.status === 'done' && tr.direction === 'in' && tr.savedPath ? (
                    <button type="button" className="btn btn-sm" onClick={() => void handleReveal(tr.savedPath || '')}>
                      打开位置
                    </button>
                  ) : null}
                </div>
                {tr.status === 'transferring' ? (
                  <div className="mesh-progress">
                    <i style={{ width: `${Math.max(4, pct)}%` }} />
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {/* Share Local Ports Modal */}
      <div
        className={`modal-backdrop${portModalOpen ? ' open' : ''}`}
        onClick={(e) => {
          if (e.target === e.currentTarget) setPortModalOpen(false);
        }}
      >
        <div className="modal" style={{ maxWidth: 480 }}>
          <div className="modal-head">
            <h3>管理本机共享端口</h3>
            <button type="button" className="modal-close" onClick={() => setPortModalOpen(false)}>
              ×
            </button>
          </div>
          <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div style={{ fontSize: 12.5, color: 'var(--text-2)', lineHeight: 1.55 }}>
              勾选或添加本机 <code>localhost</code> 服务端口，专网内可访问本机的设备就能映射这些服务。请只共享你希望其他设备访问的端口。
            </div>

            <div>
              <div className="mesh-modal-sec">
                <span>自动发现的本地服务</span>
                <button type="button" className="link-btn" disabled={scanningPorts} onClick={() => void scanLocalPorts()}>
                  {scanningPorts ? '扫描中…' : '重新扫描'}
                </button>
              </div>
              {detectedPorts.length > 0 ? (
                <div className="mesh-detect-list">
                  {detectedPorts.map((c) => {
                    const checked = draftPorts.some((p) => p.port === c.port);
                    return (
                      <button
                        key={c.port}
                        type="button"
                        className={`mesh-detect-chip${checked ? ' on' : ''}`}
                        onClick={() => toggleDraftPort(c)}
                      >
                        <span>{checked ? '✓' : '+'}</span>
                        <strong>:{c.port}</strong>
                        <span>{c.label}</span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="mesh-svc-empty" style={{ padding: '6px 0' }}>
                  {scanningPorts ? '正在扫描常用本地开发与 AI 端口…' : '未探测到常用运行中端口，可在下方手动添加'}
                </div>
              )}
            </div>

            <div>
              <div className="mesh-modal-sec">
                <span>手动添加端口</span>
              </div>
              <div className="mesh-manual-row">
                <input
                  type="number"
                  min={22}
                  max={65535}
                  placeholder="端口 (如 3000)"
                  value={manualPort}
                  onChange={(e) => setManualPort(e.target.value)}
                  className="mesh-input"
                  style={{ width: 124 }}
                />
                <input
                  type="text"
                  placeholder="服务名称 (如 Web)"
                  value={manualLabel}
                  onChange={(e) => setManualLabel(e.target.value)}
                  className="mesh-input"
                  style={{ flex: 1 }}
                />
                <CustomSelect
                  value={manualProto}
                  onChange={(val) => setManualProto(val === 'tcp' ? 'tcp' : 'http')}
                  ariaLabel="选择共享端口协议"
                  style={{ width: 82 }}
                  align="right"
                  options={[
                    { value: 'http', label: 'HTTP' },
                    { value: 'tcp', label: 'TCP' },
                  ]}
                />
                <button type="button" className="btn btn-sm" onClick={addManualPort}>
                  添加
                </button>
              </div>
            </div>

            <div>
              <div className="mesh-modal-sec">
                <span>已选共享端口（{draftPorts.length}）</span>
              </div>
              {draftPorts.length > 0 ? (
                <div className="mesh-shared-list">
                  {draftPorts.map((sp) => (
                    <div key={sp.port} className="mesh-shared-item">
                      <span>
                        <strong>:{sp.port}</strong> · {sp.label}{' '}
                        <em style={{ fontStyle: 'normal', opacity: 0.65, fontSize: 11 }}>({sp.proto.toUpperCase()})</em>
                      </span>
                      <button
                        type="button"
                        className="link-btn"
                        style={{ color: 'var(--red)' }}
                        onClick={() => setDraftPorts((prev) => prev.filter((x) => x.port !== sp.port))}
                      >
                        移除
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="mesh-svc-empty">暂未共享任何端口</div>
              )}
            </div>
          </div>
          <div className="modal-foot">
            <button type="button" className="btn" onClick={() => setPortModalOpen(false)}>
              取消
            </button>
            <button type="button" className="btn btn-primary" disabled={savingPorts} onClick={() => void saveSharedPorts()}>
              {savingPorts ? '保存中…' : '保存生效'}
            </button>
          </div>
        </div>
      </div>

      {/* Send File Target Path Modal */}
      <div
        className={`modal-backdrop${sendModalPeer ? ' open' : ''}`}
        onClick={(e) => {
          if (e.target === e.currentTarget) setSendModalPeer(null);
        }}
      >
        <div className="modal" style={{ maxWidth: 440 }}>
          <div className="modal-head">
            <h3>发送文件到「{sendModalPeer?.name || sendModalPeer?.ip || ''}」</h3>
            <button type="button" className="modal-close" onClick={() => setSendModalPeer(null)}>
              ×
            </button>
          </div>
          <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 12.5, color: 'var(--text-2)', lineHeight: 1.5 }}>
              选择文件在目标电脑上的保存位置（也可直接把文件拖到设备卡片上，快速投递到对方默认收件箱）：
            </div>
            <div className="mesh-detect-list">
              {(
                [
                  { id: 'default', label: '对方默认收件箱' },
                  { id: 'desktop', label: '桌面 (Desktop)' },
                  { id: 'downloads', label: '下载 (Downloads)' },
                  { id: 'custom', label: '指定子文件夹' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`mesh-detect-chip${sendDestPreset === opt.id ? ' on' : ''}`}
                  onClick={() => setSendDestPreset(opt.id)}
                >
                  <span>{sendDestPreset === opt.id ? '✓' : '○'}</span>
                  <span>{opt.label}</span>
                </button>
              ))}
            </div>
            {sendDestPreset === 'custom' ? (
              <div>
                <input
                  type="text"
                  className="mesh-input"
                  style={{ width: '100%' }}
                  placeholder={
                    (sendModalPeer?.os || '').toLowerCase().includes('win')
                      ? '例如：~\\Desktop\\work 或 ~\\Downloads\\资料'
                      : '例如：~/Desktop/work 或 ~/Downloads/资料'
                  }
                  value={sendDestCustom}
                  onChange={(e) => setSendDestCustom(e.target.value)}
                />
                <div style={{ fontSize: 11.5, color: 'var(--text-3)', marginTop: 6 }}>
                  <code>~</code> 代表对方用户主目录。只能选对方的收件箱、桌面、下载及其子文件夹，不存在会自动创建。
                </div>
              </div>
            ) : null}
          </div>
          <div className="modal-foot">
            <button type="button" className="btn" onClick={() => setSendModalPeer(null)}>
              取消
            </button>
            <button type="button" className="btn btn-primary" onClick={confirmSendPickFiles}>
              选择文件并发送
            </button>
          </div>
        </div>
      </div>

      {/* Configure Local Default Drop Dir Modal */}
      <div
        className={`modal-backdrop${dropDirModalOpen ? ' open' : ''}`}
        onClick={(e) => {
          if (e.target === e.currentTarget && !savingDropDir) setDropDirModalOpen(false);
        }}
      >
        <div className="modal" style={{ maxWidth: 440 }}>
          <div className="modal-head">
            <h3>设置本机隔空直传默认收件箱</h3>
            <button type="button" className="modal-close" disabled={savingDropDir} onClick={() => setDropDirModalOpen(false)}>
              ×
            </button>
          </div>
          <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 12.5, color: 'var(--text-2)', lineHeight: 1.5 }}>
              其他设备未单独指定路径（或直接拖入卡片）时，文件将默认保存到此目录：
            </div>
            <div className="mesh-detect-list">
              {(
                [
                  { val: '~/Downloads/SmartRealm', label: '默认 ~/Downloads/SmartRealm' },
                  { val: '~/Desktop', label: '桌面 ~/Desktop' },
                  { val: '~/Downloads', label: '下载 ~/Downloads' },
                ] as const
              ).map((p) => (
                <button
                  key={p.val}
                  type="button"
                  className={`mesh-detect-chip${formatShortDir(dropDirDraft) === p.val ? ' on' : ''}`}
                  onClick={() => setDropDirDraft(p.val)}
                >
                  <span>{p.label}</span>
                </button>
              ))}
            </div>
            <input
              type="text"
              className="mesh-input"
              style={{ width: '100%' }}
              placeholder="输入绝对路径或 ~/路径（留空恢复默认）"
              value={dropDirDraft}
              onChange={(e) => setDropDirDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !savingDropDir) void saveDropDir();
                if (e.key === 'Escape' && !savingDropDir) setDropDirModalOpen(false);
              }}
            />
          </div>
          <div className="modal-foot">
            <button type="button" className="btn" disabled={savingDropDir} onClick={() => void saveDropDir('')}>
              恢复默认
            </button>
            <button type="button" className="btn" disabled={savingDropDir} onClick={() => setDropDirModalOpen(false)}>
              取消
            </button>
            <button type="button" className="btn btn-primary" disabled={savingDropDir} onClick={() => void saveDropDir()}>
              {savingDropDir ? '保存中…' : '保存生效'}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
