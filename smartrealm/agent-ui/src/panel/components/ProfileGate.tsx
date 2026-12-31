import { useRef, useState } from 'react';
import { apiPost } from '../../shared/api';
import type { AgentState, PanelTab } from '../../shared/types';
import { isTailscale, accountStatus, isProtectionAllowed, isRemoteAllowed, isMeshAllowed, remoteStatus, shortHostOfURL } from '../../shared/serviceStatus';
import { DeploymentGuide } from './DeploymentGuide';

export function AccountActions({ state, onSignIn }: {
  state: AgentState;
  onSignIn: (mode: 'default' | 'self') => void;
}) {
  return (
    <>
      <button type="button" className="btn btn-sm" onClick={() => onSignIn('self')}>连接自建服务器</button>
      {state.defaultLoginAvailable ? (
        <button type="button" className="btn btn-sm" onClick={() => onSignIn('default')}>登录灵域账号</button>
      ) : null}
    </>
  );
}

const features = {
  nodes: { title: '网络代理', icon: 'M3 12h18M12 3a9 9 0 1 0 .01 0M12 3c-5 4-5 14 0 18 5-4 5-14 0-18' },
  security: { title: '出口保护', icon: 'M12 3 4 6v5q0 6 8 10 8-4 8-10V6zM9 12l2 2 4-5' },
  remote: { title: '远程控制', icon: 'M5 4h14q2 0 2 2v9q0 2-2 2H5q-2 0-2-2V6q0-2 2-2M12 17v3m-4 0h8' },
  mesh: { title: '异地组网', icon: 'M5 4a3 3 0 1 0 .01 0M19 4a3 3 0 1 0 .01 0M12 15a3 3 0 1 0 .01 0M8 7h8M7 10l3 5M17 10l-3 5' },
};

function FeatureIcon({ kind }: { kind: keyof typeof features }) {
  return (
    <span className="setup-icon">
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d={features[kind].icon} />
      </svg>
    </span>
  );
}

interface SetupProps {
  state: AgentState;
  switching?: boolean;
  onSwitchSmartRealm: () => void;
}

function AccountAlternative({ state, switching, onSwitchSmartRealm }: SetupProps) {
  const p = state.profiles;
  if (!p || (p.localOnly ? !state.defaultLoginAvailable : p.activeKind !== 'custom' || !p.smartRealmReady)) return null;
  return (
    <button type="button" className="btn btn-sm" onClick={onSwitchSmartRealm} disabled={switching}>
      {p.localOnly ? '登录灵域账号' : switching ? '正在切换…' : '切换到账号订阅'}
    </button>
  );
}

export function FeatureSetup({ kind, onConfigure, ...account }: SetupProps & {
  kind: 'remote' | 'mesh';
  onConfigure: () => void;
}) {
  const remote = kind === 'remote';
  return (
    <section className="content">
      <div className="card feature-setup">
        <FeatureIcon kind={kind} />
        <h2>{remote ? '用自己的中转连接两台电脑' : '让不同网络下的设备互访'}</h2>
        <p>{remote
          ? '两端填入同一个中转地址和密钥，在对方电脑上开启被控，再用设备 ID 和验证码连接。无需先组网。'
          : '选 Tailscale，无需部署服务器；已有自建控制端，选 Headscale。灵域会作为独立设备加入。只需系统网络互通时，也可以直接使用 Tailscale 客户端。'}</p>
        <div className="setup-actions">
          <button type="button" className="btn btn-primary" onClick={onConfigure}>{remote ? '配置中转' : '配置组网'}</button>
          <AccountAlternative {...account} />
          <DeploymentGuide initial={kind} />
        </div>
      </div>
    </section>
  );
}

interface SetupOverviewProps extends SetupProps {
  onImport: () => void;
  onSignIn: (mode: 'default' | 'self') => void;
  onSelectTab: (tab: PanelTab) => void;
  onOpenSelfHostedRemote: () => void;
  onOpenSelfHostedMesh: () => void;
}

