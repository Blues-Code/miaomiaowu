import { translateOutbound } from '@/lib/sublink/translations'
import type { ProxyGroupCategory } from '@/lib/sublink/types'
import type { ProxyProviderConfig } from '@/components/subscribe-files/model'

export type EditableGroup = {
  name: string
  type: string
  proxies: string[]
  use?: string[]
  dialerProxyGroup?: string
}
/** 服务端(MMW 模式)代理集合的节点,按集合名。 */
type MmwNodes = Record<string, { nodes: any[]; prefix: string }>

const mmwNames = (configs: ProxyProviderConfig[]) =>
  configs.filter((c) => c.process_mode === 'mmw').map((c) => c.name)

/** 代理组用到的代理集合:客户端模式写在 use 里,服务端模式以代理组名称出现在 proxies 里。 */
export function usedProviders(
  proxyGroups: EditableGroup[],
  configs: ProxyProviderConfig[]
): Set<string> {
  const mmwProviderNames = mmwNames(configs)
  // 先收集所有被使用的代理集合，提前获取它们的节点名称
  // 这样在过滤 proxies 时可以保留这些节点
  const usedProviderNames = new Set<string>()
  proxyGroups.forEach((group) => {
    // 从 use 属性收集（客户端模式）
    if (group.use) {
      group.use.forEach((provider) => usedProviderNames.add(provider))
    }
    // 从 proxies 属性收集 MMW 代理集合的引用（MMW 模式下代理集合名称作为代理组名称出现在 proxies 中）
    if (group.proxies) {
      group.proxies.forEach((proxy) => {
        if (mmwProviderNames.includes(proxy)) {
          usedProviderNames.add(proxy)
        }
      })
    }
  })
  return usedProviderNames
}

/** 把编辑好的代理组写回订阅配置,直接修改 parsed。 */
export function applyProxyGroups(
  parsed: any,
  input: {
    proxyGroups: EditableGroup[]
    nodes: any[] | undefined
    nodeOrder: number[] | undefined
    configs: ProxyProviderConfig[]
    mmwNodes: MmwNodes
    categories: ProxyGroupCategory[]
  }
) {
  const { proxyGroups, nodes, configs, mmwNodes } = input
  const used = usedProviders(proxyGroups, configs)
  const mmwNodeNames = new Set(
    Object.values(mmwNodes).flatMap((d) =>
      d.nodes.map((n) => d.prefix + n.name)
    )
  )
  writeUsedNodes(parsed, proxyGroups, nodes, input.nodeOrder, mmwNodeNames)
  writeDialerProxies(parsed, proxyGroups, nodes)
  writeProxyGroups(parsed, proxyGroups)
  writePresetRules(parsed, proxyGroups, input.categories)
  removeUnusedMmwProviders(
    parsed,
    mmwNames(configs).filter((name) => !used.has(name))
  )
  writeMmwProviders(parsed, mmwNodes)
  writeProxyProviders(
    parsed,
    configs.filter((c) => used.has(c.name) && c.process_mode !== 'mmw')
  )
}

/** 重新排列节点属性,name、type、server、port 在最前。 */
function reorderProxyProperties(proxy: any) {
  const orderedProxy: any = {}
  // 前4个属性按顺序添加
  if ('name' in proxy) orderedProxy.name = proxy.name
  if ('type' in proxy) orderedProxy.type = proxy.type
  if ('server' in proxy) orderedProxy.server = proxy.server
  // 确保 port 是数字类型，而不是字符串
  if ('port' in proxy) {
    orderedProxy.port =
      typeof proxy.port === 'string' ? parseInt(proxy.port, 10) : proxy.port
  }
  // 添加其他所有属性
  Object.keys(proxy).forEach((key) => {
    if (!['name', 'type', 'server', 'port'].includes(key)) {
      orderedProxy[key] = proxy[key]
    }
  })
  return orderedProxy
}

