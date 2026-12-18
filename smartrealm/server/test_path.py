import api as a,quality,tempfile,socket,json,threading
from pathlib import Path
from unittest.mock import patch
tmp=tempfile.TemporaryDirectory()
a.SCORES=tmp.name+'/test.db'
a.now=lambda:100000
a.reports['mac']={'node':'JMS-a','routes':['JMS-a'],'ip':a.ops.TARGET,'received':100000}
assert a.path_start('mac')==202 and a.path_start('mac')==409
job=a.jobs['mac']
job['state']='working'
def step(i,source=a.ops.TARGET):
 return a.path_control('mac',dict(id=job['id'],kind='pathStep',index=i),source)
def reject(f):
 try:f()
 except (ValueError,PermissionError):return
 raise AssertionError
reject(lambda:step(0,'1.1.1.1'))
reject(lambda:step(-1))
reject(lambda:step(16))
reject(lambda:step('https://bad.invalid'))
def finish():
 a.path_control('mac',dict(id=job['id'],kind='pathFinish',ip=a.ops.TARGET,node='JMS-a',times=[600]*16),a.ops.TARGET)
reject(finish)
with tempfile.TemporaryDirectory() as folder,socket.socket(socket.AF_UNIX) as sock:
 addr=folder+'/test'
 sock.bind(addr);sock.listen()
 def serve():
  for _ in range(16):
   conn,_=sock.accept()
   quality.path_step(conn,int(conn.recv(16)[5:]))
 orig=socket.socket.connect
 th=threading.Thread(target=serve,daemon=True)
 with patch.object(socket.socket,'connect',lambda self,_:orig(self,addr)),patch.object(quality,'fetch',return_value=(b'',[204,2,4,30,31])) as fetch:
  # connect to the test socket only
  th.start()
  for i in range(16):assert json.loads(step(i))['index']==i
  th.join()
  assert [c.args[0] for c in fetch.call_args_list]==[r[0] for r in quality.SITES.values()]
reject(lambda:step(0))
finish()
assert len(a.path_runs['mac']['rows'])==16
assert job['state']=='done'
reject(finish)
print('16 fixed targets; source, bounds, replay and incomplete result guards OK')

for t,v,c in [(100001,1,200),(101800,900,403),(103600,1200,0)]:
 data=a.path_history('mac',dict(time=t,rows={'Claude':dict(code=c,total=v)}))
assert data['rows']['Claude']['week']==dict(count=3,responses=2,ok=1,median=750,p95=900)
print('half-hour dedup, response / success split and p95 OK')
