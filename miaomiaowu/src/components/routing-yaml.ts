import { actions, kinds, type Rule } from './routing-import'

export const KIND_ORDER: Array<Rule['kind']> = [
  'DOMAIN',
  'DOMAIN-SUFFIX',
  'PROCESS-PATH',
  'IP-CIDR',
  'GEOSITE',
  'GEOIP',
  'UDP-PORT',
]

export function canonicalRuleKey(r: Pick<Rule, 'kind' | 'value'>): string {
  const raw = r.value.trim()
  if (r.kind === 'UDP-PORT') return 'UDP-PORT::443'
  if (r.kind === 'PROCESS-PATH') return `${r.kind}::${raw}`
  return `${r.kind}::${raw.toLowerCase()}`
}

export function normalizeRule(r: Rule): Rule {
  const val = r.value.trim()
  if (r.kind === 'UDP-PORT') {
    return { kind: 'UDP-PORT', value: '443', action: 'REJECT', enabled: r.enabled }
  }
  if (r.kind === 'GEOIP') {
    return { ...r, value: val.toUpperCase() }
  }
  if (
    r.kind === 'DOMAIN' ||
    r.kind === 'DOMAIN-SUFFIX' ||
    r.kind === 'GEOSITE'
  ) {
    return { ...r, value: val.toLowerCase() }
  }
  return { ...r, value: val }
}

/**
 * Deduplicate rules preserving first-match priority order:
 * 1. Exact duplicates (same kind + canonical value) -> keep first occurrence.
 * 2. Same-action shadowed duplicates (enabled DOMAIN or DOMAIN-SUFFIX already
 *    matched by an earlier enabled DOMAIN-SUFFIX with the SAME action) -> drop redundant later rule.
 */
export function dedupeRules(
  input: Rule[],
  options: { dropSameActionShadow?: boolean } = { dropSameActionShadow: true }
): { rules: Rule[]; removedExact: number; removedShadow: number } {
  const seen = new Set<string>()
  const activeSuffixes: Array<{ suffix: string; action: Rule['action'] }> = []
  const out: Rule[] = []
  let removedExact = 0
  let removedShadow = 0

  for (const orig of input) {
    const r = normalizeRule(orig)
    // Keep brand-new empty draft rows intact so user can still type in them
    if (!r.value) {
      out.push(r)
      continue
    }
    const key = canonicalRuleKey(r)
    if (seen.has(key)) {
      removedExact++
      continue
    }
    if (
      options.dropSameActionShadow &&
      r.enabled &&
      (r.kind === 'DOMAIN' || r.kind === 'DOMAIN-SUFFIX')
    ) {
      const v = r.value.toLowerCase()
      const shadowedSameAction = activeSuffixes.some(
        (s) => s.action === r.action && (v === s.suffix || v.endsWith('.' + s.suffix))
      )
      if (shadowedSameAction) {
        removedShadow++
        continue
      }
    }
    seen.add(key)
    if (r.enabled && r.kind === 'DOMAIN-SUFFIX') {
      activeSuffixes.push({ suffix: r.value.toLowerCase(), action: r.action })
    }
    out.push(r)
  }

  return { rules: out, removedExact, removedShadow }
}

export function countDuplicateStats(input: Rule[]): {
  exact: number
  shadow: number
  total: number
} {
  const { removedExact, removedShadow } = dedupeRules(input)
  return {
    exact: removedExact,
    shadow: removedShadow,
    total: removedExact + removedShadow,
  }
}