/** 把代理组用到的节点写进 proxies,按节点管理的顺序排;没用到的只保留服务端代理集合同步来的节点 */
function writeUsedNodes(
  parsed: any,
  proxyGroups: EditableGroup[],
  nodes: any[] | undefined,
  nodeOrder: number[] | undefined,
  mmwNodeNames: Set<string>
) {
  // 收集所有代理组中使用的节点名称
  const usedNodeNames = new Set<string>()
  proxyGroups.forEach((group) => {
    group.proxies.forEach((proxy) => {
      // 只添加实际节点（不是DIRECT、REJECT等特殊节点，也不是其他代理组）
      if (
        !['DIRECT', 'REJECT', 'REJECT-DROP', 'PROXY', 'no-resolve'].includes(
          proxy
        ) &&
        !proxyGroups.some((g) => g.name === proxy)
      ) {
        usedNodeNames.add(proxy)
      }
    })
  })

  // 如果有使用的节点，从nodesQuery获取它们的配置
  if (usedNodeNames.size > 0 && nodes) {
    // 获取使用的节点的Clash配置
    const nodeConfigs: any[] = []
    // 创建节点名称到节点ID的映射（用于后续排序）
    const nodeNameToIdMap = new Map<string, number>()

    nodes.forEach((node: any) => {
      if (usedNodeNames.has(node.node_name) && node.clash_config) {
        try {
          const clashConfig =
            typeof node.clash_config === 'string'
              ? JSON.parse(node.clash_config)
              : node.clash_config
          // 重新排序属性，确保 name, type, server, port 在前4位
          const orderedConfig = reorderProxyProperties(clashConfig)
          nodeConfigs.push(orderedConfig)
          // 记录节点名称到ID的映射
          nodeNameToIdMap.set(node.node_name, node.id)
        } catch (e) {
          console.error(`解析节点 ${node.node_name} 的配置失败:`, e)
        }
      }
    })

    // 应用节点排序：根据用户配置的 node_order 对节点进行排序
    if (nodeConfigs.length > 0 && nodeOrder) {
      // 创建节点ID到排序位置的映射
      const orderMap = new Map<number, number>()
      nodeOrder.forEach((id, index) => orderMap.set(id, index))

      // 按照 node_order 排序节点配置
      nodeConfigs.sort((a, b) => {
        const aId = nodeNameToIdMap.get(a.name)
        const bId = nodeNameToIdMap.get(b.name)

        const aOrder =
          aId !== undefined ? (orderMap.get(aId) ?? Infinity) : Infinity
        const bOrder =
          bId !== undefined ? (orderMap.get(bId) ?? Infinity) : Infinity

        return aOrder - bOrder
      })
    }

    // 更新proxies部分
    if (nodeConfigs.length > 0) {
      // 保留现有的proxies中不在usedNodeNames中的节点
      const existingProxies = parsed.proxies || []

      // 合并：使用新的节点配置，添加现有但未使用的节点
      const updatedProxies = [...nodeConfigs]

      // 只保留 MMW 代理集合的节点，移除其他未使用的节点
      existingProxies.forEach((proxy: any) => {
        if (
          !usedNodeNames.has(proxy.name) &&
          !updatedProxies.some((p) => p.name === proxy.name)
        ) {
          // 只有 MMW 节点才保留（因为它们是通过代理集合同步的）
          if (mmwNodeNames.has(proxy.name)) {
            updatedProxies.push(reorderProxyProperties(proxy))
          }
          // 其他未使用的节点不再保留，会从 proxies 列表中移除
        }
      })

      parsed.proxies = updatedProxies
    }
  } else {
    // 如果没有使用的节点，保留原有的proxies或设置为空数组
    if (!parsed.proxies) {
      parsed.proxies = []
    }
  }
}

