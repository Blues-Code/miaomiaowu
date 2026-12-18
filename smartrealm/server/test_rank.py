import api as a
from tempfile import TemporaryDirectory
with TemporaryDirectory() as tmp:
 a.SCORES=tmp+'/scores.sqlite'
 stamp=a.now()//60*60
 a.now=lambda: stamp
 def series(ms):return [[stamp-(len(ms)-1-i)*60,x] for i,x in enumerate(ms)]
 h={'JMS-fast':series([800,1400]*5),'JMS-steady':series([900]*10),'JMS-down':series([400]*8+[0,0]),'JMS-new':series([50]*4)}
 h['JMS-fast'][1][1]=800
 def save():return a.ranking('A',list(h),h)
 r=save()
 assert r['JMS-fast']['speed']>r['JMS-steady']['speed']
 assert r['JMS-steady']['stable']>r['JMS-fast']['stable']
 assert r['JMS-down']['reason'] and r['JMS-new']['reason']
 assert r['JMS-steady']['combined']>r['JMS-fast']['combined']
 assert 'combined' not in r['JMS-down'] and 'combined' not in r['JMS-new']
 assert not a.ranking('B',list(h),{})
 assert save()==r
 h['JMS-steady']=[[stamp+1,1]]
 assert save()==r
 a.now=lambda:stamp+86400
 assert not a.ranking('A',list(h),{})
 print('rank, failure, repeated sampling, retention, device isolation OK')
