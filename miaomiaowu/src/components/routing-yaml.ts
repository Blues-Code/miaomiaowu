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
