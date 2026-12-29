// pool.pre-beacon 是加入到达回执之前的模板。dns、sniffer、tun、容差等是之后有意的改动，不在这里比较。
const assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs')
const render=(file,user)=>JSON.parse(JSON.stringify(vm.runInNewContext(fs.readFileSync(__dirname+'/'+file,'utf8')+';main')({proxies:[
{name:'SmartRealm-SmartRealm-'+user,type:'vless',network:'ws',port:443,server:'192.0.2.10',tls:true,uuid:'fake','ws-opts':{}},
{name:'JMS-a@c38s2.example',type:'ss',server:'example.com',port:80},
{name:'WgetCloud-🇭🇰 香港 01',type:'ss',server:'example.com',port:80}]})))
const ids={Carol:'ce03',dave:'da04',bob:'e302',alice:'d3e0'};
for(let user of [...Object.keys(ids),'unknown']){
 const a=render('pool.pre-beacon',user),b=render('pool.js',user)
 const [primary,...extra]=b['proxy-groups']
 if(ids[user]){
 assert.equal(extra.length,2)
 assert.equal(new Set(extra.map(g=>g.url)).size,2)
 for(let g of extra){assert(g.url.includes('?sr='+ids[user]+':'));assert(g.hidden&&!g.lazy&&g.interval===300);assert(g.proxies[0].endsWith(' → SmartRealm'))}
 }else assert.deepEqual(extra,[])
 assert.equal(primary.tolerance,200)
 assert.deepEqual({...a['proxy-groups'][0],tolerance:200},primary)
 assert.deepEqual(a.proxies,b.proxies)
 assert.deepEqual(a.rules,b.rules)
}
console.log('4 unique receipt labels, primary unchanged, unknown denied')
