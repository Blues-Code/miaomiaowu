import { useRef, useState } from 'react';
import { apiPost } from '../../shared/api';
import type { ProfilesSnapshot } from '../../shared/types';

export const LOCAL_AVAILABLE_FEATURES = [
  { title: '本地代理接管', desc: '内置 Mihomo 引擎、系统代理、TUN 虚拟网卡与局域网共享均可正常使用' },
  { title: '原样运行外部配置', desc: '零规则注入、零出口熔断拦截、零改写对方代理分组与分流规则' },
  { title: '节点与分组切换测速', desc: '自由切换外部订阅代理分组与节点，纯本机延迟测速' },
  { title: '多订阅本地管理', desc: '支持导入多个外部 Clash/Mihomo 订阅，随时更新、切换或删除' },
  { title: '本机实时速率监控', desc: '实时上下行速率与连接状态仅在本机展示，绝不上报云端' },
] as const;

export const SMARTREALM_LOCKED_FEATURES = [
  { title: '安全加固与固定家宽', desc: '固定住宅 IP 熔断、SSFP 抗指纹、双轨智能分流、Claude 强锁与 IPPure 体检' },
  { title: '异地组网（100.64 专网）', desc: '依托灵域 Headscale 与国内 DERP 中继服务器，非灵域订阅已自动断开停用' },
  { title: '远程控制（被控 / 发起远控）', desc: '依托灵域公网信令与国内 443 加密中继带宽，非灵域订阅已自动停用' },
  { title: '云端同步与分析上报', desc: '已彻底暂停节点、流量、体检快照与审计事件上报，零占用灵域资源' },
] as const;

export function isServicesAllowed(profiles?: ProfilesSnapshot): boolean {
  if (!profiles) return true;
  if (typeof profiles.servicesAllowed === 'boolean') return profiles.servicesAllowed;
  return profiles.activeKind !== 'custom';
}

interface CapabilityMatrixProps {
  profiles?: ProfilesSnapshot;
  switching?: boolean;
  onSwitchSmartRealm: () => void;
  onManageProfiles: () => void;
}

