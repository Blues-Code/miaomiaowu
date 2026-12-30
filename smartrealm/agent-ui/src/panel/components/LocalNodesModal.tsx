import { useEffect, useState } from 'react';
import { apiPost } from '../../shared/api';
import type { ProfilesSnapshot } from '../../shared/types';
import { NODE_TYPES, buildNodeText, type NodeForm } from '../pages/localNodes';

interface LocalNodesModalProps {
  open: boolean;
  profiles?: ProfilesSnapshot;
  onClose: () => void;
  onChanged: () => Promise<void> | void;
  onToast: (msg: string, isErr?: boolean) => void;
}

/**
 * 自己的节点：粘贴分享链接或手动填写。节点保存在本机，并进所有外部订阅，刷新订阅不会丢。
 * 内容由客户端解析并让内核校验，失败原因直接显示在输入框下方。
 */
export function LocalNodesModal({ open, profiles, onClose, onChanged, onToast }: LocalNodesModalProps) {
  const [mode, setMode] = useState<'paste' | 'form'>('paste');
  const [text, setText] = useState('');
  const [type, setType] = useState(NODE_TYPES[0].value);
  const [form, setForm] = useState<NodeForm>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (open) setErr('');
  }, [open, mode]);

  if (!open) return null;

  const nodes = profiles?.localNodes || [];
  const onOfficial = !profiles?.localOnly && profiles?.activeKind !== 'custom';
  const fields = [
    { key: 'name', label: '名称（可选）', placeholder: '例如：我的家宽' },
    { key: 'server', label: '服务器地址', placeholder: 'IP 或域名' },
    { key: 'port', label: '端口', placeholder: '1080' },
    ...(NODE_TYPES.find((t) => t.value === type)?.fields || []),
  ];

  const send = async (body: { text?: string; delete?: string }, done: (added: number) => void) => {
    setBusy(true);
    setErr('');
    try {
      const res = await apiPost<{ added?: number }>('/api/local-nodes', body);
      done(res.added || 0);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '没有成功，请重试');
    } finally {
      setBusy(false);
      await onChanged();
    }
  };

  const add = () => {
    const built = mode === 'form' ? buildNodeText(type, form) : { text, error: text.trim() ? '' : '请粘贴节点分享链接' };
    if (built.error) {
      setErr(built.error);
      return;
    }
    void send({ text: built.text }, (n) => {
      setText('');
      setForm({});
      onToast(onOfficial ? `已保存 ${n} 个节点，切换到外部订阅后可以选用` : `已添加 ${n} 个节点`);
    });
  };

  return (
    <div className="modal-backdrop open" onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="modal prof-import-modal">
        <div className="modal-head">
          <div>
            <div className="modal-title">我的节点</div>
            <div className="modal-sub">保存在这台电脑上，和外部订阅一起使用，刷新订阅不会丢。可以选作固定家宽出口。</div>
          </div>
          <button type="button" className="modal-close" onClick={onClose} disabled={busy} aria-label="关闭">
            ×
          </button>
        </div>

        {nodes.length > 0 ? (
          <ul className="ln-list">
            {nodes.map((n) => (
              <li key={n.name}>
                <b title={n.name}>{n.name}</b>
                <span>
                  {n.type} · {n.server}
                </span>
                <button type="button" className="lr-op danger" aria-label={`删除 ${n.name}`} disabled={busy} onClick={() => void send({ delete: n.name }, () => onToast(`已删除「${n.name}」`))}>
                  ×
                </button>
              </li>
            ))}
          </ul>
        ) : null}

        <div className="seg-tabs" style={{ alignSelf: 'flex-start' }}>
          <button type="button" className={`seg-btn${mode === 'paste' ? ' active' : ''}`} onClick={() => setMode('paste')}>
            粘贴链接
          </button>
          <button type="button" className={`seg-btn${mode === 'form' ? ' active' : ''}`} onClick={() => setMode('form')}>
            手动填写
          </button>
        </div>

        {mode === 'paste' ? (
          <label className="prof-field">
            <span>分享链接，每行一条；也可以粘贴 Clash 格式的节点</span>
            <textarea
              className="field-input prof-yaml-area"
              placeholder={'ss://…\nvless://…\nhysteria2://…'}
              value={text}
              onChange={(e) => setText(e.target.value)}
              disabled={busy}
            />
          </label>
        ) : (
          <div className="ln-form">
            <label className="prof-field">
              <span>类型</span>
              <select className="field-input" value={type} onChange={(e) => setType(e.target.value)} disabled={busy}>
                {NODE_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </select>
            </label>
            {fields.map((f) => (
              <label key={f.key} className="prof-field">
                <span>{f.label}</span>
                <input
                  className="field-input"
                  type={'secret' in f && f.secret ? 'password' : 'text'}
                  autoComplete="off"
                  placeholder={f.placeholder}
                  value={form[f.key] || ''}
                  onChange={(e) => setForm({ ...form, [f.key]: e.target.value })}
                  disabled={busy}
                />
              </label>
            ))}
          </div>
        )}

        {err ? (
          <div className="lr-err" role="alert">
            {err}
          </div>
        ) : null}

        <div className="modal-foot">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            完成
          </button>
          <button type="button" className="btn btn-primary" onClick={add} disabled={busy}>
            {busy ? '正在检查…' : '添加'}
          </button>
        </div>
      </div>
    </div>
  );
}
