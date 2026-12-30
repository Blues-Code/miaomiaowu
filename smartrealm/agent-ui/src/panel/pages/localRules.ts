import type { LocalRule, ProfilesSnapshot } from '../../shared/types';

/** 风控与埋点域名作为一组关闭时用的 ID，与客户端 riskTelemetryGroupID 一致。 */
export const RISK_GROUP_ID = 'risk-telemetry';

export const RULE_KINDS: { value: LocalRule['kind']; label: string; hint: string }[] = [
  { value: 'domain', label: '域名', hint: 'example.com，包含它的子域名' },
  { value: 'keyword', label: '关键词', hint: '域名里包含的文字，例如 video' },
  { value: 'ip', label: 'IP', hint: '1.2.3.4 或 1.2.3.0/24，只对直接访问 IP 的连接有效' },
  { value: 'app', label: '应用', hint: '应用名或完整路径，例如 Steam' },
];

export const kindLabel = (kind: string) => RULE_KINDS.find((k) => k.value === kind)?.label || kind;

/**
 * 四种去向在当前状态下的叫法。同一条规则在不同模式下实际走法不同，必须写清楚：
 * 全局家宽下没有日常线路；没选家宽出口时，走家宽的规则会被拦截。
 */
export function targetOptions(p: ProfilesSnapshot | undefined, mode: string): { value: LocalRule['target']; label: string }[] {
  const custom = p?.activeKind === 'custom' || !!p?.localOnly;
  const noHome = custom && !p?.localExit?.enabled;
  const daily = custom ? '日常线路' : '极速线路';
  return [
    { value: 'guard', label: noHome ? '固定家宽（未设置，会拦截）' : '固定家宽' },
    { value: 'fast', label: !noHome && mode !== 'smart' ? `${daily}（全局家宽下仍走家宽）` : daily },
    { value: 'direct', label: '直连' },
    { value: 'reject', label: '拦截' },
  ];
}

/** 把第 i 条移动 step 位；到头时原样返回。 */
export function moveRule(rules: LocalRule[], i: number, step: -1 | 1): LocalRule[] {
  const j = i + step;
  if (j < 0 || j >= rules.length) return rules;
  const next = [...rules];
  [next[i], next[j]] = [next[j], next[i]];
  return next;
}

export function patchRule(rules: LocalRule[], i: number, patch: Partial<LocalRule>): LocalRule[] {
  return rules.map((r, k) => (k === i ? { ...r, ...patch } : r));
}

export function toggleGroup(off: string[], id: string): string[] {
  return off.includes(id) ? off.filter((x) => x !== id) : [...off, id];
}