export function formatRuleLine(r: Rule): string {
  const nr = normalizeRule(r)
  if (nr.kind === 'UDP-PORT') {
    return 'AND,((NETWORK,UDP),(DST-PORT,443)),REJECT'
  }
  const k =
    nr.kind === 'IP-CIDR' && nr.value.includes(':') ? 'IP-CIDR6' : nr.kind
  const line = `${k},${nr.value},${nr.action}`
  // Quote only if YAML special leading chars or comment marker appear
  if (/[:#[\]{},&*!|>'"%@`]/.test(line[0]) || line.includes(' #')) {
    return `'${line.replace(/'/g, "''")}'`
  }
  return line
}

export function rulesToYaml(
  rules: Rule[],
  scope: 'personal' | 'global',
  username: string
): string {
  const header = [
    `# SmartRealm Mihomo 路由策略（${scope === 'personal' ? `个人规则 · ${username}` : '全局规则 · 全站生效'}）`,
    `# 格式：- TYPE,VALUE,ACTION（动作可选 SmartRealm / DIRECT / REJECT）`,
    `# 提示：以 "# - " 开头表示已停用的规则；应用保存时自动去重`,
    `rules:`,
  ]
  const body = rules.map((r) => {
    const formatted = formatRuleLine(r)
    return r.enabled ? `  - ${formatted}` : `  # - ${formatted}`
  })
  const footer = [
    `  # 兜底策略（自动附加，无需手写）：`,
    `  # - MATCH,SmartRealm`,
  ]
  return [...header, ...body, ...footer].join('\n')
}

export type YamlParseError = {
  line: number
  text: string
  reason: string
}

const VALID_ACTIONS = new Set(Object.keys(actions))
const VALID_KINDS = new Set(Object.keys(kinds))

function stripQuotes(s: string): string {
  const t = s.trim()
  if (
    (t.startsWith("'") && t.endsWith("'") && t.length >= 2) ||
    (t.startsWith('"') && t.endsWith('"') && t.length >= 2)
  ) {
    return t.slice(1, -1).replace(/''/g, "'")
  }
  return t
}

export function parseYamlToRules(raw: string): {
  rules: Rule[]
  errors: YamlParseError[]
  removedExact: number
  removedShadow: number
} {
  const parsed: Rule[] = []
  const errors: YamlParseError[] = []
  const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/)

  lines.forEach((origLine, idx) => {
    const lineNo = idx + 1
    const trimmed = origLine.trim()
    if (!trimmed) return
    if (trimmed === 'rules:' || trimmed === 'rules: []') return

    // Check commented-out disabled rule: "# - ..."
    let enabled = true
    let itemText = trimmed
    if (trimmed.startsWith('#')) {
      const m = /^#\s*-\s+(.+)$/.exec(trimmed)
      if (!m) return // regular comment line
      const candidate = stripQuotes(m[1].trim())
      if (/^MATCH\s*,/i.test(candidate)) return // fallback doc comment
      enabled = false
      itemText = candidate
    } else if (trimmed.startsWith('-')) {
      itemText = stripQuotes(trimmed.slice(1).trim())
    } else {
      itemText = stripQuotes(trimmed)
    }

    if (!itemText) return
    if (/^MATCH\s*,/i.test(itemText)) return // fallback rule managed by backend

    // Special UDP-PORT 443 Mihomo syntax: AND,((NETWORK,UDP),(DST-PORT,443)),REJECT
    const normalizedUdp = itemText.replace(/\s+/g, '').toUpperCase()
    if (
      normalizedUdp === 'AND,((NETWORK,UDP),(DST-PORT,443)),REJECT' ||
      normalizedUdp === 'UDP-PORT,443,REJECT'
    ) {
      parsed.push({
        kind: 'UDP-PORT',
        value: '443',
        action: 'REJECT',
        enabled,
      })
      return
    }

    // Standard 3-part (or 4-part with no-resolve) Clash rule: KIND,VALUE,ACTION[,no-resolve]
    const parts = itemText.split(',').map((p) => p.trim())
    if (parts.length < 3) {
      errors.push({
        line: lineNo,
        text: trimmed,
        reason: '格式应为 TYPE,VALUE,ACTION（如 DOMAIN,example.com,DIRECT）',
      })
      return
    }

    let rawKind = parts[0].toUpperCase()
    if (rawKind === 'IP-CIDR6') rawKind = 'IP-CIDR'

    // If last part is no-resolve, drop it cleanly
    let actionPart = parts[parts.length - 1]
    let valueParts = parts.slice(1, -1)
    if (actionPart.toLowerCase() === 'no-resolve' && parts.length >= 4) {
      actionPart = parts[parts.length - 2]
      valueParts = parts.slice(1, -2)
    }

    // Normalize action casing
    let actionNorm = actionPart
    if (actionPart.toUpperCase() === 'DIRECT') actionNorm = 'DIRECT'
    else if (actionPart.toUpperCase() === 'REJECT') actionNorm = 'REJECT'
    else if (
      actionPart.toLowerCase() === 'smartrealm' ||
      actionPart.toLowerCase() === 'proxy'
    ) {
      actionNorm = 'SmartRealm'
    }

    const value = valueParts.join(',').trim()

    if (!VALID_KINDS.has(rawKind)) {
      errors.push({
        line: lineNo,
        text: trimmed,
        reason: `不支持的匹配类型 "${parts[0]}"（支持 ${Object.keys(kinds).join(' / ')}）`,
      })
      return
    }
    if (!value) {
      errors.push({
        line: lineNo,
        text: trimmed,
        reason: '匹配目标不能为空',
      })
      return
    }
    if (!VALID_ACTIONS.has(actionNorm)) {
      errors.push({
        line: lineNo,
        text: trimmed,
        reason: `不支持的出站动作 "${actionPart}"（仅支持 SmartRealm / DIRECT / REJECT）`,
      })
      return
    }

    parsed.push(
      normalizeRule({
        kind: rawKind as Rule['kind'],
        value,
        action: actionNorm as Rule['action'],
        enabled,
      })
    )
  })

  if (parsed.length > 256) {
    errors.push({
      line: lines.length,
      text: '',
      reason: `规则总数（${parsed.length}）超过上限 256 条`,
    })
  }

  const { rules, removedExact, removedShadow } = dedupeRules(parsed)
  return { rules, errors, removedExact, removedShadow }
}

