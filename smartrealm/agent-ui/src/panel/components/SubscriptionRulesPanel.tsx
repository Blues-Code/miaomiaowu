import { useEffect, useMemo, useState } from 'react';
import { apiGet } from '../../shared/api';
import type { ProfilesSnapshot, SubscriptionRule } from '../../shared/types';
import { RuleNote } from './RuleNote';

interface SubscriptionRulesProps {
  profiles?: ProfilesSnapshot;
  onToast: (msg: string, isErr?: boolean) => void;
}

interface RuleList {
  profileId: string;
  rules: SubscriptionRule[];
}

const PAGE_SIZE = 24;

export function SubscriptionRulesPanel({ profiles, onToast }: SubscriptionRulesProps) {
  const [data, setData] = useState<RuleList>();
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [query, setQuery] = useState('');
  const [noted, setNoted] = useState(false);
  const [page, setPage] = useState(0);
  const id = profiles?.activeId;
  const updatedAt = profiles?.profiles?.find(p => p.id === id)?.updatedAt;

  useEffect(() => {
    let active = true;
    setError('');
    apiGet<RuleList>('/api/subscription-rules').then(list => {
      if (!active) return;
      if (id && list.profileId !== id) {
        setError('当前订阅已切换，请重新读取规则。');
        return;
      }
      setData(list);
    }).catch(() => {
      if (active) setError('无法读取订阅规则，请检查本机订阅后重试。');
    });
    return () => { active = false; };
  }, [id, updatedAt, reload]);

  const rules = data?.rules;
  const filtered = useMemo(() => {
    const text = query.trim().toLowerCase();
    return (rules || []).filter(r => (!noted || r.note) && (!text ||
      [r.kind, r.value, r.target, r.options, r.group, r.note].some(s => s?.toLowerCase().includes(text))));
  }, [rules, noted, query]);
  const pages = Math.ceil(filtered.length / PAGE_SIZE);
  const current = Math.max(0, Math.min(page, pages - 1));
  const start = current * PAGE_SIZE;
  const hasProfile = profiles?.activeKind === 'custom' || (!profiles?.localOnly && profiles?.smartRealmReady);

  return (
    <div className="lr">
      <div className="lr-sub-head">
        <b title={hasProfile ? profiles?.activeName : undefined}>{hasProfile ? profiles?.activeName : '订阅规则'}</b>
        <span>显示订阅原始去向。备注保存在本机，更新订阅不会覆盖。</span>
        <button type="button" className="link-btn" title="读取本机已同步的规则。更新订阅请前往「节点」。" onClick={() => setReload(n => n + 1)}>重新读取</button>
      </div>
      {error ? <div className="lr-err" role="alert">{error}</div> :
        !data || !rules ? <div className="lr-empty">正在读取规则…</div> :
        !rules.length ? <div className="lr-empty">{hasProfile ? '这份订阅没有可显示的分流规则。' : '在「节点」导入并选择订阅后，这里会列出订阅自带的规则。'}</div> : (
        <>
          <div className="lr-filters">
            <input type="search" className="field-input" aria-label="搜索订阅规则" placeholder="搜索规则、去向或备注"
              value={query} onChange={e => { setQuery(e.target.value); setPage(0); }} />
            <button type="button" className="btn btn-sm" aria-pressed={noted} onClick={() => { setNoted(!noted); setPage(0); }}>只看有备注的规则</button>
            <span>{filtered.length} 条</span>
            {pages > 1 && <>
              <button type="button" className="lr-op" aria-label="上一页" disabled={current === 0} onClick={() => setPage(current - 1)}>‹</button>
              <span>{current + 1} / {pages}</span>
              <button type="button" className="lr-op" aria-label="下一页" disabled={current + 1 === pages} onClick={() => setPage(current + 1)}>›</button>
            </>}
          </div>
          {!filtered.length ? <div className="lr-empty">{noted && !query.trim() ? '还没有添加备注。' : '没有匹配的规则。'}</div> :
            <ol className="lr-list lr-sub-list">
              {filtered.slice(start, start + PAGE_SIZE).map(r => {
                const match = r.value || (r.kind === 'MATCH' ? '其余流量' : r.kind);
                const detail = [r.group && `子规则：${r.group}`, r.options].filter(Boolean).join(' · ');
                const label = [r.kind, match, detail, r.target].filter(Boolean).join(' · ');
                return (
                  <li className="lr-row" key={r.id}>
                    <span className="lr-kind-tag" title={r.kind}>{r.kind}</span>
                    <span className="lr-match">
                      <span className="lr-text" title={label}>{match}{detail && <small> · {detail}</small>}</span>
                      {r.note && <span className="lr-note" title={r.note}>{r.note}</span>}
                    </span>
                    <span className="lr-dest" title={r.target}>{r.target}</span>
                    <RuleNote profileId={data.profileId} ruleId={r.id} label={label} note={r.note}
                      onSaved={note => {
                        setData(prev => prev && { ...prev, rules: prev.rules.map(row => row.id === r.id ? { ...row, note } : row) });
                        onToast(note ? '备注已保存' : '备注已删除');
                      }} />
                  </li>
                );
              })}
            </ol>}
        </>
      )}
    </div>
  );
}