export function SetupOverview({ onImport, onSignIn, onSelectTab, onOpenSelfHostedRemote, onOpenSelfHostedMesh, ...account }: SetupOverviewProps) {
  const s = account.state;
  const p = s.profiles;
  if (!p) return null;
  const active = p.activeKind === 'custom';
  const saved = p.profiles?.some((it) => it.kind === 'custom');
  const protectedExit = isProtectionAllowed(p);
  const needsAccountProfile = !p.localOnly && !active;
  const remote = isRemoteAllowed(p);
  const mesh = isMeshAllowed(p);
  const network = active ? p.activeName : saved ? '选择已保存的订阅' : '导入 Clash / Mihomo 订阅链接或配置文件，也可以手动添加节点';
  const rows = [
    { kind: 'nodes', detail: network, action: active ? '管理节点' : saved ? '选择订阅' : '导入订阅',
      click: active || saved ? () => onSelectTab('nodes') : onImport, ready: active },
    { kind: 'security', detail: protectedExit ? `固定出口 · ${p.localExit?.node || '已设置'}`
      : active ? '选择一个节点作为固定出口，设置分流和断线保护'
      : needsAccountProfile ? '使用账号订阅，或导入自己的订阅后选择固定出口' : '可先编写分流规则，启用订阅后再选择固定出口',
      action: protectedExit ? '查看保护' : active ? '设置出口' : needsAccountProfile ? '查看订阅' : '编辑规则',
      click: () => onSelectTab(needsAccountProfile ? 'nodes' : 'security'), ready: protectedExit },
    { kind: 'remote', detail: remote
      ? `${shortHostOfURL(p.customRemoteRelayUrl) || '中转已配置'} · ${remoteStatus(s.remote, s.remoteSecurity?.active)}`
      : '两端使用同一个远程中转，通过设备 ID 连接',
      action: remote ? '进入远程' : '配置中转', click: remote ? () => onSelectTab('remote') : onOpenSelfHostedRemote, ready: remote },
    { kind: 'mesh', detail: mesh
      ? `${isTailscale(p.customMeshControlUrl) ? 'Tailscale' : shortHostOfURL(p.customMeshControlUrl) || '组网已配置'} · ${s.mesh?.selfIP && s.mesh.running ? s.mesh.selfIP : s.mesh?.state || (s.mesh?.connecting ? '连接中' : '未连接')}`
      : '使用 Tailscale 托管，或连接自建 Headscale',
      action: mesh ? '查看组网' : '配置组网', click: mesh ? () => onSelectTab('mesh') : onOpenSelfHostedMesh, ready: mesh },
  ] as const;
  return (
    <div className={`card setup-overview${active ? " compact" : ""}`}>
      <div className="setup-head">
        <h2>{p.localOnly ? '本地模式' : p.selfHosted ? '自建服务器' : '灵域账号'}</h2>
        <span>{p.localOnly ? (active ? '订阅与服务' : '无需登录，按需配置以下功能') : accountStatus(p)}</span>
      </div>
      {rows.map(({ kind, detail, action, click, ready }) => (
        <div className={`setup-row${ready ? ' configured' : ''}`} key={kind}>
          <FeatureIcon kind={kind} />
          <div><strong>{features[kind].title}</strong><p title={detail}>{detail}</p></div>
          <button type="button" className={`btn btn-sm${kind === 'nodes' && !active ? ' btn-primary' : ''}`} onClick={click}>{action}</button>
        </div>
      ))}
      <div className="setup-actions">
        {p.localOnly ? <AccountActions state={s} onSignIn={onSignIn} /> : <AccountAlternative {...account} />}
        <DeploymentGuide />
      </div>
    </div>
  );
}

interface ImportProfileModalProps {
  open: boolean;
  onClose: () => void;
  onImported: () => void;
  onToast: (msg: string, isErr?: boolean) => void;
}