export function sortRulesByKind(rules: Rule[]): Rule[] {
  const rank = new Map(KIND_ORDER.map((k, idx) => [k, idx]))
  return rules
    .map((r, idx) => ({ r, idx }))
    .sort((a, b) => {
      const ra = rank.get(a.r.kind) ?? 99
      const rb = rank.get(b.r.kind) ?? 99
      return ra !== rb ? ra - rb : a.idx - b.idx
    })
    .map((x) => x.r)
}

/**
 * Smart Omnibar parser: auto-detects match kind for single or multi-item input
 * (domains, *.suffix, IPv4/IPv6 CIDR, /Applications/... paths, geosite:xxx, geoip:CN, udp:443)
 */
export function detectSingleSmartRule(
  token: string,
  defaultAction: Rule['action']
): Rule | null {
  const raw = token.trim().replace(/^-\s*/, '')
  if (!raw) return null

  const low = raw.toLowerCase()
  if (low === 'udp:443' || low === 'quic' || low === 'udp-port:443') {
    return { kind: 'UDP-PORT', value: '443', action: 'REJECT', enabled: true }
  }
  if (low.startsWith('geosite:')) {
    const v = raw.slice(8).trim().toLowerCase()
    return v ? { kind: 'GEOSITE', value: v, action: defaultAction, enabled: true } : null
  }
  if (low.startsWith('geoip:')) {
    const v = raw.slice(6).trim().toUpperCase()
    return v ? { kind: 'GEOIP', value: v, action: defaultAction, enabled: true } : null
  }
  if (raw.startsWith('/') || /^[a-zA-Z]:\\/.test(raw)) {
    return { kind: 'PROCESS-PATH', value: raw, action: defaultAction, enabled: true }
  }
  // Wildcard *.example.com or .example.com -> DOMAIN-SUFFIX
  if (raw.startsWith('*.') || raw.startsWith('.')) {
    const v = raw.replace(/^\*?\.+/, '').trim().toLowerCase()
    return v ? { kind: 'DOMAIN-SUFFIX', value: v, action: defaultAction, enabled: true } : null
  }
  // IPv4 or IPv4/CIDR
  if (/^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/.test(raw)) {
    const val = raw.includes('/') ? raw : `${raw}/32`
    return { kind: 'IP-CIDR', value: val, action: defaultAction, enabled: true }
  }
  // IPv6 or IPv6/CIDR
  if (raw.includes(':') && /^[0-9a-fA-F:]+(\/\d{1,3})?$/.test(raw)) {
    const val = raw.includes('/') ? raw : `${raw}/128`
    return { kind: 'IP-CIDR', value: val, action: defaultAction, enabled: true }
  }
  // Strip protocol/path if user pasted a full URL like https://chat.openai.com/foo
  let cleaned = raw
  if (/^https?:\/\//i.test(cleaned)) {
    try {
      cleaned = new URL(cleaned).hostname
    } catch {
      cleaned = raw.replace(/^https?:\/\//i, '').split('/')[0]
    }
  }
  // 2-letter uppercase country code like CN / US -> GEOIP
  if (/^[A-Z]{2}$/.test(cleaned)) {
    return { kind: 'GEOIP', value: cleaned, action: defaultAction, enabled: true }
  }
  // Single word without dot (e.g. google / openai / cn) -> GEOSITE
  if (!cleaned.includes('.') && /^[a-z0-9_-]+$/i.test(cleaned)) {
    return { kind: 'GEOSITE', value: cleaned.toLowerCase(), action: defaultAction, enabled: true }
  }
  // Apex domain (2 labels like openai.com) -> DOMAIN-SUFFIX, deeper subdomain -> DOMAIN
  const labels = cleaned.toLowerCase().split('.').filter(Boolean)
  if (labels.length === 2) {
    return { kind: 'DOMAIN-SUFFIX', value: labels.join('.'), action: defaultAction, enabled: true }
  }
  return { kind: 'DOMAIN', value: cleaned.toLowerCase(), action: defaultAction, enabled: true }
}

export function parseSmartBatchInput(
  raw: string,
  defaultAction: Rule['action']
): Rule[] {
  // Split by newlines or semicolons/commas (preserve spaces inside /Applications/Windows App.app/...)
  const lines = raw
    .split(/[\r\n;]+/)
    .flatMap((line) => {
      const t = line.trim()
      if (!t) return []
      if (t.startsWith('/') || /^[a-zA-Z]:\\/.test(t)) return [t]
      return t.split(/[,\s]+/).filter(Boolean)
    })
  const out: Rule[] = []
  for (const tok of lines) {
    const r = detectSingleSmartRule(tok, defaultAction)
    if (r) out.push(r)
  }
  return out
}
