import { useEffect, useRef, useState } from 'react';
import { apiPost } from '../../shared/api';

interface RuleNoteProps {
  profileId?: string;
  ruleId: string;
  label: string;
  note?: string;
  disabled?: boolean;
  onSaved: (note: string) => void;
}

export const NOTE_LIMIT = 120;

export function RuleNote(props: RuleNoteProps) {
  const [editing, setEditing] = useState(false);
  const action = props.note ? '修改备注' : '添加备注';
  return (
    <>
      <button type="button" className="lr-note-btn" disabled={props.disabled} aria-label={`${action} · ${props.label}`} onClick={() => setEditing(true)}>
        <svg width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.55" strokeLinejoin="round" aria-hidden="true">
          <path d="M13 4 16 7M3 17l1-4L14.5 2.5a2.12 2.12 0 0 1 3 3L7 16z" />
        </svg>
        {props.note ? '修改备注' : '备注'}
      </button>
      {editing && <RuleNoteDialog {...props} action={action} onClose={() => setEditing(false)} />}
    </>
  );
}

function RuleNoteDialog({ profileId, ruleId, note = '', label, action, onClose, onSaved }: RuleNoteProps & { action: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState(note);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    dialog.current?.showModal();
    dialog.current?.querySelector('input')?.select();
  }, []);

  const save = async (next: string) => {
    if (busy || next === note) return;
    setBusy(true);
    setError('');
    try {
      await apiPost('/api/rule-note', { profileId, ruleId, note: next });
      dialog.current?.close();
      onSaved(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : '备注保存失败，请重试');
      setBusy(false);
    }
  };
  return (
    <dialog ref={dialog} aria-label={action} className="lr-note-dialog" onClose={onClose} onCancel={e => { if (busy) e.preventDefault(); }}>
      <form onSubmit={e => { e.preventDefault(); if (draft.trim()) void save(draft.trim()); }}>
        <h3>{action}</h3>
        <div className="lr-note-context">{label}</div>
        <input className="field-input" aria-label="规则备注" placeholder="例如：公司内网，出差时需要直连" maxLength={NOTE_LIMIT}
          value={draft} disabled={busy} onChange={e => { setDraft(e.target.value); setError(''); }} />
        {error && <div className="lr-err" role="alert">{error}</div>}
        <div className="lr-note-actions">
          {note && <button type="button" className="link-btn" disabled={busy} onClick={() => void save('')}>删除备注</button>}
          <button type="button" className="btn" disabled={busy} onClick={() => dialog.current?.close()}>取消</button>
          <button type="submit" className="btn btn-primary" disabled={busy || !draft.trim() || draft.trim() === note}>{busy ? '保存中…' : '保存'}</button>
        </div>
      </form>
    </dialog>
  );
}
