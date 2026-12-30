/** 手动填写节点时，每种类型需要的字段。复杂协议参数太多，统一走粘贴链接。 */
export interface NodeFieldDef {
  key: string;
  label: string;
  placeholder?: string;
  required?: boolean;
  secret?: boolean;
}

export const NODE_TYPES: { value: string; label: string; fields: NodeFieldDef[] }[] = [
  {
    value: 'socks5',
    label: 'SOCKS5',
    fields: [
      { key: 'username', label: '用户名（可选）' },
      { key: 'password', label: '密码（可选）', secret: true },
    ],
  },
  {
    value: 'http',
    label: 'HTTP',
    fields: [
      { key: 'username', label: '用户名（可选）' },
      { key: 'password', label: '密码（可选）', secret: true },
    ],
  },
  {
    value: 'ss',
    label: 'Shadowsocks',
    fields: [
      { key: 'cipher', label: '加密方式', placeholder: 'aes-256-gcm', required: true },
      { key: 'password', label: '密码', required: true, secret: true },
    ],
  },
  {
    value: 'trojan',
    label: 'Trojan',
    fields: [
      { key: 'password', label: '密码', required: true, secret: true },
      { key: 'sni', label: '伪装域名（可选）', placeholder: '留空用服务器地址' },
    ],
  },
];

export type NodeForm = Record<string, string>;

/** 把表单变成客户端能识别的节点配置文本；缺必填项时返回要提示的话。 */
export function buildNodeText(type: string, form: NodeForm): { text: string; error: string } {
  const def = NODE_TYPES.find((t) => t.value === type);
  const get = (k: string) => (form[k] || '').trim();
  const missing = [
    { key: 'server', label: '服务器地址' },
    { key: 'port', label: '端口' },
    ...(def?.fields.filter((f) => f.required) || []),
  ].find((f) => !get(f.key));
  if (missing) return { text: '', error: `请填写${missing.label}` };
  const port = Number(get('port'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { text: '', error: '端口要填 1 到 65535 之间的数字' };
  const node: Record<string, unknown> = { name: get('name') || `${get('server')}:${port}`, type, server: get('server'), port };
  // HTTP 代理不能转发 UDP，其他类型都打开
  if (type !== 'http') node.udp = true;
  for (const f of def?.fields || []) {
    // 密码首尾的空格可能是内容的一部分，原样保留
    const v = f.secret ? form[f.key] || '' : get(f.key);
    if (v) node[f.key] = v;
  }
  return { text: JSON.stringify(node), error: '' };
}
