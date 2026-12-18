const assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs')
const render=(file,user)=>JSON.parse(JSON.stringify(vm.runInNewContext(fs.readFileSync(file,'utf8')+';main')({proxies:[
{name:'SmartRealm-SmartRealm-'+user,type:'vless',network:'ws',port:443,server:'192.0.2.10',tls:true,uuid:'fake','ws-opts':{}},
{name:'JMS-a@c38s2.example',type:'ss',server:'example.com',port:80},
{name:'WgetCloud-🇭🇰 香港 01',type:'ss',server:'example.com',port:80}]})))
for(let user of ['Carol','dave','bob','alice']){
 const a=render('pool.pre-beacon',user),b=render('pool.js',user)
 if(user==='alice'){
 const extra=b['proxy-groups'].splice(1)
 assert.equal(extra.length,2)
 assert.equal(new Set(extra.map(g=>g.url)).size,2)
 for(let g of extra){assert(g.hidden&&!g.lazy&&g.interval===300);assert(g.proxies[0].endsWith(' → SmartRealm'))}
 }
 assert.deepEqual(a,b)
}
console.log('Alice primary unchanged; 3 non-pilot configs unchanged')