/** 链式代理:给节点写上 dialer-proxy,并生成中转组 */
function writeDialerProxies(
  parsed: any,
  proxyGroups: EditableGroup[],
  nodes: any[] | undefined
) {
  // 处理链式代理：根据代理组的 dialerProxyGroup 配置添加 dialer-proxy
  if (parsed.proxies && Array.isArray(parsed.proxies)) {
    const nodeProtocolMap = new Map<string, string>()
    const nodeIDToName = new Map<number, string>()
    const nodeNameToChainID = new Map<string, number | null | undefined>()
    if (nodes) {
      nodes.forEach((node: any) => {
        nodeProtocolMap.set(node.node_name, node.protocol)
        nodeIDToName.set(node.id, node.node_name)
        nodeNameToChainID.set(node.node_name, node.chain_proxy_node_id)
      })
    }

    // 为有 chain_proxy_node_id 的链式代理节点注入 dialer-proxy
    parsed.proxies.forEach((proxy: any) => {
      const chainID = nodeNameToChainID.get(proxy.name)
      if (chainID) {
        const targetName = nodeIDToName.get(chainID)
        if (targetName) {
          proxy['dialer-proxy'] = targetName
        }
      }
    })

    // 中转组：为有 relay_group_node_ids 的节点注入 dialer-proxy，按组名去重生成代理组
    if (nodes) {
      const relayGroupMap = new Map<
        string,
        { name: string; proxies: string[] }
      >()
      nodes.forEach((node: any) => {
        if (node.relay_group_name && node.relay_group_node_ids?.length > 0) {
          const proxy = parsed.proxies.find(
            (p: any) => p.name === node.node_name
          )
          if (proxy && !proxy['dialer-proxy']) {
            proxy['dialer-proxy'] = node.relay_group_name
          }
          if (!relayGroupMap.has(node.relay_group_name)) {
            const groupProxies = node.relay_group_node_ids
              .map((id: number) => nodeIDToName.get(id))
              .filter(Boolean) as string[]
            if (groupProxies.length > 0) {
              relayGroupMap.set(node.relay_group_name, {
                name: node.relay_group_name,
                proxies: groupProxies,
              })
            }
          }
        }
      })
      if (relayGroupMap.size > 0) {
        if (!parsed['proxy-groups']) parsed['proxy-groups'] = []
        relayGroupMap.forEach((rg) => {
          parsed['proxy-groups'].push({
            name: rg.name,
            type: 'url-test',
            proxies: rg.proxies,
            url: 'http://www.gstatic.com/generate_204',
            interval: 300,
            tolerance: 50,
          })
        })
      }
    }

    for (const group of proxyGroups) {
      if (!group.dialerProxyGroup) continue
      if (!proxyGroups.some((g) => g.name === group.dialerProxyGroup)) continue

      const nodeNames = new Set(
        group.proxies.filter((p): p is string => p !== undefined)
      )
      parsed.proxies = parsed.proxies.map((proxy: any) => {
        if (nodeNames.has(proxy.name)) {
          const protocol = nodeProtocolMap.get(proxy.name)
          if (protocol && protocol.includes('⇋')) return proxy
          return { ...proxy, 'dialer-proxy': group.dialerProxyGroup }
        }
        return proxy
      })
    }
  }
}

/** 写回代理组,保留原有属性 */
function writeProxyGroups(parsed: any, proxyGroups: EditableGroup[]) {
  // 更新代理组，保留 use 字段
  if (parsed && parsed['proxy-groups']) {
    parsed['proxy-groups'] = proxyGroups.map((group) => {
      const groupConfig: any = {
        ...group, // 保留所有原始属性（如 url, interval, strategy 等）
        proxies: group.proxies, // 更新 proxies
      }
      // 保留 use 字段（代理集合引用）
      if (group.use && group.use.length > 0) {
        groupConfig.use = group.use
      }
      // 保存中转代理组配置
      if (group.dialerProxyGroup) {
        groupConfig['dialer-proxy-group'] = group.dialerProxyGroup
      }
      delete groupConfig.dialerProxyGroup
      return groupConfig
    })
  }
}

