import type { RouteItem } from '../../shared/types';

export interface NodeLabel {
  /** 国旗表情，没有就是空。 */
  flag: string;
  text: string;
  /** 有些订阅把流量额度写在节点名里，单独拿出来显示。 */
  quota: string;
}

const FLAG = /[\u{1F1E6}-\u{1F1FF}]{2}/u;
const QUOTA = /[\s|｜]*📊\s*([\d.]+\s*[KMGT]i?B)/iu;
const EDGE = /^[\s\-_|｜·:]+|[\s\-_|｜·:]+$/g;
/** 「账号@主机名」形式的节点名，只有主机名的第一段能区分节点。 */
const USER_AT_HOST = /^\S+@([\w-]+)(?:\.[\w-]+)+(?::\d+)?$/;

/**
 * 把节点名拆成好认的几部分。分组标题已经写了服务商，节点名里重复的服务商前缀去掉。
 * 切换节点仍然用原名，这里只管显示。
 */
export function nodeLabel(name: string, provider: string): NodeLabel {
  const flag = name.match(FLAG)?.[0] || '';
  const quota = name.match(QUOTA)?.[1] || '';
  const full = name.replace(FLAG, ' ').replace(QUOTA, '').replace(/\s+/g, ' ').replace(EDGE, '');
  let text = full;
  if (provider && text.toLowerCase().startsWith(provider.toLowerCase())) {
    const rest = text.slice(provider.length);
    // 后面紧跟字母或数字，说明只是碰巧同名开头，不是前缀
    if (/^[\s\-_|｜·:]/.test(rest)) text = rest.replace(EDGE, '');
  }
  text = text.match(USER_AT_HOST)?.[1] || text;
  return { flag, text: text || full || name, quota };
}

/** 给一组节点取显示名。简化后会重名的，保留原来的写法，免得分不清。 */
export function labelNodes(nodes: RouteItem[], provider: string): Map<string, NodeLabel> {
  const labels = nodes.map((n) => [n.name, nodeLabel(n.name, provider)] as const);
  const seen = new Map<string, number>();
  const id = (l: NodeLabel) => `${l.flag}|${l.text}`;
  for (const [, l] of labels) seen.set(id(l), (seen.get(id(l)) || 0) + 1);
  return new Map(
    labels.map(([name, l]) => [name, (seen.get(id(l)) || 0) > 1 ? { flag: '', text: name, quota: '' } : l]),
  );
}

export type DelayLevel = 'none' | 'fast' | 'mid' | 'slow' | 'dead';

/** 延迟分档：260 毫秒以内算快，500 以内算一般。负数表示测过但超时。 */
export function delayLevel(ms: number): DelayLevel {
  if (ms < 0) return 'dead';
  if (!ms) return 'none';
  return ms < 260 ? 'fast' : ms < 500 ? 'mid' : 'slow';
}