export function SubscriptionCapabilityMatrix({
  profiles,
  switching,
  onSwitchSmartRealm,
  onManageProfiles,
}: CapabilityMatrixProps) {
  const isCustom = profiles?.activeKind === 'custom';
  const activeName = profiles?.activeName || '外部自定义订阅';
  const srReady = !!profiles?.smartRealmReady;

  return (
    <div className="card prof-cap-card">
      <div className="prof-cap-head">
        <div className="prof-cap-title-wrap">
          <span className={`pill ${isCustom ? 'pill-amber' : 'pill-gray'}`}>
            <span className="pill-dot" />
            {isCustom ? `外部订阅 · ${activeName}` : '账号暂未分配灵域订阅'}
          </span>
          <div className="prof-cap-sub">
            {isCustom
              ? '当前处于「非灵域管控 · 纯本地代理模式」：完全按外部订阅原样运行，不注入灵域规则、不上报数据、零占用灵域服务器资源。'
              : '绑定账号尚未分配有效灵域订阅（后台仍在自动检测拉取）。在此之前可自行导入外部订阅做纯本地代理，依赖灵域服务器的功能已自动锁定。'}
          </div>
        </div>
        <div className="prof-cap-actions">
          {isCustom ? (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={switching}
              onClick={onSwitchSmartRealm}
            >
              {switching ? '切换中…' : srReady ? '切回灵域官方订阅' : '尝试拉取灵域订阅'}
            </button>
          ) : null}
          <button type="button" className="btn btn-sm" onClick={onManageProfiles}>
            管理订阅源
          </button>
        </div>
      </div>

      <div className="prof-cap-grid">
        <div className="prof-cap-col ok">
          <div className="prof-cap-col-head">
            <span className="prof-cap-dot ok" />
            <span>当前可用（纯本地，不占灵域资源）</span>
          </div>
          <ul className="prof-cap-list">
            {LOCAL_AVAILABLE_FEATURES.map((f) => (
              <li key={f.title}>
                <strong>{f.title}</strong>
                <span>{f.desc}</span>
              </li>
            ))}
          </ul>
        </div>

        <div className="prof-cap-col locked">
          <div className="prof-cap-col-head">
            <span className="prof-cap-dot locked" />
            <span>已停用（依托灵域订阅与服务器资源）</span>
          </div>
          <ul className="prof-cap-list">
            {SMARTREALM_LOCKED_FEATURES.map((f) => (
              <li key={f.title}>
                <strong>{f.title}</strong>
                <span>{f.desc}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}

interface FeatureLockCardProps {
  featureName: string;
  resourceNote: string;
  profiles?: ProfilesSnapshot;
  switching?: boolean;
  onSwitchSmartRealm: () => void;
  onGoNodes: () => void;
}

export function SmartRealmFeatureLockCard({
  featureName,
  resourceNote,
  profiles,
  switching,
  onSwitchSmartRealm,
  onGoNodes,
}: FeatureLockCardProps) {
  const isCustom = profiles?.activeKind === 'custom';
  const srReady = !!profiles?.smartRealmReady;

  return (
    <section className="content">
      <div className="card prof-lock-card">
        <div className="prof-lock-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" width={24} height={24} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
            <path d="M7 11V7a5 5 0 0 1 10 0v4" />
          </svg>
        </div>
        <div className="prof-lock-title">
          {featureName}已停用（{isCustom ? `当前使用外部订阅：${profiles?.activeName || '自定义'}` : '账号暂未分配灵域订阅'}）
        </div>
        <div className="prof-lock-desc">{resourceNote}</div>

        <div className="prof-lock-summary">
          <div className="prof-lock-box ok">
            <div className="prof-lock-box-title">当前仍可用的纯本地功能</div>
            <div className="prof-lock-box-body">
              内置代理接管（系统代理 / TUN / 局域网共享）、外部订阅原样运行、节点/分组切换、本机延迟测速、多外部订阅导入管理、本机速率查看
            </div>
          </div>
          <div className="prof-lock-box locked">
            <div className="prof-lock-box-title">非灵域订阅下已自动停用（零占服务器资源）</div>
            <div className="prof-lock-box-body">
              安全加固与固定家宽（熔断/抗指纹/双轨分流/Claude 强锁/体检）、异地组网（Headscale + 国内 DERP 中继）、远程控制（信令 + 443 中继）、云端遥测上报
            </div>
          </div>
        </div>

        <div className="prof-lock-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={switching}
            onClick={onSwitchSmartRealm}
          >
            {switching ? '正在切换…' : srReady ? '切回灵域官方订阅并恢复' : '重新拉取灵域官方订阅'}
          </button>
          <button type="button" className="btn" onClick={onGoNodes}>
            前往代理节点管理订阅
          </button>
        </div>
      </div>
    </section>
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
          ? `已导入并切换至外部订阅「${pName}」（纯本地非管控模式，组网/远程/安全加固已自动停用）`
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
            <div className="modal-title">导入外部自定义订阅</div>
            <div className="modal-sub">支持任意 Clash / Mihomo YAML 订阅链接或本地配置文件，原样运行、完全不受灵域管控</div>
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
              className="input"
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
                className="input"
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
                className="input prof-yaml-area"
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
            <span>导入后立即切换启用此外部订阅</span>
          </label>

          <div className="prof-import-notice">
            <strong>外部订阅隔离说明：</strong>
            切换到外部订阅后，<b>本机代理接管、节点/分组切换与本地测速</b>可正常使用且零规则改写；依托灵域服务器资源的
            <b>安全加固/固定家宽、异地组网、远程控制与云端上报</b>将自动停用，随时可一键切回「灵域官方订阅」恢复。
          </div>
        </div>

        <div className="modal-foot">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void handleSubmit()} disabled={busy}>
            {busy ? '正在导入…' : activate ? '导入并切换启用' : '仅保存订阅'}
          </button>
        </div>
      </div>
    </div>
  );
}