/** 给用户添加的预置代理组补上规则和规则集 */
function writePresetRules(
  parsed: any,
  proxyGroups: EditableGroup[],
  proxyGroupCategories: ProxyGroupCategory[]
) {
  // 为预置代理组添加 rules 和 rule-providers
  if (proxyGroupCategories.length > 0 && proxyGroups.length > 0) {
    // 创建代理组名称到分类的映射
    const categoryMap = new Map(
      proxyGroupCategories.map((cat) => [cat.group_label, cat])
    )

    // 收集需要添加的分类（只包含用户添加的预置代理组）
    const selectedCategories: string[] = []
    proxyGroups.forEach((group) => {
      const category = categoryMap.get(group.name)
      if (category) {
        selectedCategories.push(category.name)
      }
    })

    if (selectedCategories.length > 0) {
      // 构建 rule-providers
      const ruleProviders: Record<string, any> = parsed['rule-providers'] || {}

      for (const categoryName of selectedCategories) {
        const category = proxyGroupCategories.find(
          (c) => c.name === categoryName
        )
        if (!category) continue

        // 添加 site rule providers
        for (const provider of category.site_rules) {
          if (!ruleProviders[provider.key]) {
            ruleProviders[provider.key] = {
              type: provider.type,
              format: provider.format,
              behavior: provider.behavior,
              url: provider.url,
              path: provider.path,
              interval: provider.interval,
            }
          }
        }

        // 添加 IP rule providers
        for (const provider of category.ip_rules) {
          if (!ruleProviders[provider.key]) {
            ruleProviders[provider.key] = {
              type: provider.type,
              format: provider.format,
              behavior: provider.behavior,
              url: provider.url,
              path: provider.path,
              interval: provider.interval,
            }
          }
        }
      }

      parsed['rule-providers'] = ruleProviders

      // 构建 rules（domain-based 规则在前，IP-based 规则在后）
      const existingRules: string[] = parsed.rules || []
      const newRules: string[] = []

      // 先添加 site rules（domain-based）
      for (const categoryName of selectedCategories) {
        const category = proxyGroupCategories.find(
          (c) => c.name === categoryName
        )
        if (!category || !category.rule_name) continue

        const outbound =
          category.group_label || translateOutbound(category.rule_name)

        // Site rules
        for (const provider of category.site_rules) {
          const ruleStr = `RULE-SET,${provider.key},${outbound}`
          if (!existingRules.includes(ruleStr) && !newRules.includes(ruleStr)) {
            newRules.push(ruleStr)
          }
        }
      }

      // 再添加 IP rules
      for (const categoryName of selectedCategories) {
        const category = proxyGroupCategories.find(
          (c) => c.name === categoryName
        )
        if (!category || !category.rule_name) continue

        const outbound =
          category.group_label || translateOutbound(category.rule_name)

        // IP rules
        for (const provider of category.ip_rules) {
          const ruleStr = `RULE-SET,${provider.key},${outbound},no-resolve`
          if (!existingRules.includes(ruleStr) && !newRules.includes(ruleStr)) {
            newRules.push(ruleStr)
          }
        }
      }

      // 合并新规则到现有规则中（插入到 MATCH 规则之前）
      const matchRuleIndex = existingRules.findIndex((r) =>
        r.startsWith('MATCH,')
      )
      if (matchRuleIndex >= 0) {
        // 在 MATCH 规则之前插入新规则
        parsed.rules = [
          ...existingRules.slice(0, matchRuleIndex),
          ...newRules,
          ...existingRules.slice(matchRuleIndex),
        ]
      } else {
        // 如果没有 MATCH 规则，追加到末尾
        parsed.rules = [...existingRules, ...newRules]
      }
    }
  }
}

