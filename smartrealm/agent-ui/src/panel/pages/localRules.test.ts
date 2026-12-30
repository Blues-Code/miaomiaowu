import { describe, expect, it } from 'vitest';
import type { LocalRule, ProfilesSnapshot } from '../../shared/types';
import { moveRule, patchRule, targetOptions, toggleGroup } from './localRules';

const rules: LocalRule[] = [
  { kind: 'domain', value: 'a.com', target: 'direct' },
  { kind: 'ip', value: '1.2.3.0/24', target: 'fast' },
];
const label = (p: Partial<ProfilesSnapshot> | undefined, mode: string, t: string) =>
  targetOptions(p as ProfilesSnapshot, mode).find((o) => o.value === t)?.label;

describe('自定义规则', () => {
  it('调整顺序，到头不动', () => {
    expect(moveRule(rules, 1, -1).map((r) => r.value)).toEqual(['1.2.3.0/24', 'a.com']);
    expect(moveRule(rules, 0, -1)).toBe(rules);
    expect(moveRule(rules, 1, 1)).toBe(rules);
  });

  it('停用一条不影响其他，也不改原数组', () => {
    expect(patchRule(rules, 0, { disabled: true }).map((r) => !!r.disabled)).toEqual([true, false]);
    expect(rules[0].disabled).toBeUndefined();
  });

  it('没设家宽时说明走家宽会被拦截', () => {
    expect(label({ activeKind: 'custom' }, 'global', 'guard')).toContain('拦截');
    expect(label({ activeKind: 'custom' }, 'global', 'fast')).toBe('日常线路');
    expect(label({ activeKind: 'custom', localExit: { enabled: true, node: 'H' } }, 'smart', 'guard')).toBe('固定家宽');
  });

  it('全局家宽下说明日常线路仍走家宽', () => {
    expect(label({ activeKind: 'smartrealm' }, 'global', 'fast')).toContain('仍走家宽');
    expect(label({ activeKind: 'smartrealm' }, 'smart', 'fast')).toBe('极速线路');
  });

  it('开关内置名单', () => {
    expect(toggleGroup([], 'openai')).toEqual(['openai']);
    expect(toggleGroup(['openai', 'x'], 'openai')).toEqual(['x']);
  });
});
