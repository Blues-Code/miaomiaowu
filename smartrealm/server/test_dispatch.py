import api as a,operations as o,tempfile
with tempfile.TemporaryDirectory() as tmp:
 a.SCORES=tmp+'/test.sqlite'
 t=1800000000
 a.now=lambda:t
 def rank(ms,dev='A'):
    return a.ranking(dev,['JMS-A'],{'JMS-A':[[t-60*(len(ms)-i-1),v] for i,v in enumerate(ms)]})['JMS-A']
 assert rank([500,0,0,0])['until']==t+900
 assert 'until' not in rank([500]*5,'B')
 t+=840
 assert 'until' in rank([500,500])
 t+=60
 assert 'until' in rank([501])
 t+=60
 assert 'until' not in rank([501])
 with o.session(a.SCORES) as db:
    assert [e['kind'] for e in o.view(db,'A',t)['events']]==['recovered','open']
    assert not o.view(db,'B',t)['events']
    r=dict(node='JMS-A',ip='1.1.1.1',delay=980)
    o.record(db,'A',r,{},t,'')
    o.record(db,'A',dict(r,ip=o.TARGET,node='JMS-B',delay=802),{},t+1,'')
    assert o.view(db,'A',t)['changes']==1
    assert {'verified','exit','changed'}<={e['kind'] for e in o.view(db,'A',t)['events']}
    o.update_policy(db,'A',dict(o.DEFAULTS,profile='home'),['JMS-A'],t)
 assert rank([500])['count']==1
 print('circuit expiry, double recovery, device/profile isolation, IP and switch history OK')
 with o.session(a.SCORES) as db:
    x=dict(name='JMS',total=1000,download=100,upload=0,traffic_mode='both',url='redact',last_sync_at='2026-12-17T01:00:00Z')
    assert 'url' not in o.vendors(db,[x])[0]
    assert o.vendors(db,[dict(x,download=200,last_sync_at='2026-12-18T01:00:00Z')])[0]['days']==8
    assert not o.vendors(db,[dict(x,download=20)])[0].get('days')
    o.record(db,'A',r,{'business':{k:[204,2,50,60,63] for k in o.SITES}},t,'business')
    assert len(o.view(db,'A',t)['business'])==len(o.SITES)
    o.record(db,'A',r,{'business':{k:[403,2,50,60,63] for k in o.BASE_SITES}},t+1,'business')
    assert len(o.view(db,'A',t+1)['business'])==6
    try:o.record(db,'A',r,{'business':{'unknown':[204,2,50,60,63]}},t+2,'business')
    except ValueError:pass
    else:raise AssertionError('unknown site')
    assert not o.view(db,'B',t)['business']
 print('vendor redaction, quota reset, estimate and service visibility OK')