/** 清理不再使用的服务端代理集合留下的代理组和节点 */
function removeUnusedMmwProviders(parsed: any, unusedMmwProviders: string[]) {
  // 清理不再使用的 MMW 代理集合的自动创建代理组和节点
  if (unusedMmwProviders.length > 0 && parsed['proxy-groups']) {
    // 删除自动创建的代理组（名称与代理集合相同的代理组）
    parsed['proxy-groups'] = parsed['proxy-groups'].filter((group: any) => {
      if (unusedMmwProviders.includes(group.name)) {
        console.log(`[MMW清理] 删除不再使用的代理组: ${group.name}`)
        return false
      }
      return true
    })

    // 删除这些代理集合的节点（根据前缀匹配）
    if (parsed.proxies && Array.isArray(parsed.proxies)) {
      // 构建需要清理的节点前缀列表
      const prefixesToRemove: string[] = []
      for (const providerName of unusedMmwProviders) {
        // 根据代理集合名称计算前缀
        let namePrefix = providerName
        if (providerName.includes('-')) {
          namePrefix = providerName.substring(0, providerName.indexOf('-'))
        }
        const prefix = `〖${namePrefix}〗`
        prefixesToRemove.push(prefix)
      }

      // 过滤掉匹配这些前缀的节点
      const beforeCount = parsed.proxies.length
      parsed.proxies = parsed.proxies.filter((proxy: any) => {
        const proxyName = proxy.name || ''
        for (const prefix of prefixesToRemove) {
          if (proxyName.startsWith(prefix)) {
            console.log(`[MMW清理] 删除节点: ${proxyName}`)
            return false
          }
        }
        return true
      })
      const removedCount = beforeCount - parsed.proxies.length
      if (removedCount > 0) {
        console.log(`[MMW清理] 共删除 ${removedCount} 个节点`)
      }
    }
  }
}

/** 服务端代理集合:节点直接写进配置,每个集合对应一个代理组 */
function writeMmwProviders(parsed: any, mmwNodesMap: MmwNodes) {
  // 处理 MMW 模式的代理集合（与获取订阅逻辑一致）
  if (Object.keys(mmwNodesMap).length > 0) {
    // 1. 更新使用 MMW 代理集合的代理组
    parsed['proxy-groups'] = parsed['proxy-groups'].map((group: any) => {
      const groupConfig: any = { ...group }

      if (group.use && group.use.length > 0) {
        const newUse: string[] = []
        const mmwGroupNames: string[] = []

        group.use.forEach((providerName: string) => {
          if (mmwNodesMap[providerName]) {
            // MMW 模式：添加代理组名称（而非节点名称）
            mmwGroupNames.push(providerName)
          } else {
            // 非 MMW 模式：保留 use 引用
            newUse.push(providerName)
          }
        })

        // 添加 MMW 代理组名称到 proxies
        if (mmwGroupNames.length > 0) {
          groupConfig.proxies = [
            ...(groupConfig.proxies || []),
            ...mmwGroupNames,
          ]
        }

        // 只保留非 MMW 的 use 引用
        if (newUse.length > 0) {
          groupConfig.use = newUse
        } else {
          delete groupConfig.use
        }
      }

      return groupConfig
    })

    // 2. 为每个 MMW 代理集合创建或更新对应的代理组
    const mmwGroupsToAdd: any[] = []
    for (const [providerName, data] of Object.entries(mmwNodesMap)) {
      const nodeNames = data.nodes.map((node: any) => data.prefix + node.name)

      // 检查是否已存在同名代理组
      const existingGroupIndex = parsed['proxy-groups']?.findIndex(
        (g: any) => g.name === providerName
      )

      if (existingGroupIndex >= 0) {
        // 更新已存在的代理组的 proxies
        parsed['proxy-groups'][existingGroupIndex].proxies = nodeNames
      } else {
        // 创建新代理组（类型为 url-test）
        mmwGroupsToAdd.push({
          name: providerName,
          type: 'url-test',
          url: 'http://www.gstatic.com/generate_204',
          interval: 300,
          tolerance: 50,
          proxies: nodeNames,
        })
      }
    }

    // 3. 将新创建的 MMW 代理组追加到 proxy-groups 末尾
    if (mmwGroupsToAdd.length > 0) {
      parsed['proxy-groups'] = [...parsed['proxy-groups'], ...mmwGroupsToAdd]
    }

    // 4. 添加 MMW 节点到 proxies
    for (const [, data] of Object.entries(mmwNodesMap)) {
      data.nodes.forEach((node: any) => {
        const prefixedNode = reorderProxyProperties({
          ...node,
          name: data.prefix + node.name,
        })
        // 检查是否已存在同名节点
        const existingIndex = parsed.proxies?.findIndex(
          (p: any) => p.name === prefixedNode.name
        )
        if (existingIndex >= 0) {
          parsed.proxies[existingIndex] = prefixedNode
        } else {
          parsed.proxies.push(prefixedNode)
        }
      })
    }
  }
}

