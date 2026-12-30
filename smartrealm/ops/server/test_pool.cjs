// 直接执行订阅脚本模板 pool.js，检查生成的选路配置。运行：node test_pool.cjs
const assert = require('node:assert/strict'), vm = require('node:vm'), fs = require('node:fs')
const main = vm.runInNewContext(fs.readFileSync(__dirname + '/pool.js', 'utf8') + ';main')
const render = (proxies) => JSON.parse(JSON.stringify(main({ proxies })))

const exit = { name: 'SmartRealm-Alice', type: 'vless', network: 'ws', port: 443, server: '192.0.2.10', tls: true, uuid: 'sample', 'ws-opts': {} }
const j = { name: 'JMS-any@new.example', type: 'ss', server: 'a.test', port: 80 }
const own = { name: '自建中转', type: 'ss', server: 'c.test', port: 8443 }
const w = { name: 'WgetCloud-任意地区 36', type: 'trojan', server: 'b.test', port: 443 }

// 固定出口缺失、重复、地址不对，或没有可用线路时，一律拒绝，不能退回直连
for (const proxies of [[j, w], [exit, exit, j], [exit], [{ ...exit, server: 'other' }, j], [exit, { ...w, type: 'direct' }]])
  assert.equal(render(proxies).rules[0], 'MATCH,REJECT')

// 每条线路都以固定出口结尾，重名的线路也要分开
for (const hops of [[j], [w], [own], [j, w, own], [j, w, { ...j, name: 'JMS-next@new.example' }]]) {
  const c = render([...hops, exit]), g = c['proxy-groups'][0]
  assert.equal(new Set(g.proxies).size, hops.length)
  assert.equal(c.rules[0], 'MATCH,SmartRealm')
  for (const name of g.proxies) {
    const end = c.proxies.find((p) => p.name === name)
    assert.equal(end.server, exit.server)
    assert.ok(c.proxies.find((p) => p.name === end['dialer-proxy']))
  }
}

// 到达回执：每个人的标签不同，不认识的用户没有
const ids = { Carol: 'ce03', dave: 'da04', bob: 'e302', alice: 'd3e0' }
for (const user of [...Object.keys(ids), 'unknown']) {
  const c = render([{ ...exit, name: 'SmartRealm-SmartRealm-' + user }, j, w])
  const [primary, ...extra] = c['proxy-groups']
  assert.deepEqual([primary.interval, primary.timeout, primary.tolerance], [60, 5000, 200])
  assert.equal(new Set(extra.map((g) => g.url)).size, ids[user] ? 2 : 0)
  for (const g of extra) {
    assert.ok(g.url.includes('?sr=' + ids[user] + ':'))
    assert.ok(g.hidden && !g.lazy && g.interval === 300 && g.proxies[0].endsWith(' → SmartRealm'))
  }
}
console.log('pool.js OK')
