import type { Replies } from './page'

const at = '2026-12-01T08:00:00Z'

export function node(
  id: number,
  name: string,
  type: string,
  extra: Record<string, unknown> = {}
) {
  const config = JSON.stringify({
    name,
    type,
    server: `s${id}.example.com`,
    port: 443,
    password: 'p',
  })
  return {
    id,
    raw_url: '',
    node_name: name,
    protocol: type,
    parsed_config: config,
    clash_config: config,
    enabled: true,
    tag: '机场甲',
    tags: ['机场甲'],
    original_server: `s${id}.example.com`,
    probe_server: '',
    created_at: at,
    updated_at: at,
    ...extra,
  }
}

export const nodes = [
  node(1, '🇭🇰 香港 01', 'trojan'),
  node(2, '日本 02', 'ss', { tags: ['机场甲', '备用'], probe_server: 'srv-a' }),
  node(3, '美国 03', 'vless', {
    clash_config: JSON.stringify({
      name: '美国 03',
      type: 'vless',
      server: '192.0.2.3',
      port: 443,
      uuid: 'u',
      'reality-opts': { 'public-key': 'k' },
    }),
    original_server: 'us.example.com',
  }),
  node(4, '链式 04', 'vmess', {
    tag: '手动输入',
    tags: ['手动输入'],
    chain_proxy_node_id: 1,
  }),
  node(5, '中转组 05', 'hysteria2', {
    tag: '手动输入',
    tags: ['手动输入'],
    relay_group_name: '中转甲',
    relay_group_node_ids: [1, 2],
    enabled: false,
  }),
]

const servers = [
  { id: 1, name: '服务器甲', server_id: 'srv-a' },
  { id: 2, name: '服务器乙', server_id: 'srv-b' },
]

const file = (
  id: number,
  name: string,
  extra: Record<string, unknown> = {}
) => ({
  id,
  name,
  description: `${name}的订阅`,
  type: 'create',
  filename: `file${id}.yaml`,
  auto_sync_custom_rules: true,
  selected_custom_rule_ids: [],
  selected_override_script_ids: [],
  template_filename: '',
  selected_tags: [],
  selected_node_ids: [],
  custom_short_code: '',
  raw_output: false,
  traffic_limit: null,
  stats_server_ids: '',
  expire_at: null,
  created_at: at,
  updated_at: at,
  latest_version: 1,
  ...extra,
})

export const files = [
  file(1, '小张'),
  file(2, '小陈', {
    type: 'import',
    expire_at: '2027-03-01T15:59:59Z',
    traffic_limit: 100,
    stats_server_ids: '1',
    selected_tags: ['机场甲'],
    template_filename: 't1.yaml',
    custom_short_code: 'chen',
  }),
  file(3, '旧手机', {
    type: 'upload',
    expire_at: '2026-11-01T00:00:00Z',
    raw_output: true,
  }),
]

const airport = (
  id: number,
  name: string,
  extra: Record<string, unknown> = {}
) => ({
  id,
  name,
  url: `https://${id}.example/***`,
  user_agent: 'clash.meta',
  node_count: 12,
  last_sync_at: at,
  upload: 1024 ** 3,
  download: 5 * 1024 ** 3,
  total: 100 * 1024 ** 3,
  expire: '2027-06-01T00:00:00Z',
  traffic_mode: 'both',
  auto_update: true,
  update_interval_minutes: 60,
  skip_cert_verify: false,
  name_prefix: '',
  created_at: at,
  updated_at: at,
  ...extra,
})

export const airports = [
  airport(1, '机场甲'),
  airport(2, 'SmartRealm-家', { total: 0, expire: null, auto_update: false }),
]

const provider = (id: number, name: string, mode: string) => ({
  id,
  external_subscription_id: 1,
  name,
  type: 'http',
  interval: 3600,
  proxy: 'DIRECT',
  size_limit: 0,
  header: '{"User-Agent":["Clash/v1.18.0"]}',
  health_check_enabled: true,
  health_check_url: 'https://www.gstatic.com/generate_204',
  health_check_interval: 300,
  health_check_timeout: 5000,
  health_check_lazy: true,
  health_check_expected_status: 204,
  filter: '港|HK',
  exclude_filter: '',
  exclude_type: 'ss|vmess',
  override: '{"udp":false,"additional-prefix":"甲-"}',
  process_mode: mode,
  created_at: at,
  updated_at: at,
})

const clash = `proxies:
  - {name: 香港 01, type: ss, server: a.example, port: 1, cipher: aes-128-gcm, password: p}
proxy-groups:
  - {name: 选择, type: select, proxies: [香港 01, DIRECT]}
rules:
  - MATCH,选择
`

/** 节点页和订阅文件页会读的接口。 */
export const replies: Replies = {
  'GET /api/user/config': {
    template_version: 'v3',
    force_sync_external: false,
    match_rule: 'node_name',
    cache_expire_minutes: 0,
    sync_traffic: true,
    enable_probe_binding: true,
    enable_proxy_provider: true,
    node_order: [2, 1, 3, 4, 5],
  },
  'GET /api/user/token': { token: 'user-token' },
  'GET /api/admin/nodes': { nodes },
  'GET /api/admin/nodes/hidden': { ids: [] },
  'GET /api/admin/probe-config': {
    config: { probe_type: 'nezha', address: '', servers },
  },
  'GET /api/admin/subscribe-files': { files },
  'GET /api/admin/subscribe-files/1/users': {
    users: [
      { username: 'zhang', user_short_code: 'abc', custom_user_short_code: '' },
    ],
  },
  'GET /api/admin/subscribe-files/file1.yaml/content': { content: clash },
  'GET /api/admin/subscribe-files/file2.yaml/content': { content: clash },
  'GET /api/admin/subscribe-files/file3.yaml/content': { content: clash },
  'GET /api/admin/rules/file1.yaml': {
    name: 'file1.yaml',
    content: clash,
    latest_version: 1,
  },
  'GET /api/traffic/subscribe': {
    items: [{ id: 2, limit_gb: 100, used_gb: 40 }],
    probe_total: { limit_gb: 1000, used_gb: 250 },
  },
  'GET /api/admin/template-v3': {
    templates: [{ name: '模板一', filename: 't1.yaml' }],
  },
  'GET /api/admin/templates': { templates: [] },
  'GET /api/user/external-subscriptions': airports,
  'GET /api/user/external-subscriptions/nodes': {
    node_names: ['香港 01', '日本 02'],
  },
  'GET /api/admin/external-subscriptions/vault-status': { configured: true },
  'GET /api/admin/provider-groups': {
    groups: [{ id: 'g1', name: '常用', providers: ['机场甲'] }],
  },
  'GET /api/user/proxy-provider-configs': [
    provider(1, '甲-客户端', 'client'),
    provider(2, '甲-服务端', 'mmw'),
  ],
  'GET /api/user/proxy-provider-nodes': {
    nodes: [{ name: '香港 01', type: 'ss' }],
    prefix: '〖甲〗',
  },
  'GET /api/proxy-provider/1': clash,
  'GET /api/proxy-provider/2': clash,
  'GET /api/admin/custom-rules': [
    { id: 1, name: '规则一', type: 'rules', enabled: true },
  ],
  'GET /api/admin/override-scripts': [
    { id: 1, name: '脚本一', hook: 'post_fetch', enabled: true },
  ],
  'GET /api/admin/proxy-groups': [],
}