export function ImportProfileModal({ open, onClose, onImported, onToast }: ImportProfileModalProps) {
  const [mode, setMode] = useState<'url' | 'yaml'>('url');
  const [name, setName] = useState('');
  const [subUrl, setSubUrl] = useState('');
  const [rawYaml, setRawYaml] = useState('');
  const [activate, setActivate] = useState(true);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  if (!open) return null;

  const handleFilePick = (file: File | null) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : '';
      setRawYaml(text);
      if (!name.trim()) {
        setName(file.name.replace(/\.(ya?ml|txt)$/i, ''));
      }
      setMode('yaml');
    };
    reader.readAsText(file);
  };

  const handleSubmit = async () => {
    if (mode === 'url' && !subUrl.trim()) {
      onToast('请输入外部 Clash / Mihomo 订阅链接', true);
      return;
    }
    if (mode === 'yaml' && !rawYaml.trim()) {
      onToast('请粘贴或选择外部 YAML 配置文件', true);
      return;
    }
    setBusy(true);
    try {
      const res = await apiPost<{ ok: boolean; error?: string; profile?: { name: string; nodeCount?: number } }>(
        '/api/profiles/import',
        {
          name: name.trim(),
          url: mode === 'url' ? subUrl.trim() : '',
          yaml: mode === 'yaml' ? rawYaml : '',
          activate,
        },
      );
      if (!res.ok) {
        onToast(res.error || '导入外部订阅失败', true);
        return;
      }
      const pName = res.profile?.name || name.trim() || '外部订阅';
      onToast(
        activate
          ? `已导入并切换到「${pName}」`
          : `已导入外部订阅「${pName}」`,
      );
      setName('');
      setSubUrl('');
      setRawYaml('');
      onImported();
      onClose();
    } catch (e) {
      onToast(e instanceof Error ? e.message : '导入外部订阅失败', true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop open" onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="modal prof-import-modal">
        <div className="modal-head">
          <div>
            <div className="modal-title">导入订阅</div>
            <div className="modal-sub">支持 Clash / Mihomo 订阅链接、YAML 文件或粘贴配置内容。</div>
          </div>
          <button type="button" className="modal-close" onClick={onClose} disabled={busy} aria-label="关闭">
            ×
          </button>
        </div>

        <div className="seg-tabs" style={{ alignSelf: 'flex-start' }}>
          <button type="button" className={`seg-btn${mode === 'url' ? ' active' : ''}`} onClick={() => setMode('url')}>
            订阅链接 (URL)
          </button>
          <button type="button" className={`seg-btn${mode === 'yaml' ? ' active' : ''}`} onClick={() => setMode('yaml')}>
            粘贴 / 选择 YAML
          </button>
        </div>

        <div className="prof-form">
          <label className="prof-field">
            <span>订阅名称（可选）</span>
            <input
              type="text"
              className="field-input"
              placeholder="例如：自建机场 / 备用线路（留空自动取域名）"
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={busy}
            />
          </label>

          {mode === 'url' ? (
            <label className="prof-field">
              <span>Clash / Mihomo 订阅链接</span>
              <input
                type="url"
                className="field-input"
                placeholder="https://example.com/clash/subscription.yaml"
                value={subUrl}
                onChange={(e) => setSubUrl(e.target.value)}
                disabled={busy}
              />
            </label>
          ) : (
            <div className="prof-field">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span>YAML 配置内容</span>
                <button type="button" className="btn btn-sm" onClick={() => fileRef.current?.click()} disabled={busy}>
                  从本地文件读取…
                </button>
                <input
                  ref={fileRef}
                  type="file"
                  accept=".yaml,.yml,.txt"
                  style={{ display: 'none' }}
                  onChange={(e) => handleFilePick(e.target.files?.[0] || null)}
                />
              </div>
              <textarea
                className="field-input prof-yaml-area"
                rows={7}
                placeholder="粘贴完整的 Clash / Mihomo YAML（需包含 proxies: 或 proxy-providers:）…"
                value={rawYaml}
                onChange={(e) => setRawYaml(e.target.value)}
                disabled={busy}
              />
            </div>
          )}

          <label className="prof-check-row">
            <input
              type="checkbox"
              checked={activate}
              onChange={(e) => setActivate(e.target.checked)}
              disabled={busy}
            />
            <span>导入后立即使用</span>
          </label>

          <div className="prof-import-notice">
            订阅保存在本机。使用此订阅时，可在「安全」设置固定出口和分流规则。远程和组网使用你自己配置的服务器。
          </div>
        </div>

        <div className="modal-foot">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void handleSubmit()} disabled={busy}>
            {busy ? '正在导入…' : activate ? '导入并使用' : '仅保存订阅'}
          </button>
        </div>
      </div>
    </div>
  );
}
