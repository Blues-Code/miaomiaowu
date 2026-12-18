import api as a
import tempfile
tmp=tempfile.TemporaryDirectory()
a.SCORES=tmp.name+"/test.sqlite"
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding,PublicFormat
import base64,json
k=Ed25519PrivateKey.generate()
device='test-unit'
a.devices=lambda:{device:dict(fid='1',public=base64.b64encode(k.public_key().public_bytes(Encoding.Raw,PublicFormat.Raw)))}
def post(kind,**more):
 raw=json.dumps(dict(device=device,time=a.now(),kind=kind,**more)).encode()
 return json.loads(a.control(raw,base64.b64encode(k.sign(raw))))
report=dict(ip='1.1.1.1',node='JMS-A',fixed='',routes=['JMS-A','WgetCloud-B'],delay=800,cold=950,warm=230)
post('status',**report)
files=[dict(filename='smartrealm-alice.yaml',id=1)]
def ask(name):return a.enqueue(dict(action='select',node=name,device=device[:8]),files)
assert ask('DIRECT')==400 and ask('WgetCloud-B')==202 and ask('JMS-A')==409
j=post('wait')
assert j['node']=='WgetCloud-B'
post('status',id=j['id'],**report)
assert 'routes' not in a.display(device,a.reports[device],False)
try:post('status',id=j['id'],**report)
except PermissionError:pass
else:raise AssertionError
try:a.enqueue(dict(action='auto',device=device[:8]),[])
except PermissionError:pass
else:raise AssertionError
print('scope, allowlist, overlapping and replayed requests OK')
def alias(user):
 return a.visible(dict(time=a.now(),network=None,clients={'1':{}}),dict(username=user),files)['clients']['1']['devices'][0].get('alias')
request=dict(device=device[:8],alias='Alice 的 Mac')
assert a.save_alias('alice',files,request)==204 and alias('alice')=='Alice 的 Mac' and alias('other') is None
assert a.save_alias('alice',files,dict(request,alias='x'*33))==400
try:a.save_alias('alice',[],request)
except PermissionError:pass
else:raise AssertionError
assert a.save_alias('alice',files,dict(request,alias=''))==204 and alias('alice')==''
print('alias persistence, account and subscription isolation, validation, clear OK')
