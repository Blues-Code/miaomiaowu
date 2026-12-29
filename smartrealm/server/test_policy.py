from usage import *
import subprocess
base=BASE.read_text()
d=sqlite3.connect(':memory:')
d.execute('create table override_scripts(id,username,content,enabled,hook,updated_at)')
d.executemany("insert into override_scripts values (?,?,?,1,'post_fetch',null)",[(i,u,base) for i,u in OWNERS])
assert policy('Mihomo · 固定出口 192.0.2.10 · 动态全量择快 · 90 秒探测 / 6 秒超时 · 容差 50 ms\nnote')==[90,6,50]
assert policy('Mihomo · 固定出口 192.0.2.10 · 动态全量择快 · 60 秒探测 / 5 秒超时')==DEFAULT==[60,5,200]
assert not policy('Mihomo · 固定出口 192.0.2.10 · 动态全量择快 · 1 秒探测 / 6 秒超时')
assert update_policy(d,{'alice':[90,6,50]})
script=d.execute('select content from override_scripts').fetchone()[0]
subprocess.run(['node'],input=script+"""
for (const user of ['alice','bob','Carol','dave']){
const out=main({proxies:[{name:'SmartRealm-x-'+user,type:'vless',network:'ws',port:443,server:'192.0.2.10',tls:true,uuid:'sample','ws-opts':{}},{name:'JMS-a',type:'ss',server:'a.test',port:80}]})
const g=out['proxy-groups'][0]
if([g.interval,g.timeout,g.tolerance].join()!==(user==='alice'?'90,6000,50':'60,5000,200')||out.proxies[1].server!=='192.0.2.10')throw Error(user)
}
""",text=True,check=True)
assert update_policy(d,{})
assert d.execute('select distinct content from override_scripts').fetchall()==[(base,)]
broken=base.replace('timeout:5000,interval:60','timeout:timing[1]*1000,interval:timing[0]')
d.execute('update override_scripts set content=?',(broken,))
assert update_policy(d,{'alice':[90,6,50]})
assert d.execute('select distinct content from override_scripts').fetchall()==[(script,)]
d.execute("update override_scripts set content='custom'")
assert not update_policy(d,{'alice':[80,3,10]})
print('policy isolation, fixed exit, restore, broken rendering, drift OK')
