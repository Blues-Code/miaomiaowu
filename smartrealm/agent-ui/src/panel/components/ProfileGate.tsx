import { useEffect, useRef, useState } from 'react';
import { apiPost } from '../../shared/api';
import type { ProfilesSnapshot } from '../../shared/types';

export const LOCAL_AVAILABLE_FEATURES = [
  { title: '本地代理接管', desc: '内置 Mihomo 引擎、系统代理、TUN 虚拟网卡与局域网共享均可正常使用' },
  { title: '原样运行外部配置', desc: '零规则注入、零出口熔断拦截、零改写对方代理分组与分流规则' },
  { title: '节点与分组切换测速', desc: '自由切换外部订阅代理分组与节点，纯本机延迟测速' },
  { title: '多订阅本地管理', desc: '支持导入多个外部 Clash/Mihomo 订阅，随时更新、切换或删除' },
  { title: '自建私有中转与组网', desc: '可填写自己的 cloudrealm-relay / Headscale 服务器，零占灵域资源解锁远控与组网' },
] as const;

export const SMARTREALM_LOCKED_FEATURES = [
  { title: '安全加固与固定家宽', desc: '固定住宅 IP 熔断、SSFP 抗指纹、双轨智能分流、Claude 强锁与 IPPure 体检' },
  { title: '灵域官方异地组网', desc: '依托灵域 Headscale 与国内 DERP 中继（配置自建 Headscale 后可独立解锁）' },
  { title: '灵域官方远程控制', desc: '依托灵域公网信令与国内 443 中继（配置自建中转服务器后可独立解锁）' },
  { title: '云端同步与分析上报', desc: '已彻底暂停节点、流量、体检快照与审计事件上报，零占用灵域资源' },
] as const;

export function isServicesAllowed(profiles?: ProfilesSnapshot): boolean {
  if (!profiles) return true;
  if (typeof profiles.servicesAllowed === 'boolean') return profiles.servicesAllowed;
  return profiles.activeKind !== 'custom';
}

/** 分流、应用锁定、熔断页面是否可用；老后端没有这个字段时退回 servicesAllowed。 */
export function isProtectionAllowed(profiles?: ProfilesSnapshot): boolean {
  if (!profiles) return true;
  if (typeof profiles.protectionAllowed === 'boolean') return profiles.protectionAllowed;
  return isServicesAllowed(profiles);
}

export function isRemoteAllowed(profiles?: ProfilesSnapshot): boolean {
  if (!profiles) return true;
  if (typeof profiles.remoteAllowed === 'boolean') return profiles.remoteAllowed;
  return isServicesAllowed(profiles);
}

export function isMeshAllowed(profiles?: ProfilesSnapshot): boolean {
  if (!profiles) return true;
  if (typeof profiles.meshAllowed === 'boolean') return profiles.meshAllowed;
  return isServicesAllowed(profiles);
}

export function shortHostOfURL(raw?: string): string {
  if (!raw) return '';
  try {
    return new URL(raw).host || raw;
  } catch {
    return raw;
  }
}

interface CapabilityMatrixProps {
  profiles?: ProfilesSnapshot;
  switching?: boolean;
  onSwitchSmartRealm: () => void;
  onManageProfiles: () => void;
  onConfigSelfHostedRemote?: () => void;
  onConfigSelfHostedMesh?: () => void;
}

