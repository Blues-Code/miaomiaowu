import { useCallback, useEffect, useRef, useState } from 'react';
import { apiGet, apiPost } from '../../shared/api';
import type { AppCandidate, BuiltinDomainGroup, LocalRule, ProfilesSnapshot, RoutingSplitConfig } from '../../shared/types';
import { RISK_GROUP_ID, RULE_KINDS, kindLabel, moveRule, patchRule, targetOptions, toggleGroup } from '../pages/localRules';
import { CustomSelect } from './CustomSelect';
import { NOTE_LIMIT, RuleNote } from './RuleNote';

interface LocalRulesPanelProps {
  profiles?: ProfilesSnapshot;
  onToast: (msg: string, isErr?: boolean) => void;
  /** 保存后让安全页重新读取分流设置。 */
  onSaved?: () => Promise<void> | void;
}

interface RoutingReply {
  config?: RoutingSplitConfig;
  builtinGroups?: BuiltinDomainGroup[];
  riskDomains?: string[];
  apps?: AppCandidate[];
}

/**
 * 自定义规则：对任何订阅都能用，只存在本机，断网也能改。
 *
 * 改动路由时把整份规则发给客户端，由客户端检查并让内核试过后才生效；失败时界面保持原样并就地显示原因，
 * 所以这里不先改界面再等结果。
 */
