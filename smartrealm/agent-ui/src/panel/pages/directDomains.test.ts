import { describe, expect, it } from 'vitest';
import type { RoutingSplitConfig } from '../../shared/types';
import { isCoreAIApp, moveToDirect, moveToGuard, originView, parseDomainInput, removeFromGuard, whitelistEntryFor } from './directDomains';

const cfg = (customDomains: string[], directDomains: string[]): RoutingSplitConfig => ({
  mode: 'smart',
  customDomains,
  directDomains,
  appRules: [],
});

describe('直连白名单', () => {
  it('可以粘贴网址，也可以一次输入多个', () => {
    expect(parseDomainInput('https://Git.corp.example:8443/a?b, *.wiki.example；x.example')).toEqual([
      'git.corp.example',
      'wiki.example',
      'x.example',
    ]);
  });

  it('改为直连时移出固定出口名单，其他条目不动', () => {
    const next = moveToDirect(cfg(['git.corp.example', 'x.com'], ['a.example']), ['git.corp.example']);
    expect(next.customDomains).toEqual(['x.com']);
    expect(next.directDomains).toEqual(['a.example', 'git.corp.example']);
  });

  it('锁进固定出口时移出同名白名单，否则不会生效', () => {
    const { next, blockedBy } = moveToGuard(cfg([], ['x.com']), ['x.com']);
    expect(next.customDomains).toEqual(['x.com']);
    expect(next.directDomains).toEqual([]);
    expect(blockedBy).toBe('');
  });

  it('上级域名在白名单时给出提示，不擅自改动它', () => {
    const { next, blockedBy } = moveToGuard(cfg([], ['corp.example']), ['git.corp.example']);
    expect(blockedBy).toBe('corp.example');
    expect(next.directDomains).toEqual(['corp.example']);
  });

  it('子域名算在白名单内，仅后缀相似的不算', () => {
    const c = cfg([], ['corp.example']);
    expect(whitelistEntryFor(c, 'a.b.corp.example')).toBe('corp.example');
    expect(whitelistEntryFor(c, 'notcorp.example')).toBe('');
  });

  it('一键移出国内域名只影响给出的那些', () => {
    expect(removeFromGuard(cfg(['a.example', 'b.example', 'x.com'], []), ['a.example', 'b.example']).customDomains).toEqual(['x.com']);
  });
});

it('主程序按应用查看时不提供"改为直连"，因为对它不生效', () => {
  expect(isCoreAIApp('Codex CLI', 'codex')).toBe(true);
  expect(isCoreAIApp('Claude', '/Applications/Claude.app')).toBe(true);
  expect(isCoreAIApp('Google Chrome', '/Applications/Google Chrome.app')).toBe(false);
});

describe('来源说明', () => {
  it('自动加入的写明由哪个程序触发', () => {
    const v = originView({ source: 'auto', app: 'ssh（Codex CLI 启动）' });
    expect(v.badge).toBe('自动');
    expect(v.detail).toContain('ssh（Codex CLI 启动）');
  });

  it('旧条目标为来源未知，手动添加的不加标记', () => {
    expect(originView(undefined).badge).toBe('来源未知');
    expect(originView({ source: 'user' }).badge).toBe('');
  });
});