export function SubscriptionCapabilityMatrix({
  profiles,
  switching,
  onSwitchSmartRealm,
  onManageProfiles,
  onConfigSelfHostedRemote,
  onConfigSelfHostedMesh,
}: CapabilityMatrixProps) {
  const isCustom = profiles?.activeKind === 'custom';
  const activeName = profiles?.activeName || '外部自定义订阅';
  const srReady = !!profiles?.smartRealmReady;
  const remCustom = !!profiles?.remoteUsingCustom;
  const meshCustom = !!profiles?.meshUsingCustom;

  return (
    <div className="card prof-cap-card">
      <div className="prof-cap-head">
        <div className="prof-cap-title-wrap">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span className={`pill ${isCustom ? 'pill-amber' : 'pill-gray'}`}>
              <span className="pill-dot" />
              {isCustom ? `外部订阅 · ${activeName}` : '账号暂未分配灵域订阅'}
            </span>
            {remCustom ? (
              <span className="pill pill-blue" style={{ fontSize: 10.5 }}>
                远控已走自建中转
              </span>
            ) : null}
            {meshCustom ? (
              <span className="pill pill-blue" style={{ fontSize: 10.5 }}>
                组网已走自建 Headscale
              </span>
            ) : null}
          </div>
          <div className="prof-cap-sub">
            {profiles?.localOnly
              ? '本地使用模式：订阅、规则和设置都只在这台电脑上，不连接灵域服务器。需要远控或组网时，可以填自己的服务器，或登录灵域账号。'
              : isCustom
              ? '当前处于「非灵域管控 · 纯本地代理模式」：完全按外部订阅原样运行，不注入灵域规则、不上报数据、零占用灵域服务器资源。如需远控或组网，可切回灵域订阅或配置自己的私有中转/Headscale。'
              : '绑定账号尚未分配有效灵域订阅（后台仍在自动检测拉取）。可导入外部订阅做纯本地代理，或配置自建中转/Headscale 独立玩远控与组网。'}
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
              {switching ? '切换中…' : profiles?.localOnly ? '登录灵域账号' : srReady ? '切回灵域官方订阅' : '尝试拉取灵域订阅'}
            </button>
          ) : null}
          {onConfigSelfHostedRemote ? (
            <button type="button" className="btn btn-sm" onClick={onConfigSelfHostedRemote}>
              {remCustom ? '修改自建远控中转' : '配置自建远控中转'}
            </button>
          ) : null}
          {onConfigSelfHostedMesh ? (
            <button type="button" className="btn btn-sm" onClick={onConfigSelfHostedMesh}>
              {meshCustom ? '修改自建组网' : '配置自建组网'}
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
            <span>当前可用（纯本地 / 自建，不占灵域资源）</span>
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
            <span>默认停用（依托灵域官方订阅与服务器资源）</span>
          </div>
          <ul className="prof-cap-list">
            {SMARTREALM_LOCKED_FEATURES.filter((_, i) => i > 0 || !isProtectionAllowed(profiles)).map((f) => (
              <li key={f.title}>
                <strong>
                  {f.title}
                  {f.title.includes('异地组网') && meshCustom ? '（已通过自建解锁）' : ''}
                  {f.title.includes('远程控制') && remCustom ? '（已通过自建解锁）' : ''}
                </strong>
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
  selfHostedActionLabel?: string;
  onSelfHostedAction?: () => void;
  onSwitchSmartRealm: () => void;
  onGoNodes: () => void;
}

export function SmartRealmFeatureLockCard({
  featureName,
  resourceNote,
  profiles,
  switching,
  selfHostedActionLabel,
  onSelfHostedAction,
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
          {featureName}已停用（{profiles?.localOnly ? '本地使用，未连接灵域服务器' : isCustom ? `当前使用外部订阅：${profiles?.activeName || '自定义'}` : '账号暂未分配灵域订阅'}）
        </div>
        <div className="prof-lock-desc">{resourceNote}</div>

        <div className="prof-lock-summary">
          <div className="prof-lock-box ok">
            <div className="prof-lock-box-title">当前仍可用的纯本地 / 自建功能</div>
            <div className="prof-lock-box-body">
              内置代理接管（系统代理 / TUN / 局域网共享）、外部订阅原样运行、节点/分组切换与测速；配置自建远程中转或自建 Headscale 后，远控与异地组网亦可完全独立使用
            </div>
          </div>
          <div className="prof-lock-box locked">
            <div className="prof-lock-box-title">官方服务器资源已自动停用（零占用）</div>
            <div className="prof-lock-box-body">
              安全加固与固定家宽（熔断/抗指纹/双轨分流/Claude 强锁/体检）、灵域官方 Headscale/DERP 中继、灵域官方远控信令/443 中继、云端遥测上报
            </div>
          </div>
        </div>

        <div className="prof-lock-actions">
          {onSelfHostedAction && selfHostedActionLabel ? (
            <button type="button" className="btn btn-primary" onClick={onSelfHostedAction}>
              {selfHostedActionLabel}
            </button>
          ) : null}
          <button
            type="button"
            className={onSelfHostedAction ? 'btn' : 'btn btn-primary'}
            disabled={switching}
            onClick={onSwitchSmartRealm}
          >
            {switching ? '正在切换…' : profiles?.localOnly ? '登录灵域账号' : srReady ? '切回灵域官方订阅' : '重新拉取灵域官方订阅'}
          </button>
          <button type="button" className="btn" onClick={onGoNodes}>
            管理订阅源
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
          ? `已导入并切换至外部订阅「${pName}」（纯本地非管控模式，官方组网/远程/安全加固已停用）`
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
            <span>导入后立即切换启用此外部订阅</span>
          </label>

          <div className="prof-import-notice">
            <strong>外部订阅隔离说明：</strong>
            切换到外部订阅后，<b>本机代理接管、节点/分组切换与本地测速</b>可正常使用且零规则改写；依托灵域官方服务器资源的
            <b>安全加固/固定家宽、官方异地组网、官方远程控制与云端上报</b>将自动停用。如需远程或组网，可填写你自己的自建中转/Headscale 服务器独立解锁。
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

interface SelfHostedRemoteModalProps {
  open: boolean;
  profiles?: ProfilesSnapshot;
  onClose: () => void;
  onSaved: () => void;
  onCopyText: (txt: string, msg: string) => void;
  onToast: (msg: string, isErr?: boolean) => void;
}

const DOCKER_RELAY_CMD =
  'docker run -d --name cloudrealm-relay --restart unless-stopped -p 8090:8090 -e RELAY_KEY="换为你的密钥" cloudrealm-relay';

export function SelfHostedRemoteModal({
  open,
  profiles,
  onClose,
  onSaved,
  onCopyText,
  onToast,
}: SelfHostedRemoteModalProps) {
  const [urlVal, setUrlVal] = useState('');
  const [keyVal, setKeyVal] = useState('');
  const [stunVal, setStunVal] = useState('');
  const [busy, setBusy] = useState(false);
  const [testInfo, setTestInfo] = useState<{ ok: boolean; msg: string } | null>(null);

  useEffect(() => {
    if (!open) return;
    setUrlVal(profiles?.customRemoteRelayUrl || '');
    setKeyVal('');
    setStunVal(profiles?.customRemoteStun || '');
    setTestInfo(null);
  }, [open, profiles?.customRemoteRelayUrl, profiles?.customRemoteStun]);

  if (!open) return null;

  const hasExisting = !!profiles?.customRemoteRelayUrl;
  const hasExistingKey = !!profiles?.customRemoteHasKey;

  const submit = async (testOnly: boolean, clearAll = false) => {
    setBusy(true);
    setTestInfo(null);
    try {
      const payload = clearAll
        ? { url: '', key: '', stun: '', keepKey: false, testOnly: false }
        : {
            url: urlVal.trim(),
            key: keyVal.trim(),
            stun: stunVal.trim(),
            keepKey: hasExistingKey && keyVal.trim() === '',
            testOnly,
          };
      const res = await apiPost<{ ok: boolean; latencyMs?: number; onlineHosts?: number; error?: string }>(
        '/api/selfhosted/remote',
        payload,
      );
      if (!res.ok) {
        const msg = res.error || '连接自建中转服务器失败';
        setTestInfo({ ok: false, msg });
        onToast(msg, true);
        return;
      }
      if (testOnly) {
        setTestInfo({
          ok: true,
          msg: `连通成功 · 延迟 ${res.latencyMs ?? 0} ms（当前在线设备 ${res.onlineHosts ?? 0} 台）`,
        });
        return;
      }
      onToast(
        clearAll
          ? '已清除自建远程中转配置'
          : `已启用自建远程中转（${shortHostOfURL(urlVal.trim())} · ${res.latencyMs ?? 0} ms），零占用灵域官方资源`,
      );
      onSaved();
      onClose();
    } catch (e) {
      const msg = e instanceof Error ? e.message : '操作失败';
      setTestInfo({ ok: false, msg });
      onToast(msg, true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop open" onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="modal prof-import-modal">
        <div className="modal-head">
          <div>
            <div className="modal-title">配置自建远程中转服务器</div>
            <div className="modal-sub">
              填入你自己的 cloudrealm-relay 服务地址后，外部订阅也可自由使用远程控制（客户端之间传输加密，不占用灵域服务器；请只填写你信任的服务器）
            </div>
          </div>
          <button type="button" className="modal-close" onClick={onClose} disabled={busy} aria-label="关闭">
            ×
          </button>
        </div>

        <div className="prof-form">
          <label className="prof-field">
            <span>中转服务器地址（http:// 或 https://）</span>
            <input
              type="url"
              className="field-input"
              placeholder="例如：https://relay.yourdomain.com 或 http://1.2.3.4:8090"
              value={urlVal}
              onChange={(e) => setUrlVal(e.target.value)}
              disabled={busy}
            />
          </label>

          <label className="prof-field">
            <span>接入密钥 Key（可选，与服务端 RELAY_KEY 一致）</span>
            <input
              type="password"
              className="field-input"
              placeholder={hasExistingKey ? '已保存密钥（留空保持不变，输入新值可覆盖）' : '服务端未设 RELAY_KEY 时可留空'}
              value={keyVal}
              onChange={(e) => setKeyVal(e.target.value)}
              disabled={busy}
            />
          </label>

          <label className="prof-field">
            <span>自定义 STUN 地址（可选，逗号分隔）</span>
            <input
              type="text"
              className="field-input"
              placeholder="留空默认使用公共 STUN 做 P2P 打洞（如 stun:stun.yourdomain.com:3478）"
              value={stunVal}
              onChange={(e) => setStunVal(e.target.value)}
              disabled={busy}
            />
          </label>

          {testInfo ? (
            <div className={`prof-test-res ${testInfo.ok ? 'ok' : 'err'}`}>{testInfo.msg}</div>
          ) : null}

          <div className="prof-deploy-box">
            <div className="prof-deploy-head">
              <span>服务端一键部署（仓库 `smartrealm/relay/`）</span>
              <button
                type="button"
                className="link-btn"
                onClick={() => onCopyText(DOCKER_RELAY_CMD, '已复制 Docker 启动命令')}
              >
                复制命令
              </button>
            </div>
            <code>{DOCKER_RELAY_CMD}</code>
          </div>
        </div>

        <div className="modal-foot" style={{ justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" className="btn btn-sm" disabled={busy || !urlVal.trim()} onClick={() => void submit(true)}>
              {busy ? '测试中…' : '测试连通性'}
            </button>
            {hasExisting ? (
              <button type="button" className="btn btn-sm btn-danger-soft" disabled={busy} onClick={() => void submit(false, true)}>
                清除自建
              </button>
            ) : null}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn" onClick={onClose} disabled={busy}>
              取消
            </button>
            <button type="button" className="btn btn-primary" disabled={busy || !urlVal.trim()} onClick={() => void submit(false)}>
              {busy ? '保存中…' : '校验并启用'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

interface SelfHostedMeshModalProps {
  open: boolean;
  profiles?: ProfilesSnapshot;
  onClose: () => void;
  onSaved: () => void;
  onCopyText: (txt: string, msg: string) => void;
  onToast: (msg: string, isErr?: boolean) => void;
}

const HEADSCALE_KEY_CMD = 'headscale preauthkeys create --user default --reusable -e 90d';

export function SelfHostedMeshModal({
  open,
  profiles,
  onClose,
  onSaved,
  onCopyText,
  onToast,
}: SelfHostedMeshModalProps) {
  const [urlVal, setUrlVal] = useState('');
  const [keyVal, setKeyVal] = useState('');
  const [resetState, setResetState] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testInfo, setTestInfo] = useState<{ ok: boolean; msg: string } | null>(null);

  useEffect(() => {
    if (!open) return;
    setUrlVal(profiles?.customMeshControlUrl || '');
    setKeyVal('');
    setResetState(false);
    setTestInfo(null);
  }, [open, profiles?.customMeshControlUrl]);

  if (!open) return null;

  const hasExisting = !!profiles?.customMeshControlUrl;
  const hasExistingKey = !!profiles?.customMeshHasAuthKey;

  const submit = async (testOnly: boolean, clearAll = false) => {
    setBusy(true);
    setTestInfo(null);
    try {
      const payload = clearAll
        ? { controlUrl: '', authKey: '', keepKey: false, testOnly: false, resetState: false }
        : {
            controlUrl: urlVal.trim(),
            authKey: keyVal.trim(),
            keepKey: hasExistingKey && keyVal.trim() === '',
            testOnly,
            resetState,
          };
      const res = await apiPost<{ ok: boolean; latencyMs?: number; error?: string }>(
        '/api/selfhosted/mesh',
        payload,
      );
      if (!res.ok) {
        const msg = res.error || '连接自建 Headscale 失败';
        setTestInfo({ ok: false, msg });
        onToast(msg, true);
        return;
      }
      if (testOnly) {
        setTestInfo({ ok: true, msg: `Headscale 控制面可达 · 延迟 ${res.latencyMs ?? 0} ms` });
        return;
      }
      onToast(
        clearAll
          ? '已清除自建 Headscale 配置'
          : `已切换至自建异地组网（${shortHostOfURL(urlVal.trim())}），正在连接你的私有专网…`,
      );
      onSaved();
      onClose();
    } catch (e) {
      const msg = e instanceof Error ? e.message : '操作失败';
      setTestInfo({ ok: false, msg });
      onToast(msg, true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop open" onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="modal prof-import-modal">
        <div className="modal-head">
          <div>
            <div className="modal-title">配置自建异地组网（Headscale）</div>
            <div className="modal-sub">
              接入你自己搭建的 Headscale 控制服务器（独立状态目录，与灵域官方组网互不干扰、零占灵域中继资源）
            </div>
          </div>
          <button type="button" className="modal-close" onClick={onClose} disabled={busy} aria-label="关闭">
            ×
          </button>
        </div>

        <div className="prof-form">
          <label className="prof-field">
            <span>自建 Headscale 控制服务器地址</span>
            <input
              type="url"
              className="field-input"
              placeholder="例如：https://hs.yourdomain.com"
              value={urlVal}
              onChange={(e) => setUrlVal(e.target.value)}
              disabled={busy}
            />
          </label>

          <label className="prof-field">
            <span>预授权密钥（Pre-Auth Key）</span>
            <input
              type="password"
              className="field-input"
              placeholder={hasExistingKey ? '已保存密钥（留空保持不变，换新服务器或重新注册时填入新 Key）' : '首次接入必填，在你的 Headscale 服务器生成'}
              value={keyVal}
              onChange={(e) => setKeyVal(e.target.value)}
              disabled={busy}
            />
          </label>

          {hasExisting ? (
            <label className="prof-check-row">
              <input
                type="checkbox"
                checked={resetState}
                onChange={(e) => setResetState(e.target.checked)}
                disabled={busy}
              />
              <span>清除本机旧自建节点状态并使用新密钥重新注册</span>
            </label>
          ) : null}

          {testInfo ? (
            <div className={`prof-test-res ${testInfo.ok ? 'ok' : 'err'}`}>{testInfo.msg}</div>
          ) : null}

          <div className="prof-deploy-box">
            <div className="prof-deploy-head">
              <span>在你的 Headscale 服务器生成可复用 Pre-Auth Key</span>
              <button
                type="button"
                className="link-btn"
                onClick={() => onCopyText(HEADSCALE_KEY_CMD, '已复制 Headscale 密钥生成命令')}
              >
                复制命令
              </button>
            </div>
            <code>{HEADSCALE_KEY_CMD}</code>
          </div>
        </div>

        <div className="modal-foot" style={{ justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', gap: 6 }}>
            <button type="button" className="btn btn-sm" disabled={busy || !urlVal.trim()} onClick={() => void submit(true)}>
              {busy ? '测试中…' : '测试连通性'}
            </button>
            {hasExisting ? (
              <button type="button" className="btn btn-sm btn-danger-soft" disabled={busy} onClick={() => void submit(false, true)}>
                清除自建
              </button>
            ) : null}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn" onClick={onClose} disabled={busy}>
              取消
            </button>
            <button type="button" className="btn btn-primary" disabled={busy || !urlVal.trim()} onClick={() => void submit(false)}>
              {busy ? '连接中…' : '校验并连接自建组网'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