/** 客户端代理集合:写成 proxy-providers */
function writeProxyProviders(
  parsed: any,
  nonMmwProviders: ProxyProviderConfig[]
) {
  // 只为非 MMW 代理集合生成 proxy-providers 配置
  if (nonMmwProviders.length > 0) {
    const providers: Record<string, any> = {}
    nonMmwProviders.forEach((config) => {
      const providerConfig: Record<string, any> = {
        type: config.type || 'http',
        path: `./proxy_providers/${config.name}.yaml`,
        // 不写 token:文件会下发给多台设备,访问凭证由服务端下发时按设备签发
        url: `/api/proxy-provider/${config.id}`,
        interval: config.interval || 3600,
      }
      if (config.health_check_enabled) {
        providerConfig['health-check'] = {
          enable: true,
          url: config.health_check_url || 'http://www.gstatic.com/generate_204',
          interval: config.health_check_interval || 300,
        }
      }
      providers[config.name] = providerConfig
    })
    if (Object.keys(providers).length > 0) {
      parsed['proxy-providers'] = providers
    }
  }
}

/** 找出规则里引用、但配置里没有的代理组或节点。 */
export function validateRulesNodes(parsedConfig: any) {
  const rules = parsedConfig.rules || []
  const proxyGroupNames = new Set(
    parsedConfig['proxy-groups']?.map((g: any) => g.name) || []
  )
  const proxyNames = new Set(
    parsedConfig.proxies?.map((p: any) => p.name) || []
  )

  // 添加特殊节点
  proxyGroupNames.add('DIRECT')
  proxyGroupNames.add('REJECT')
  proxyGroupNames.add('REJECT-DROP')
  proxyGroupNames.add('PROXY')
  proxyGroupNames.add('no-resolve')

  const missingNodes = new Set<string>()

  // 检查每条规则
  rules.forEach((rule: any, _index: number) => {
    let nodeName: string | null = null

    if (typeof rule === 'string') {
      // 字符串格式的规则: "DOMAIN-SUFFIX,google.com,PROXY_GROUP"
      const parts = rule.split(',')
      if (parts.length < 2) return
      nodeName = parts[parts.length - 1].trim()
    } else if (typeof rule === 'object' && rule !== null) {
      // 对象格式的规则，查找可能的节点字段
      nodeName = rule.target || rule.group || rule.proxy || rule.ruleset
    } else {
      return
    }

    // 如果节点名称不在 proxy-groups 和 proxies 中，添加到缺失列表
    if (
      nodeName &&
      !proxyGroupNames.has(nodeName) &&
      !proxyNames.has(nodeName)
    ) {
      console.log(`[validateRulesNodes] 发现缺失节点: "${nodeName}"`)
      missingNodes.add(nodeName)
    }
  })

  return {
    missingNodes: Array.from(missingNodes),
  }
}