export function LocalRulesPanel({ profiles, onToast, onSaved }: LocalRulesPanelProps) {
  const [data, setData] = useState<RoutingReply | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [kind, setKind] = useState<LocalRule['kind']>('domain');
  const [value, setValue] = useState('');
  const [note, setNote] = useState('');
  const [target, setTarget] = useState<LocalRule['target']>('direct');
  /** 正在确认关闭的内置名单 */
  const [closing, setClosing] = useState('');
  const mounted = useRef(true);

  const load = useCallback(async () => {
    try {
      const res = await apiGet<RoutingReply>('/api/security/routing');
      if (mounted.current) setData(res);
    } catch (e) {
      if (mounted.current) setErr(e instanceof Error ? e.message : '读取规则失败');
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

  const rules = data?.config?.localRules || [];
  const off = data?.config?.disabledGroups || [];
  const targets = targetOptions(profiles, data?.config?.mode || 'global');
  const groups = [
    ...(data?.builtinGroups || []),
    { id: RISK_GROUP_ID, label: '风控与埋点', desc: '第三方统计、风控和登录校验域名', domains: data?.riskDomains || [] },
  ];

  const save = async (nextRules: LocalRule[], nextOff: string[], msg: string): Promise<boolean> => {
    setBusy(true);
    setErr('');
    try {
      await apiPost('/api/local-rules', { rules: nextRules, disabledGroups: nextOff });
      await load();
      await onSaved?.();
      onToast(msg);
      return true;
    } catch (e) {
      if (mounted.current) setErr(e instanceof Error ? e.message : '保存失败');
      return false;
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const add = async () => {
    if (!value.trim()) return;
    // 新规则放最前面：后加的通常是更具体的例外。
    if (await save([{ kind, value: value.trim(), target, note: note.trim() }, ...rules], off, '规则已生效')) {
      setValue('');
      setNote('');
    }
  };

  const flipGroup = async (id: string) => {
    setClosing('');
    await save(rules, toggleGroup(off, id), off.includes(id) ? '已重新启用内置名单' : '已关闭内置名单，这些域名按普通网站处理');
  };

  if (!data) return <div className="lr-empty">{err || '正在读取规则…'}</div>;

  return (
    <div className="lr">
      <form
        className="lr-add"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <CustomSelect className="lr-kind" ariaLabel="匹配方式" value={kind} options={RULE_KINDS} onChange={(v) => setKind(v as LocalRule['kind'])} disabled={busy} />
        <input
          className="field-input lr-value"
          value={value}
          list={kind === 'app' ? 'lr-apps' : undefined}
          placeholder={RULE_KINDS.find((k) => k.value === kind)?.hint}
          aria-label="匹配内容"
          onChange={(e) => setValue(e.target.value)}
          disabled={busy}
        />
        <datalist id="lr-apps">
          {(data.apps || []).map((a) => (
            <option key={a.id} value={a.match}>
              {a.name}
            </option>
          ))}
        </datalist>
        <input className="field-input lr-add-note" value={note} maxLength={NOTE_LIMIT}
          aria-label="新规则备注" placeholder="备注（选填）" onChange={e => setNote(e.target.value)} disabled={busy} />
        <CustomSelect className="lr-target" ariaLabel="去向" value={target} options={targets} onChange={(v) => setTarget(v as LocalRule['target'])} disabled={busy} align="right" />
        <button type="submit" className="btn btn-primary lr-submit" disabled={busy || !value.trim()}>
          {busy ? '正在应用…' : '添加'}
        </button>
      </form>
      {err ? (
        <div className="lr-err" role="alert">
          {err}。没有保存，正在用的规则不变。
        </div>
      ) : null}

      {rules.length === 0 ? (
        <div className="lr-empty">还没有规则。添加后从上往下匹配，命中第一条就停；保存在这台电脑上，断网也能改。</div>
      ) : (
        <ol className="lr-list">
          {rules.map((r, i) => (
            <li key={r.id || `${r.kind}:${r.value}`} className={`lr-row t-${r.target}${r.disabled ? ' off' : ''}`}>
              <span className="lr-no">{i + 1}</span>
              <span className="lr-kind-tag">{kindLabel(r.kind)}</span>
              <span className="lr-match">
                <span className="lr-text" title={r.value}>{r.value}</span>
                {r.note && <span className="lr-note" title={r.note}>{r.note}</span>}
              </span>
              {r.id && <RuleNote ruleId={r.id} label={`${kindLabel(r.kind)} · ${r.value}`} note={r.note} disabled={busy}
                onSaved={text => {
                  setData(prev => prev?.config ? {
                    ...prev, config: { ...prev.config, localRules: prev.config.localRules?.map(rule => rule.id === r.id ? { ...rule, note: text } : rule) },
                  } : prev);
                  onToast(text ? '备注已保存' : '备注已删除');
                }} />}
              <CustomSelect
                className="lr-target"
                ariaLabel={`${r.value} 的去向`}
                value={r.target}
                options={targets}
                align="right"
                disabled={busy}
                onChange={(v) => void save(patchRule(rules, i, { target: v as LocalRule['target'] }), off, '去向已更新')}
              />
              <span className="lr-ops">
                <button type="button" className="lr-op" aria-label="上移" disabled={busy || i === 0} onClick={() => void save(moveRule(rules, i, -1), off, '顺序已更新')}>
                  ↑
                </button>
                <button type="button" className="lr-op" aria-label="下移" disabled={busy || i === rules.length - 1} onClick={() => void save(moveRule(rules, i, 1), off, '顺序已更新')}>
                  ↓
                </button>
                <button type="button" className="lr-op danger" aria-label="删除规则" data-tip="删除整条规则" disabled={busy} onClick={() => void save(rules.filter((_, k) => k !== i), off, '规则已删除')}>
                  ×
                </button>
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={!r.disabled}
                aria-label={`启用 ${r.value}`}
                className={`switch${r.disabled ? '' : ' on'}`}
                disabled={busy}
                onClick={() => void save(patchRule(rules, i, { disabled: !r.disabled }), off, r.disabled ? '规则已启用' : '规则已停用')}
              />
            </li>
          ))}
        </ol>
      )}

      <div className="lr-groups">
        <div className="lr-groups-head">
          <b>内置名单</b>
          <span>设置固定家宽出口后，这些网站先于你的规则锁定家宽。AI 应用本身的锁定在「应用与域名」里设置。</span>
        </div>
        {groups.map((g) => {
          const on = !off.includes(g.id);
          return (
            <div key={g.id} className={`lr-group${on ? '' : ' off'}`}>
              <div className="lr-group-main">
                <b>
                  {g.label}
                  <i>{g.domains.length} 个域名</i>
                </b>
                <span>{g.desc}</span>
                {closing === g.id ? (
                  <div className="lr-risk">
                    <span>关闭后，这些网站可能从别的出口访问，账号有被风控或封禁的风险。</span>
                    <button type="button" className="btn btn-sm btn-danger-soft" disabled={busy} onClick={() => void flipGroup(g.id)}>
                      仍要关闭
                    </button>
                    <button type="button" className="btn btn-sm" onClick={() => setClosing('')}>
                      取消
                    </button>
                  </div>
                ) : null}
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={on}
                aria-label={`启用内置名单 ${g.label}`}
                className={`switch${on ? ' on' : ''}`}
                disabled={busy}
                onClick={() => (on ? setClosing(g.id) : void flipGroup(g.id))}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
