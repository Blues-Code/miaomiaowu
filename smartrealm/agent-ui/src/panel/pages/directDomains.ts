import type { DomainOrigin, RoutingSplitConfig } from '../../shared/types';

/** 域名本身或其子域名命中名单条目。 */
export function hostMatchesRuleDomain(host: string, ruleDomain: string): boolean {
  const h = host.toLowerCase().trim();
  const d = ruleDomain.toLowerCase().trim();
  if (!h || !d) return false;
  return h === d || h.endsWith(`.${d}`);
}

export function hostMatchesAny(host: string, domains: string[]): boolean {
  return domains.some((d) => hostMatchesRuleDomain(host, d));
}

/** Claude 和 ChatGPT/Codex 主程序始终走固定出口，不受白名单影响。判断方式与客户端 isCoreAIAppRule 一致。 */
export function isCoreAIApp(name: string, match: string): boolean {
  return /claude|anthropic|chatgpt|codex|openai/i.test(`${name} ${match}`);
}

/** 解析输入框内容：支持逗号、分号、空格分隔，允许直接粘贴网址。 */
export function parseDomainInput(raw: string): string[] {
  return raw
    .split(/[\s,;，；]+/)
    .map((x) =>
      x
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/[/:?#].*$/, '')
        .replace(/^\*?\./, ''),
    )
    .filter(Boolean);
}

/** 覆盖该域名的白名单条目；没有则返回空字符串。 */
export function whitelistEntryFor(cfg: RoutingSplitConfig, host: string): string {
  return cfg.directDomains.find((d) => hostMatchesRuleDomain(host, d)) || '';
}

/** 加入直连白名单，并把同名条目移出固定出口名单，避免一个域名同时出现在两处。 */
export function moveToDirect(cfg: RoutingSplitConfig, domains: string[]): RoutingSplitConfig {
  return {
    ...cfg,
    customDomains: cfg.customDomains.filter((d) => !domains.includes(d)),
    directDomains: Array.from(new Set([...cfg.directDomains, ...domains])),
  };
}

/**
 * 加入固定出口名单，同时移出白名单里的同名条目：白名单优先级更高，不移出就不会生效。
 * 如果被上级域名覆盖（如白名单有 example.com，要锁 a.example.com），不替用户改动上级条目，
 * 由 blockedBy 返回该条目，界面据此提示。
 */
export function moveToGuard(cfg: RoutingSplitConfig, domains: string[]): { next: RoutingSplitConfig; blockedBy: string } {
  const next = {
    ...cfg,
    customDomains: Array.from(new Set([...cfg.customDomains, ...domains])),
    directDomains: cfg.directDomains.filter((d) => !domains.includes(d)),
  };
  const blockedBy = domains.map((d) => whitelistEntryFor(next, d)).find(Boolean) || '';
  return { next, blockedBy };
}

export function removeFromGuard(cfg: RoutingSplitConfig, domains: string[]): RoutingSplitConfig {
  return { ...cfg, customDomains: cfg.customDomains.filter((d) => !domains.includes(d)) };
}

/** 固定出口名单中一个域名的来源说明。没有记录的是升级前的旧条目，如实写"来源未知"。 */
export function originView(origin?: DomainOrigin): { badge: string; detail: string } {
  switch (origin?.source) {
    case 'auto':
      return {
        badge: '自动',
        detail: `网络锁自动加入${origin.app ? `，由 ${origin.app} 触发` : ''}`,
      };
    case 'admin':
      return { badge: '管理端', detail: '由网页管理端下发' };
    case 'user':
      return { badge: '', detail: '手动添加' };
    default:
      return { badge: '来源未知', detail: '升级前已在名单中，没有来源记录' };
  }
}
