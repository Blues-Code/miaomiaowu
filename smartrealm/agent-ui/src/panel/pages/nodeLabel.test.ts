import { describe, expect, it } from 'vitest';
import { delayLevel, labelNodes, nodeLabel } from './nodeLabel';

describe('nodeLabel', () => {
  it.each([
    ['ExampleCloud-🇦🇺 澳大利亚 01', 'ExampleCloud', { flag: '🇦🇺', text: '澳大利亚 01', quota: '' }],
    ['🇺🇸 ABC-10001@s2.example.com:443', 'ABC', { flag: '🇺🇸', text: 's2', quota: '' }],
    ['ABC-s1', 'ABC', { flag: '', text: 's1', quota: '' }],
    ['tokyo-direct|📊30.00GB', '其他', { flag: '', text: 'tokyo-direct', quota: '30.00GB' }],
    ['香港 03', '', { flag: '', text: '香港 03', quota: '' }],
    // 名字只是碰巧以服务商名开头，不能截断
    ['ABCDE 01', 'ABC', { flag: '', text: 'ABCDE 01', quota: '' }],
    // 去掉前缀后什么都不剩，保留原名
    ['ABC', 'ABC', { flag: '', text: 'ABC', quota: '' }],
    ['🇯🇵', 'ABC', { flag: '🇯🇵', text: '🇯🇵', quota: '' }],
  ])('%s', (name, provider, want) => expect(nodeLabel(name, provider)).toEqual(want));

  it('简化后重名的节点保留原名', () => {
    const nodes = ['ABC-1@s1.a.com', 'ABC-1@s1.b.com', 'ABC-s2'].map((name) => ({ name, delayMs: 0, active: false }));
    const m = labelNodes(nodes as never, 'ABC');
    expect([...m.values()].map((x) => x.text)).toEqual(['ABC-1@s1.a.com', 'ABC-1@s1.b.com', 's2']);
  });
});

describe('delayLevel', () => {
  it.each([[0, 'none'], [-1, 'dead'], [120, 'fast'], [260, 'mid'], [499, 'mid'], [500, 'slow']])('%d → %s', (ms, lv) =>
    expect(delayLevel(ms as number)).toBe(lv));
});
