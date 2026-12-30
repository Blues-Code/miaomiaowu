/** 写在代理组后面的附加选项。 */
const OPTIONS = new Set(['no-resolve', 'src'])

/** 对象格式的规则里,可能写着代理组的字段。 */
const FIELDS = ['target', 'group', 'proxy', 'ruleset']

/** 代理组在第几段:一般是最后一段,后面带附加选项时要往前找。 */
function targetIndex(parts: string[]): number {
  // MATCH 没有匹配内容,第二段就是代理组;其他规则至少到第三段
  const first = parts[0].trim().toUpperCase() === 'MATCH' ? 1 : 2
  let index = parts.length - 1
  while (index > first && OPTIONS.has(parts[index].trim())) index--
  return index
}

/** 取出一条规则指向的代理组或节点;认不出时返回 null。 */
export function getRuleTarget(rule: any): string | null {
  if (typeof rule === 'string') {
    const parts = rule.split(',')
    return parts.length < 2 ? null : parts[targetIndex(parts)].trim()
  }
  if (typeof rule !== 'object' || rule === null) return null
  const field = FIELDS.find((f) => rule[f])
  return field ? rule[field] : null
}

/** 换掉一条规则指向的代理组,其余部分(包括 no-resolve)不变。 */
function setRuleTarget(rule: any, target: string): any {
  if (typeof rule === 'string') {
    const parts = rule.split(',')
    parts[targetIndex(parts)] = target
    return parts.join(',')
  }
  const field = FIELDS.find((f) => rule[f])
  return field ? { ...rule, [field]: target } : rule
}

/** 返回一个判断函数:规则指向的代理组或节点在配置里是否不存在。 */
export function missingTargetChecker(config: any): (rule: any) => boolean {
  const known = new Set<string>([
    'DIRECT',
    'REJECT',
    'REJECT-DROP',
    'PROXY',
    'no-resolve',
    ...(config['proxy-groups']?.map((g: any) => g.name) || []),
    ...(config.proxies?.map((p: any) => p.name) || []),
  ])
  return (rule) => {
    const target = getRuleTarget(rule)
    return Boolean(target) && !known.has(target as string)
  }
}

/** 把所有指向不存在代理组的规则改成指向 target。 */
export function replaceMissingTargets(config: any, target: string): any[] {
  const isMissing = missingTargetChecker(config)
  return (config.rules || []).map((rule: any) =>
    isMissing(rule) ? setRuleTarget(rule, target) : rule
  )
}

type Group = {
  name: string
  proxies?: string[]
  dialerProxyGroup?: string
}

/** 代理组改名:组本身、其他组的成员和中转设置一起改。 */
export function renameGroup<T extends Group>(
  groups: T[],
  from: string,
  to: string
): T[] {
  const swap = (name: any) => (name === from ? to : name)
  return groups.map((group: any) => {
    const next = { ...group, name: swap(group.name) }
    if (Array.isArray(group.proxies)) next.proxies = group.proxies.map(swap)
    for (const key of ['dialerProxyGroup', 'dialer-proxy-group'])
      if (group[key] === from) next[key] = to
    return next
  })
}

/** 在整份配置里给代理组改名,包括规则和节点的中转。 */
export function renameGroupInConfig(config: any, from: string, to: string) {
  const next = { ...config }
  if (Array.isArray(config['proxy-groups']))
    next['proxy-groups'] = renameGroup(config['proxy-groups'], from, to)
  if (Array.isArray(config.rules))
    next.rules = config.rules.map((rule: any) =>
      getRuleTarget(rule) === from ? setRuleTarget(rule, to) : rule
    )
  if (Array.isArray(config.proxies))
    next.proxies = config.proxies.map((proxy: any) =>
      proxy?.['dialer-proxy'] === from
        ? { ...proxy, 'dialer-proxy': to }
        : proxy
    )
  return next
}
