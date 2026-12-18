const assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs')
const main=vm.runInNewContext(fs.readFileSync(__dirname+'/pool.js','utf8')+';main')
const exit={name:'SmartRealm-Alice',type:'vless',network:'ws',port:443,server:'192.0.2.10',tls:true,uuid:'sample','ws-opts':{}}
const j={name:'JMS-any@new.example',type:'ss',server:'a.test',port:80}
const w={name:'WgetCloud-任意地区 36',type:'trojan',server:'b.test',port:443}
for(const proxies of [[j,w],[exit,exit,j],[exit],[{...exit,server:'other'},j],[exit,{...w,type:'direct'}]])assert.equal(main({proxies}).rules[0],'MATCH,REJECT')
for(const hops of [[j],[w],[j,w],[j,w,{...j,name:'JMS-next@new.example'}]]){
 const c=main({proxies:[...hops,exit]})
 const g=c['proxy-groups'][0]
 assert.equal(g.proxies.length,hops.length)
 assert.equal(new Set(g.proxies).size,hops.length)
 assert.equal(c.rules[0],'MATCH,SmartRealm')
 for(const name of g.proxies){
 const end=c.proxies.find(p=>p.name===name)
 assert.equal(end.server,exit.server)
 assert.ok(c.proxies.find(p=>p.name===end['dialer-proxy']))
 }
}
console.log('dynamic addition, removal, SS, duplicate names, invalid exits: OK')
