import { useState } from 'react';
import { apiPost } from '../../shared/api';
import type { ProfilesSnapshot } from '../../shared/types';

interface LocalExitCardProps {
  profiles?: ProfilesSnapshot;
  /** 设置成功后刷新页面状态。 */
  onChanged: () => Promise<void>;
  onToast: (msg: string, isErr?: boolean) => void;
  /** 未启用时作为整页主内容（带“切回官方订阅”），启用后只显示一条摘要。 */
  onSwitchSmartRealm?: () => void;
  switching?: boolean;
}

/**
 * 外部订阅下的“固定家宽出口”设置。
 *
 * 用户从自己订阅的节点里挑一个作为家宽出口，客户端在本机生成同样的分流、应用锁定和出口熔断，
 * 全程不连灵域服务器。期望出口 IP 可手填，留空则第一次探测成功时自动记下。
 */
export function LocalExitCard({ profiles, onChanged, onToast, onSwitchSmartRealm, switching }: LocalExitCardProps) {
  const cur = profiles?.localExit;
  const active = !!cur?.enabled;
  const nodes = profiles?.localExitNodes ?? [];
  const [editing, setEditing] = useState(false);
  const [node, setNode] = useState(cur?.node || '');
  const [ip, setIp] = useState(cur?.expectedIp || '');
  const [busy, setBusy] = useState(false);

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
        <select className="field-input" value={node} onChange={(e) => setNode(e.target.value)} disabled={busy || nodes.length === 0}>
          <option value="">{nodes.length === 0 ? '订阅里没有可选节点' : '请选择…'}</option>
          {nodes.map((n) => (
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

  if (active && !editing) {
    return (
      <div className="card lx-strip">
        <div className="lx-strip-main">
          <span className="pill pill-green">固定家宽</span>
          <span className="lx-strip-text">
            节点「{cur?.node}」{cur?.expectedIp ? ` · 出口 ${cur.expectedIp}` : ' · 出口 IP 将在首次连通后记下'}，出口一变立即断网
          </span>
        </div>
        <div className="lx-strip-actions">
          <button type="button" className="btn btn-sm" onClick={() => setEditing(true)} disabled={busy}>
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
      <div className="prof-lock-title">{active ? '修改固定家宽出口' : '给这个订阅加上固定家宽保护'}</div>
      <div className="prof-lock-desc">
        {profiles?.protectionBlockWhy && !active
          ? '选一个节点当你的固定家宽出口，就能使用应用锁定、域名名单、直连白名单和出口熔断。全部在本机运行，不连接灵域服务器，订阅里原有的规则保持不变。'
          : '换节点或改 IP 后立即生效，旧连接会被切断。'}
      </div>
      {form}
      <div className="prof-lock-actions">
        <button type="button" className="btn btn-primary" onClick={() => void save(true)} disabled={busy || !node}>
          {busy ? '正在应用…' : active ? '保存' : '启用固定家宽保护'}
        </button>
        {active ? (
          <button type="button" className="btn" onClick={() => setEditing(false)} disabled={busy}>
            取消
          </button>
        ) : onSwitchSmartRealm ? (
          <button type="button" className="btn" onClick={onSwitchSmartRealm} disabled={switching || busy}>
            {switching ? '正在切换…' : '切回灵域官方订阅'}
          </button>
        ) : null}
      </div>
    </div>
  );
}
