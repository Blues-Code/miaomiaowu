import { useState } from 'react';
import { apiPost } from '../../shared/api';
import type { ProfilesSnapshot } from '../../shared/types';

interface LocalExitCardProps {
  profiles?: ProfilesSnapshot;
  /** 设置成功后刷新页面状态。 */
  onChanged: () => Promise<void>;
  onToast: (msg: string, isErr?: boolean) => void;
  /** 未启用时也可以切换回账号订阅。 */
  onSwitchSmartRealm?: () => void;
  switching?: boolean;
}

/**
 * 外部订阅下的“固定家宽出口”设置。
 *
 * 用户从自己订阅的节点里挑一个作为家宽出口，客户端在本机生成同样的分流、应用锁定和出口熔断，
 * 不连灵域服务器（查询出口 IP 时会访问公共查询网站）。期望出口 IP 可手填，留空则第一次探测成功时自动记下。
 */
export function LocalExitCard({ profiles, onChanged, onToast, onSwitchSmartRealm, switching }: LocalExitCardProps) {
  const cur = profiles?.localExit;
  const active = !!cur?.enabled;
  const nodes = profiles?.localExitNodes ?? [];
  const [editing, setEditing] = useState(false);
  const [node, setNode] = useState(cur?.node || '');
  const [via, setVia] = useState(cur?.via || '');
  const [ip, setIp] = useState(cur?.expectedIp || '');
  const [busy, setBusy] = useState(false);

  const startEdit = () => {
    // 出口 IP 可能是客户端后来自动记下的，每次打开都以最新设置为准。
    setNode(cur?.node || '');
    setVia(cur?.via || '');
    setIp(cur?.expectedIp || '');
    setEditing(true);
  };

  /** 换节点后旧的出口 IP 不再适用，清空让客户端重新检测，否则保存后会立刻断网。 */
  const pickNode = (next: string) => {
    setNode(next);
    setIp(next === cur?.node ? cur?.expectedIp || '' : '');
    if (next === via) setVia('');
  };

  const save = async (enabled: boolean) => {
    if (enabled && !node) {
      onToast('请先选择一个节点作为固定家宽出口', true);
      return;
    }
    setBusy(true);
    try {
      const res = await apiPost<{ ok: boolean; error?: string }>('/api/local-exit', {
        enabled,
        node: enabled ? node : '',
        via: enabled ? via : '',
        expectedIp: enabled ? ip.trim() : '',
      });
      if (!res.ok) {
        onToast(res.error || '保存失败', true);
        return;
      }
      onToast(enabled ? '已设置固定家宽出口，分流与出口熔断已启用' : '已关闭固定家宽出口');
      setEditing(false);
      await onChanged();
    } catch (e) {
      onToast(e instanceof Error ? e.message : '保存失败', true);
    } finally {
      setBusy(false);
    }
  };

  const form = (
    <div className="prof-form">
      <label className="prof-field">
        <span>家宽出口节点</span>
        <select className="field-input" value={node} onChange={(e) => pickNode(e.target.value)} disabled={busy || nodes.length === 0}>
          <option value="">{nodes.length === 0 ? '订阅里没有可选节点' : '请选择…'}</option>
          {nodes.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </label>
      <label className="prof-field">
        <span>前置中转（可选）</span>
        <select className="field-input" value={via} onChange={(e) => setVia(e.target.value)} disabled={busy || !node}>
          <option value="">不用，直接连接家宽节点</option>
          {nodes.filter((n) => n !== node).map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </label>
      <label className="prof-field">
        <span>期望出口 IP（可选）</span>
        <input
          type="text"
          className="field-input mono"
          placeholder="留空：第一次连通后自动记下；填了则以此为准"
          value={ip}
          onChange={(e) => setIp(e.target.value)}
          disabled={busy}
        />
      </label>
    </div>
  );

  // 没设固定出口也能管理分流规则。收起配置表单，让规则列表直接可见。
  if (!active && !editing) {
    return (
      <div className="card lx-strip">
        <div className="lx-strip-main">
          <span className="pill pill-amber">未保护</span>
          <span className="lx-strip-text">可直接管理分流规则。设置固定出口后，还能锁定应用和开启出口熔断。</span>
        </div>
        <div className="lx-strip-actions">
          {onSwitchSmartRealm && (
            <button type="button" className="btn btn-sm" onClick={onSwitchSmartRealm} disabled={switching || busy}>
              {switching ? '正在切换…' : '切换到账号订阅'}
            </button>
          )}
          <button type="button" className="btn btn-sm btn-primary" onClick={startEdit} disabled={busy}>设置固定出口</button>
        </div>
      </div>
    );
  }
  if (active && !editing) {
    return (
      <div className="card lx-strip">
        <div className="lx-strip-main">
          <span className="pill pill-green">固定家宽</span>
          <span className="lx-strip-text">
            节点「{cur?.node}」{cur?.via ? `（经「${cur.via}」中转）` : ''}{cur?.expectedIp ? ` · 出口 ${cur.expectedIp}` : ' · 出口 IP 将在首次连通后记下'}，出口一变立即断网
          </span>
        </div>
        <div className="lx-strip-actions">
          <button type="button" className="btn btn-sm" onClick={startEdit} disabled={busy}>
            修改
          </button>
          <button type="button" className="btn btn-sm" onClick={() => void save(false)} disabled={busy}>
            关闭
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="card prof-lock-card">
      {active ? null : <span className="pill pill-amber">未保护</span>}
      <div className="prof-lock-title">{active ? '修改固定家宽出口' : '给这个订阅加上固定家宽保护'}</div>
      <div className="prof-lock-desc">
        {active
          ? '保存后立即生效，现有的网络连接会断开重连。'
          : '选一个节点当固定家宽出口，就能使用分流、应用锁定、域名名单和出口熔断。全局家宽模式下，除直连和拦截外的流量都走这个节点；智能分流模式下，只有 AI、风控网站和你锁定的应用走它，其余按订阅原来的规则走。'}
      </div>
      {form}
      <div className="prof-lock-actions">
        <button type="button" className="btn btn-primary" onClick={() => void save(true)} disabled={busy || !node}>
          {busy ? '正在应用…' : active ? '保存' : '启用固定家宽保护'}
        </button>
        <button type="button" className="btn" onClick={() => setEditing(false)} disabled={busy}>取消</button>
      </div>
    </div>
  );
}
