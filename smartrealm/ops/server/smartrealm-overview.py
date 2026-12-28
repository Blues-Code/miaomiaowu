import os, re
import http.client,json,time,socket
from pathlib import Path
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer

import base64,hashlib,ipaddress,secrets,threading
import sys
sys.path.insert(0,str(Path(__file__).resolve().parent))
import operations as ops
import agent_releases
import computer_hw  # 电脑硬件清单白名单清洗(Agent v0.4.1+ 心跳里的 hw)
from functools import lru_cache
cert_info=lru_cache(maxsize=1)(ops.certificate)
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.exceptions import InvalidSignature
reports={}
guard=threading.Condition()
def devices():
    reg = {}
    for fp in ('/etc/smartrealm-devices.json', '/var/lib/smartrealm-monitor/devices.json'):
        pf = Path(fp)
        if pf.exists():
            try:
                d = json.loads(pf.read_text())
                if isinstance(d, dict):
                    reg.update(d)
            except Exception:
                pass
    return reg

# In-memory, short-lived, single delivery. No URLs, shell commands or credentials.
jobs={}
def now():return int(time.time())
def verify(raw,signature):
    m=json.loads(raw)
    if not isinstance(m,dict) or not isinstance(m.get('device'),str):raise ValueError()
    ident=m['device']
    entry=devices().get(ident)
    if not entry:raise PermissionError()
    Ed25519PublicKey.from_public_bytes(base64.b64decode(entry['public'])).verify(base64.b64decode(signature,validate=True),raw)
    if type(m.get('time'))!=int or abs(now()-m['time'])>60:raise ValueError()
    return ident,entry,m

def route(name):
    return isinstance(name,str) and name.startswith(('JMS-','WgetCloud-')) and 0<len(name)<=100 and name.isprintable()

def number(n):return type(n)==int and 0<=n<=60000

def enqueue(req,files):
    import secrets
    allowed=allowed_files(files)
    match=[i for i,e in devices().items() if i[:8]==req.get('device') and str(e.get('fid')) in allowed]
    if len(match)!=1:raise PermissionError()
    ident=match[0]
    with guard:
        row=reports.get(ident,{})
        if now()-row.get('received',0)>130 or 'routes' not in row:return 409
        old=jobs.get(ident,{})
        if old.get('until',0)>now() and old.get('state') in ('queued','working'):return 409
        action=req['action']
        if action=='fullPath':return path_start(ident)
        if action=='upgrade':
            target_ver=agent_releases.state().get('active','') or ''
            if not target_ver:return 400
            jobs[ident]=dict(id=secrets.token_hex(12),action='upgrade',target=target_ver,node='',state='queued',start=now(),until=now()+20)
            guard.notify_all()
            return 202
        if action=='business':return 400
        name=req.get('node','')
        if action=='select' and name not in row['routes']:return 400
        if action!='select' and name:return 400
        if action=='preferences':
            try:
                with ops.session(SCORES) as db:ops.update_policy(db,ident,req.get('prefs'),row['routes'],now())
            except (ValueError,TypeError):return 400
            return 204
        if action=='business' and old.get('action')=='business' and now()-old.get('start',0)<60:return 429
        if action=='all' and now()-row.get('tested',0)<20:return 429
        jobs[ident]=dict(id=secrets.token_hex(12),action=action,node=name,state='queued',start=now(),until=now()+30)
        guard.notify_all()
        return 202

import sqlite3,math,statistics
from contextlib import closing

SCORES='/var/lib/smartrealm-scores/history.sqlite'
def summarize(samples,minimum,stamp):
    n=len(samples)
    if not n:return None
    good=sorted(ms for _,ms in samples if ms)
    rate=len(good)/n
    mid=statistics.median(good) if good else None
    tail=good[math.ceil(.95*len(good))-1] if good else None
    spread=tail-good[math.floor(.05*len(good))] if good else None
    # Scores retain decimal precision for sorting. The two lists reward different properties.
    speed=100000/(1000+mid) if good else 0
    stable=100*rate**2*100/(100+spread) if good else 0
    last,ms=samples[-1]
    reason=('最近失败' if not ms else '已过期' if stamp-last>180 else '样本不足' if n<minimum else '可用率低' if rate<.9 else '')
    return dict(count=n,failed=n-len(good),median=mid,p95=tail,spread=spread,
                speed=round(speed,4),stable=round(stable,4),reason=reason,last=last)

def ranking(ident,names,history):
    stamp=now()
    start=(stamp//60-1439)*60
    with ops.session(SCORES) as db:
        boundary=ops.settings(db,'boundary:'+ident,{}).get('start',0)
        profile=ops.settings(db,ident,ops.DEFAULTS)['profile']
    scope=ident if profile=='default' else ident+':'+profile
    if not isinstance(history,dict) or not set(history)<=set(names):raise ValueError()
    rows=[]
    for name,values in history.items():
        if not isinstance(values,list) or len(values)>10:raise ValueError()
        for t,ms in values:
            if type(t)!=int or not number(ms):raise ValueError()
            if max(boundary,start)<=t<=stamp+30:rows.append((scope,name,t//60,t,ms))
    samples={k:[] for k in names}
    with closing(sqlite3.connect(SCORES,timeout=2)) as db, db:
        db.execute('''CREATE TABLE IF NOT EXISTS samples(device TEXT,node TEXT,minute INTEGER,ts INTEGER,ms INTEGER,
                      PRIMARY KEY(device,node,minute)) WITHOUT ROWID''')
        db.execute('DELETE FROM samples WHERE minute<?',(start//60,))
        # Keep the first observation in each minute, never the best of repeated manual tests.
        db.executemany('''INSERT INTO samples VALUES(?,?,?,?,?)
            ON CONFLICT(device,node,minute) DO UPDATE SET ts=excluded.ts,ms=excluded.ms
            WHERE excluded.ts<samples.ts''',rows)
        for node,t,ms in db.execute('SELECT node,ts,ms FROM samples WHERE device=? ORDER BY node,minute',(scope,)):
            if node in samples:samples[node].append((t,ms))
    minimum=max(5,math.ceil(.8*max(map(len,samples.values()),default=0)))
    scores={name:summarize(v,minimum,stamp) for name,v in samples.items() if v}
    with ops.session(SCORES) as db:
        ops.apply(db,ident,samples,scores,stamp)
    return scores


NETWORK_DB='file:/usr/local/share/smartrealm-network.db?mode=ro&immutable=1'
links={}
def geo_lookup(ip_obj):
    region=isp=''
    try:
        with closing(sqlite3.connect(NETWORK_DB,uri=True)) as db:
            hit=db.execute('SELECT stop,region,isp FROM geo WHERE start<=? ORDER BY start DESC LIMIT 1',(int(ip_obj),)).fetchone()
            if hit and hit[0]>=int(ip_obj):region,isp=hit[1:]
    except sqlite3.Error:pass
    return region,isp

def save_access_link(ident,data):
    links[ident]=data
    try:
        with ops.session(SCORES) as db:ops.write(db,'access:'+ident,data)
    except Exception:pass

def load_access_link(ident):
    link=links.get(ident)
    if link:return link
    try:
        with ops.session(SCORES) as db:
            saved=ops.settings(db,'access:'+ident,{})
            if isinstance(saved,dict) and (saved.get('source') or saved.get('agentVersion') or saved.get('computer')):
                links[ident]=saved
                return saved
    except Exception:pass
    return None

TRUSTED_PROXY_IPS={x.strip() for x in os.environ.get('SR_TRUSTED_PROXY_IPS','172.18.0.2').split(',') if x.strip()}

def _is_trusted_source(source):
    cand=source.split(',')[-1].strip()
    return cand==ops.TARGET or cand in TRUSTED_PROXY_IPS

def note_direct_source(ident,source):
    if not source:return
    cand=source.split(',')[-1].strip()
    try:
        ip=ipaddress.IPv4Address(cand)
    except ValueError:
        return
    if not ip.is_global or ip.is_multicast or _is_trusted_source(str(ip)):return
    prev=load_access_link(ident) or {}
    if prev.get('source')==str(ip) and now()-int(prev.get('seen',0))<300:return
    region,isp=geo_lookup(ip)
    data=dict(prev,source=str(ip),region=region or prev.get('region',''),isp=isp or prev.get('isp',''),seen=now())
    save_access_link(ident,data)

def access_info(ident,message,source):
    name=message.get('computer')
    if not isinstance(name,str) or not name.strip() or len(name)>128 or not name.isprintable():raise ValueError()
    raw_local=str(message.get('localIp') or '').strip()
    ip=None
    if raw_local:
        try:
            cand=ipaddress.IPv4Address(raw_local)
            if cand.is_global and not cand.is_multicast and str(cand)!=ops.TARGET:
                ip=cand
        except ValueError:
            pass
    if ip is None and source:
        try:
            cand=ipaddress.IPv4Address(source.split(',')[-1].strip())
            if cand.is_global and not cand.is_multicast and str(cand)!=ops.TARGET:
                ip=cand
        except ValueError:
            pass
    prev=load_access_link(ident) or {}
    if message['time']<=prev.get('signed',0):raise ValueError()
    if ip is not None:
        region,isp=geo_lookup(ip)
        if not region and isinstance(message.get('localRegion'),str):
            region=message['localRegion'].strip()[:64]
        if not isp and isinstance(message.get('localIsp'),str):
            isp=message['localIsp'].strip()[:64]
        src_ip=str(ip)
    else:
        src_ip=prev.get('source','')
        region=prev.get('region','')
        isp=prev.get('isp','')
    model_s=message.get('model')
    os_user_s=message.get('osUser')
    extra={}
    if isinstance(model_s,str) and model_s.strip(): extra['model']=model_s.strip()[:64]
    elif prev.get('model'): extra['model']=prev['model']
    if isinstance(os_user_s,str) and os_user_s.strip() and os_user_s.isprintable(): extra['osUser']=os_user_s.strip()[:64]
    elif prev.get('osUser'): extra['osUser']=prev['osUser']
    agent_ver_s=message.get('agentVersion')
    if isinstance(agent_ver_s,str) and agent_ver_s.strip() and agent_ver_s.isprintable(): extra['agentVersion']=agent_ver_s.strip()[:24]
    if 'agentVersion' not in extra and prev.get('agentVersion'): extra['agentVersion']=prev['agentVersion']
    mid_s=message.get('machineId')
    if isinstance(mid_s,str) and mid_s.strip() and mid_s.isprintable(): extra['machineId']=mid_s.strip()[:32]
    if isinstance(message.get('ruleCount'),int) and 0<=message['ruleCount']<=2000: extra['ruleCount']=message['ruleCount']
    elif 'ruleCount' in prev: extra['ruleCount']=prev['ruleCount']
    if isinstance(message.get('proxyCount'),int) and 0<=message['proxyCount']<=500: extra['proxyCount']=message['proxyCount']
    elif 'proxyCount' in prev: extra['proxyCount']=prev['proxyCount']
    rh_s=message.get('ruleHash')
    if isinstance(rh_s,str) and rh_s.strip(): extra['ruleHash']=rh_s.strip()[:16]
    elif prev.get('ruleHash'): extra['ruleHash']=prev['ruleHash']
    # 硬件清单:清洗后整体替换;本次没带(旧版 Agent)或全被清洗掉时保留上次的
    hw=computer_hw.clean_hw(message.get('hw'))
    if hw: extra['hw']=hw
    elif prev.get('hw'): extra['hw']=prev['hw']
    data=dict(computer=name.strip(),source=src_ip,region=region,isp=isp,seen=now(),signed=message['time'],**extra)
    save_access_link(ident,data)
    try:
        notify_rpc({
            'op':'device_sync',
            'device':ident,
            'computer':data.get('computer',''),
            'model':data.get('model',''),
            'osUser':data.get('osUser',''),
            'agentVersion':data.get('agentVersion',''),
            'machineId':data.get('machineId',''),
        },timeout=2)
    except Exception:pass
    latest=''
    try: latest=agent_releases.state().get('active','') or ''
    except Exception: pass
    ack={}
    if latest:
        ack['latestVersion']=latest
    try:
        dev_rec=devices().get(ident) or {}
        dev_fid=dev_rec.get('fid')
        if dev_fid:
            with closing(sqlite3.connect('file:/opt/smartrealm-miaomiaowu/data/traffic.db?mode=ro',uri=True,timeout=2)) as tdb:
                frow=tdb.execute('SELECT selected_tags, updated_at FROM subscribe_files WHERE id=?',(int(dev_fid),)).fetchone()
                ov_ts=tdb.execute('SELECT COALESCE(MAX(updated_at), "") FROM override_scripts WHERE enabled=1').fetchone()[0]
                if frow:
                    stags_raw, f_upd = frow[0] or '[]', str(frow[1] or '')
                    try: stags=json.loads(stags_raw)
                    except Exception: stags=[]
                    if not isinstance(stags, list): stags=[]
                    ext_tags=[t for t in stags if isinstance(t,str) and t and not t.lower().startswith('smartrealm')]
                    ncnt=0
                    if ext_tags:
                        ph=','.join('?'*len(ext_tags))
                        ncnt=tdb.execute(f'SELECT COUNT(*) FROM nodes WHERE enabled=1 AND tag IN ({ph})', ext_tags).fetchone()[0]
                    sig=hashlib.sha256(f'{dev_fid}|{stags_raw}|{f_upd}|{ncnt}|{ov_ts}'.encode()).hexdigest()[:12]
                    ack['subRevision']=sig
                    ack['subSummary']=f'订阅已更新（{len(ext_tags)} 个外部机场 · {ncnt} 节点），请在客户端点击「更新订阅」生效'
    except Exception:
        pass
    return json.dumps(ack, ensure_ascii=False).encode() if ack else b'{}'

path_runs={}
conn_results={}
path_due={}
PATH_INTERVAL=6*3600

def probe_db():
    db=sqlite3.connect(SCORES,timeout=3)
    db.executescript("""
        CREATE TABLE IF NOT EXISTS probes(
          id TEXT PRIMARY KEY,device TEXT,start INTEGER,automatic INTEGER,
          initial_node TEXT,landing TEXT,state TEXT,deadline INTEGER,
          finished INTEGER,node TEXT,exit_ip TEXT,counted INTEGER DEFAULT 0);
        CREATE INDEX IF NOT EXISTS probe_device ON probes(device,start);
        CREATE TABLE IF NOT EXISTS probe_targets(
          probe TEXT,site TEXT,host TEXT,started INTEGER,code INTEGER,server_ms INTEGER,
          total_ms INTEGER,adguard_query_id TEXT,PRIMARY KEY(probe,site));
    """)
    return db

def probe_log(ident):
    with closing(probe_db()) as db:
        total,auto=db.execute('SELECT count(*),coalesce(sum(automatic),0) FROM probes WHERE device=?',(ident,)).fetchone()
        rows=db.execute("""SELECT start,automatic,coalesce(node,initial_node),exit_ip,
            CASE WHEN state='pending' AND deadline<=? THEN 'expired' ELSE state END,counted,
            (SELECT count(*) FROM probe_targets WHERE probe=p.id AND code IS NOT NULL)
            FROM probes p WHERE device=? ORDER BY start DESC LIMIT 20""",(now(),ident))
        return dict(total=total,automatic=auto,recent=[
            dict(start=t,automatic=bool(a),node=n,exit=ip,state=state,counted=bool(c),targets=k)
            for t,a,n,ip,state,c,k in rows])

def path_ready(ident):
    if ident not in path_due:
        with closing(probe_db()) as db:
            start=db.execute('SELECT max(start) FROM probes WHERE device=? AND automatic=1',(ident,)).fetchone()[0]
        path_due[ident]=(start+PATH_INTERVAL if start else 0)
    last=last_path(ident) or {}
    sampled=last.get('sampledAt',last.get('time'))
    return now()>=max(path_due[ident],sampled+PATH_INTERVAL if sampled else 0)

def path_history(ident,run,probe=None):
    t=run['time']
    with closing(sqlite3.connect(SCORES,timeout=3)) as db,db:
        db.execute("""CREATE TABLE IF NOT EXISTS path_history(
            device TEXT,slot INTEGER,stamp INTEGER,site TEXT,code INTEGER,total INTEGER,
            PRIMARY KEY(device,slot,site)) WITHOUT ROWID""")
        db.execute('CREATE INDEX IF NOT EXISTS path_stamp ON path_history(device,stamp)')
        db.execute('BEGIN IMMEDIATE')
        previous=db.execute('SELECT max(stamp) FROM path_history WHERE device=?',(ident,)).fetchone()[0]
        counted=previous is None or t-previous>=PATH_INTERVAL
        run['sampledAt']=t if counted else previous
        if counted:
            db.executemany('INSERT INTO path_history VALUES(?,?,?,?,?,?)',
                [(ident,t,t,key,v['code'],v['total']) for key,v in run['rows'].items()])
        if probe:
            db.execute("UPDATE probes SET state='done',finished=?,node=?,exit_ip=?,counted=? WHERE id=? AND device=?",
                (t,run['node'],run['exit'],counted,probe,ident))
            db.executemany('UPDATE probe_targets SET total_ms=? WHERE probe=? AND site=?',
                [(r['total'],probe,k) for k,r in run['rows'].items()])
        samples={site:[] for site in run['rows']}
        for site,code,ms in db.execute('SELECT site,code,total FROM path_history WHERE device=? ORDER BY total',(ident,)):
            if site in samples:samples[site].append((code,ms))
        for site,values in samples.items():
            good=[ms for code,ms in values if code]
            run['rows'][site]['week']=dict(count=len(values),responses=len(good),
                ok=sum(200<=c<400 for c,_ in values),
                median=round(statistics.median(good)) if good else None,
                p95=good[math.ceil(.95*len(good))-1] if good else None)
        db.execute('CREATE TABLE IF NOT EXISTS path_last(device TEXT PRIMARY KEY,stamp INTEGER,data TEXT)')
        db.execute('INSERT OR REPLACE INTO path_last VALUES(?,?,?)',(ident,t,json.dumps(run)))
    return run

def last_path(ident):
    if ident not in path_runs:
        try:
            with closing(sqlite3.connect(SCORES,timeout=2)) as db:
                row=db.execute('SELECT data FROM path_last WHERE device=?',(ident,)).fetchone()
                if row:path_runs[ident]=json.loads(row[0])
        except sqlite3.OperationalError:pass
    run=path_runs.get(ident)
    return run

path_starts={}

def path_start(ident,automatic=False):
    import secrets
    with guard:
        t=now()
        current=jobs.get(ident,{})
        if current.get('until',0)>t and current.get('state') in ('queued','working'):return 409
        if t-path_starts.get(ident,0)<60:return 429
        row=reports.get(ident,{})
        if t-row.get('received',0)>130 or row.get('ip')!=ops.TARGET or not row.get('routes'):return 409
        probe=secrets.token_hex(12)
        with closing(probe_db()) as db,db:
            db.execute("INSERT INTO probes(id,device,start,automatic,initial_node,landing,state,deadline) VALUES(?,?,?,?,?,?,'pending',?)",
                (probe,ident,t,automatic,row['node'],ops.TARGET,t+45))
        path_starts[ident]=t
        jobs[ident]=dict(action='fullPath',target=ops.TARGET,node='',id=probe,state='queued',start=t,until=t+45)
        guard.notify_all()
        return 202

def path_control(ident,m,source):
    if not _is_trusted_source(source):raise PermissionError()
    kind=m['kind']
    with guard:
        if kind=='pathStart':return json.dumps(dict(status=path_start(ident))).encode()
        job=jobs.get(ident,{})
        if kind=='pathRead':
            return json.dumps(dict(state=job.get('state'),run=last_path(ident))).encode()
        if (job.get('id')!=m.get('id') or job.get('action')!='fullPath' or
                job.get('state')!='working' or job['until']<now()):raise PermissionError()
        steps=job.setdefault('steps',{})
        if kind=='pathFinish':
            times=m['times']
            node=m['node']
            if (node not in reports[ident]['routes'] or m['ip']!=ops.TARGET or
                not isinstance(times,list) or len(times)!=16 or
                not all(type(v)==int and 0<v<=15000 for v in times) or len(steps)!=16 or
                any(not row for row in steps.values()) or
                {r['site'] for r in steps.values()}!=set(ops.SITES)):raise ValueError()
            rows={r['site']:dict(total=times[i],server=r['ms'],code=r['code']) for i,r in steps.items()}
            path_runs[ident]=path_history(ident,dict(time=now(),node=node,exit=ops.TARGET,rows=rows),job['id'])
            job['state']='done'
            return b'{}'
        i=m['index']
        if type(i)!=int or not 0<=i<16 or i in steps:raise ValueError()
        steps[i]=None
        started=now()
    # Never hold the device lock while waiting on an external service.
    with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as peer:
        peer.settimeout(10)
        peer.connect('/var/lib/smartrealm-monitor/request.sock')
        peer.sendall(('path:%02d'%i).encode())
        with peer.makefile('rb') as f:row=json.loads(f.readline(1024))
    if row.get('site') not in ops.SITES or row.get('exit')!=ops.TARGET:raise ValueError()
    with closing(sqlite3.connect(SCORES,timeout=3)) as db,db:
        db.execute('INSERT INTO probe_targets(probe,site,host,started,code,server_ms) VALUES(?,?,?,?,?,?)',
            (job['id'],row['site'],row.get('host'),started,row['code'],row['ms']))
    with guard:steps[i]=row
    return json.dumps(dict(index=i,exit=ops.TARGET)).encode()

def control(raw,signature,source=''):
    ident,entry,m=verify(raw,signature)
    if not str(entry.get('fid','')).isdigit():raise PermissionError()
    if m.get('kind') in ('pathStep','pathFinish','pathStart','pathRead'):
        try:return path_control(ident,m,source)
        except PermissionError:raise
        except OSError as e:raise ValueError() from e
    with guard:
        if m.get('kind')=='access':return access_info(ident,m,source)
        if m.get('kind')=='selfCheck':
            row=reports.get(ident)
            if not row:return b'{}'
            view=display(ident,row,True)
            return json.dumps({k:view[k] for k in ('access','ip','received') if k in view}).encode()
        if m.get('kind')=='wait':
            if m.get('pathVersion')==1 and path_ready(ident):
                if path_start(ident,automatic=True)==202:path_due[ident]=now()+PATH_INTERVAL
            def ready():
                j=jobs.get(ident,{})
                return j.get('state')=='queued' and j['until']>now()
            if guard.wait_for(ready,timeout=20):
                j=jobs[ident]
                j.update(state='working',until=now()+95)
                if j['action']=='fullPath':
                    with closing(sqlite3.connect(SCORES,timeout=3)) as db,db:
                        db.execute('UPDATE probes SET deadline=? WHERE id=?',(j['until'],j['id']))
                return json.dumps(j).encode()
            return b'{}'
        if m.get('kind')=='connections':
            jid=str(m.get('id') or '')
            if jid and isinstance(m.get('data'),dict):
                conn_results[jid]=m['data']
                job=jobs.get(ident)
                if job and job.get('id')==jid:job.update(state='done')
                guard.notify_all()
            return b'{}'
        if m.get('kind')=='decision':
            names=reports.get(ident,{}).get('routes',[])
            with ops.session(SCORES) as db:ops.decision(db,ident,m,m['time'],names)
            return b'{}'
        if m.get('kind')!='status':raise ValueError()
        job=jobs.get(ident)
        if m.get('id') and (not job or job['id']!=m['id'] or job['state']!='working' or job['until']<now()):raise PermissionError()
        if m.get('failed') is True and m.get('id'):
            if job['action']=='fullPath':
                with closing(sqlite3.connect(SCORES,timeout=3)) as db,db:
                    db.execute("UPDATE probes SET state='failed',finished=? WHERE id=?",(now(),job['id']))
            job.update(state='failed')
            return b'{}'
        names=m['routes']
        if not isinstance(names,list) or not 1<=len(names)<=150 or not all(map(route,names)):raise ValueError()
        if m['node'] not in names or m['fixed'] not in names+['']:raise ValueError()
        if not all(number(m[k]) for k in ('delay','cold','warm')):raise ValueError()
        ip=ipaddress.IPv4Address(m['ip'])
        if not ip.is_global:raise ValueError()
        old=reports.get(ident,{})
        if m['time']<old.get('time',0):raise PermissionError()
        result=dict(device=ident[:8],time=m['time'],received=now(),ip=str(ip),routes=names,node=m['node'],fixed=m['fixed'],delay=m['delay'],cold=m['cold'],warm=m['warm'])
        if m.get('id') and job['action']=='all':
            values=m['values']
            if not isinstance(values,dict) or set(values)!=set(names) or not all(map(number,values.values())):raise ValueError()
            result.update(values=values,tested=now())
        elif old.get('routes')==names and 'values' in old:
            result.update(values=old['values'],tested=old['tested'])
        if 'history' in m and str(ip)==ops.TARGET:
            try:result['scores']=ranking(ident,names,m['history'])
            except (sqlite3.Error,ValueError,TypeError):
                result['scoreError']=True
        if m.get('strategy') in ('scored','native','manual'):
            result['strategy']=m['strategy']
        smart_target=None
        with ops.session(SCORES) as db:
            ops.record(db,ident,result,m,m['time'],job['action'] if m.get('id') else '')
            if not m.get('id') and result.get('scores') and not result.get('fixed'):
                smart_target=ops.maybe_smart_pick(db,ident,result['scores'],result['node'],result['fixed'],now())
        reports[ident]=result
        if smart_target and (jobs.get(ident,{}).get('until',0)<=now() or jobs.get(ident,{}).get('state') not in ('queued','working')):
            jobs[ident]=dict(id=secrets.token_hex(12),action='select',node=smart_target,state='queued',start=now(),until=now()+25)
            guard.notify_all()
        if m.get('id'):job.update(state='done')
        elif 'strategy' in result and 'scores' in result:
            return json.dumps({'blocked':[k for k,s in result['scores'].items() if 'until' in s or s['reason']=='已排除'],'choices':{k:[s['combined'],s['last']] for k,s in result['scores'].items() if 'combined' in s}}).encode()
        return b'{}'

def display(ident,row,can_control):
    result={k:row[k] for k in ('device','received','ip','node','delay')}
    if can_control and 'routes' in row:
        result=dict(row)
        if last_path(ident):result['fullPath']=last_path(ident)
        result['pathLog']=probe_log(ident)
        link=load_access_link(ident)
        if link:result['access']=link
        with ops.session(SCORES) as db:result['dispatch']=ops.view(db,ident,now())
        job=jobs.get(ident)
        if job:
            state=job['state']
            if state in ('queued','working') and now()>=job['until']:state='expired'
            result.update(state=state,action=job['action'])
    return result

def record(raw,signature):
    ident,_,msg=verify(raw,signature)
    if set(msg)!={'device','node','time','delay','ip'}:raise ValueError()
    now=int(time.time())
    if type(msg['delay'])!=int or not 0<msg['delay']<=60000:raise ValueError()
    name=msg['node']
    if not isinstance(name,str) or not name.startswith(('JMS-','WgetCloud-')) or len(name)>100:raise ValueError()
    ip=ipaddress.IPv4Address(str(msg['ip']))
    if not ip.is_global:raise ValueError()
    with guard:
        last=reports.get(ident)
        if last and (last['time']>=msg['time'] or now-last['received']<15):raise PermissionError()
        reports[ident]=dict(msg,received=now,ip=str(ip),device=ident[:8])
    return str(ip)

def authorized(path,token):
    conn=http.client.HTTPConnection('127.0.0.1',18881,timeout=4)
    try:
        conn.request('GET','/api/'+path,headers={'MM-Authorization':token})
        r=conn.getresponse()
        if r.status!=200:raise PermissionError()
        data=json.load(r)
        if path=="user/profile" and isinstance(data,dict) and data.get("require_2fa_setup"):
            raise PermissionError()
        return data
    finally:conn.close()

# Receipt-only probe. The label is not a credential and never grants access to the panel.
from urllib.parse import unquote
PILOT={'a7d2': '1', 'e302': '2', 'ce03': '3', 'da04': '4'}
BEACON='/api/smartrealm/overview?sr='
BEACON_DB='/var/lib/smartrealm-scores/receipts.sqlite'

def receipt(path,source):
    if not path.startswith(BEACON) or len(path)>650:return 404
    pilot,_,raw=path[len(BEACON):].partition(':')
    if pilot not in PILOT or not raw:return 404
    # Caddy is the only ingress; never retain request IP, headers or query string.
    if not _is_trusted_source(source):return 403
    name=unquote(raw,errors='strict')
    network=json.loads(Path('/var/lib/smartrealm-monitor/sample.json').read_text()).get('network')
    if not network:return 503
    if name not in {x['provider']+'-'+x['name'] for x in network['lines']}:return 404
    t=now()
    with closing(sqlite3.connect(BEACON_DB,timeout=2)) as db,db:
        db.execute('''CREATE TABLE IF NOT EXISTS receipts(fid TEXT,node TEXT,minute INTEGER,stamp INTEGER,
                      PRIMARY KEY(fid,node,minute)) WITHOUT ROWID''')
        db.execute('DELETE FROM receipts WHERE minute<?',(t//60-1439,))
        db.execute('INSERT OR IGNORE INTO receipts VALUES(?,?,?,?)',(PILOT[pilot],name,t//60,t))
    return 204

def receipt_summary(fid):
    if not Path(BEACON_DB).exists():return []
    with closing(sqlite3.connect('file:'+BEACON_DB+'?mode=ro',uri=True)) as db:
        rows=db.execute('SELECT node,max(stamp),count(*) FROM receipts WHERE fid=? AND minute>=? GROUP BY node ORDER BY 2 DESC,1',(fid,now()//60-1439))
        return [dict(node=n,last=t,minutes=m) for n,t,m in rows]

def alias_key(user,ident):
    return 'alias:'+json.dumps([user,ident])

_ALLOWED_SUB_FILES=({x.strip() for x in os.environ['SR_ALLOWED_SUB_FILES'].split(',') if x.strip()}
    if os.environ.get('SR_ALLOWED_SUB_FILES')
    else {'smartrealm-wei.yaml','smartrealm-guo.yaml','smartrealm-lei.yaml','smartrealm-wang.yaml'})

def allowed_files(files):
    if '*' in _ALLOWED_SUB_FILES:
        return {str(f['id']) for f in files if str(f.get('filename') or '').startswith('smartrealm-') and str(f.get('filename') or '').endswith('.yaml')}
    return {str(f['id']) for f in files if f.get('filename') in _ALLOWED_SUB_FILES}

def save_alias(user,files,req):
    alias=req.get('alias')
    if not isinstance(alias,str) or len(alias)>32 or any(not c.isprintable() for c in alias):return 400
    allowed=allowed_files(files)
    matches=[i for i,v in devices().items() if i[:8]==req.get('device') and v['fid'] in allowed]
    if not user or len(matches)!=1:raise PermissionError()
    with ops.session(SCORES) as db:ops.write(db,alias_key(user,matches[0]),dict(alias=alias.strip()))
    return 204

def visible(data,profile,files):
    if not profile.get('username'):raise PermissionError()
    allowed=allowed_files(files)
    clients={k:v for k,v in data['clients'].items() if k in allowed}
    if not clients:raise PermissionError()
    registry=devices()
    with guard:
        for ident,entry in registry.items():
            fid=entry['fid']
            if fid not in clients:
                continue
            row=reports.get(ident)
            if row:
                device=display(ident,row,True)
                device['offline']=(time.time()-row['received'])>130
            else:
                # Device has not reported since service restart; still expose historical dispatch/timeline!
                with ops.session(SCORES) as db:
                    disp=ops.view(db,ident,now())
                if not disp.get('events') and not entry.get('label') and entry.get('source')!='static':
                    continue
                last_node=''
                last_ip=''
                last_delay=0
                last_time=0
                for ev in disp.get('events') or []:
                    if not last_time and ev.get('time'): last_time=int(ev['time'])
                    if not last_node and ev.get('node'): last_node=str(ev['node'])
                    if not last_ip and ev.get('ip'): last_ip=str(ev['ip'])
                    if not last_delay and ev.get('delay'): last_delay=int(ev['delay'])
                    if last_time and last_node and last_ip and last_delay: break
                device=dict(device=ident[:8],received=last_time,ip=last_ip,node=last_node,delay=last_delay,offline=True,dispatch=disp)
                saved_acc=load_access_link(ident)
                if saved_acc:device['access']=saved_acc
            for mk in ('label','hostname','model','osUser','agentVersion','source','os','arch'):
                if entry.get(mk):device[mk]=entry[mk]
            acc=device.get('access') or load_access_link(ident)
            if isinstance(acc,dict):
                device['access']=acc
                for ak in ('model','osUser','agentVersion'):
                    if acc.get(ak):device[ak]=acc[ak]
                comp=str(acc.get('computer') or '').strip()
                if comp and not re.fullmatch(r'\d{1,3}(?:\.\d{1,3}){3}',comp):
                    if not device.get('label') or re.fullmatch(r'\d{1,3}(?:\.\d{1,3}){3}',str(device.get('label') or '')):
                        device['label']=comp
                    if not device.get('hostname') or re.fullmatch(r'\d{1,3}(?:\.\d{1,3}){3}',str(device.get('hostname') or '')):
                        device['hostname']=comp
            with ops.session(SCORES) as db:
                device.update(ops.settings(db,alias_key(profile['username'],ident),{}))
            clients[fid].setdefault('devices',[]).append(device)
    for fid in list(clients.keys()):
        if fid in PILOT.values() or profile.get('is_admin') is True:
            try:
                recs=receipt_summary(fid)
                if recs:clients[fid]['receipts']=recs
            except sqlite3.Error:pass
    quality=Path('/var/lib/smartrealm-monitor/quality.json')
    latest_ver=''
    try: latest_ver=agent_releases.state().get('active','') or ''
    except Exception: pass
    result=dict(time=data['time'],network=data['network'],clients=clients,certs=cert_info(now()//3600),latestAgentVersion=latest_ver)
    if profile.get('is_admin') is True:
        host=dict(data['host'])
        host['services']={('SR' if k=='妙妙屋' else k):v for k,v in host['services'].items()}
        result.update(host=host,samples=data['samples'])
    if quality.exists():result['quality']=json.loads(quality.read_text())
    return result


def notify_rpc(payload,timeout=15):
    with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as s:
        s.settimeout(timeout)
        s.connect('/var/lib/smartrealm-monitor/notify.sock')
        s.sendall(json.dumps(payload,ensure_ascii=False).encode('utf-8'))
        s.shutdown(socket.SHUT_WR)
        chunks=[]
        while True:
            b=s.recv(65536)
            if not b:break
            chunks.append(b)
        return json.loads(b''.join(chunks).decode('utf-8')) if chunks else {}

class Handler(BaseHTTPRequestHandler):
    def log_message(self,*args):pass
    def do_HEAD(self):
        try:status=receipt(self.path,self.headers.get('X-Forwarded-For',''))
        except (ValueError,OSError,sqlite3.Error):status=503
        self.send_response(status)
        self.send_header('Cache-Control','no-store')
        self.end_headers()
    def do_POST(self):
        if self.path.startswith('/api/smartrealm/mobile-enroll'):
            try:
                size=int(self.headers.get('Content-Length','0'))
                if not 0<size<=4096:return self.send_error(400)
                req=json.loads(self.rfile.read(size))
                xff=(self.headers.get('X-Real-IP') or self.headers.get('X-Forwarded-For') or '').split(',')[0].strip()
                res=notify_rpc({
                    'op':'mobile_pair_claim',
                    'code':req.get('code') or '',
                    'label':req.get('label') or '',
                    'platform':req.get('platform') or 'android',
                    'clientHint':req.get('clientHint') or '',
                    'ua':self.headers.get('User-Agent') or '',
                    'ip':xff,
                },timeout=8)
                body=json.dumps(res,ensure_ascii=False).encode('utf-8')
                self.send_response(200 if res.get('ok') else int(res.get('status') or 400))
                self.send_header('Cache-Control','private, no-store')
                self.send_header('Content-Type','application/json')
                self.send_header('Content-Length',str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            except Exception:
                return self.send_error(400)
        if self.path!='/api/smartrealm/overview':return self.send_error(404)
        if 'X-SR-Signature' in self.headers:
            try:
                size=int(self.headers.get('Content-Length','0'))
                if self.headers.get('X-SR-Control')=='1':
                    if not 0<size<=65536:raise ValueError()
                    reply=control(self.rfile.read(size),self.headers['X-SR-Signature'],self.headers.get('X-Forwarded-For',''))
                    self.send_response(200)
                    self.send_header('Cache-Control','private, no-store')
                    self.end_headers()
                    self.wfile.write(reply)
                    return
                if not 0<size<=1024:raise ValueError()
                ip=record(self.rfile.read(size),self.headers['X-SR-Signature'])
            except (PermissionError,InvalidSignature):return self.send_error(403)
            except (ValueError,TypeError,KeyError):return self.send_error(400)
            self.send_response(200)
            self.send_header('Cache-Control','private, no-store')
            self.end_headers()
            self.wfile.write(ip.encode())
            return
        if self.headers.get('X-SR-Enroll')=='1':
            try:
                size=int(self.headers.get('Content-Length','0'))
                if not 0<size<=2048:return self.send_error(400)
                req=json.loads(self.rfile.read(size))
                install=agent_releases.state()['settings']
                res=notify_rpc({
                    'op':'device_enroll',
                    'token':req.get('token'),
                    'public':req.get('public'),
                    'hostname':req.get('hostname') or '',
                    'os':req.get('os') or '',
                    'arch':req.get('arch') or '',
                    'label':req.get('label') or '',
                    'model':req.get('model') or '',
                    'osUser':req.get('osUser') or '',
                    'agentVersion':req.get('agentVersion') or '',
                    'machineId':req.get('machineId') or '',
                },timeout=5)
                if res.get('ok'):
                    res['data']['install']=install
                code=200 if res.get('ok') else int(res.get('status') or 400)
                body=json.dumps(res,ensure_ascii=False).encode('utf-8')
                self.send_response(code)
                self.send_header('Cache-Control','private, no-store')
                self.send_header('Content-Type','application/json')
                self.send_header('Content-Length',str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            except Exception:
                return self.send_error(400)
        token=self.headers.get('MM-Authorization')
        if not token:return self.send_error(401)
        try:
            profile=authorized('user/profile',token)
            if not profile.get('username'):raise PermissionError()
            size=int(self.headers.get('Content-Length','0'))
            if not 0<size<20000:return self.send_error(400)
            req=json.loads(self.rfile.read(size))
            cmd=req.get('action')
            if cmd in ('agent_list','agent_settings','agent_publish','agent_rollback'):
                try:
                    data=agent_releases.manage(profile,req)
                    body=json.dumps(data).encode()
                    self.send_response(200)
                except ValueError as exc:
                    body=json.dumps({'detail':str(exc)}).encode()
                    self.send_response(409)
                except PermissionError:raise
                except OSError:
                    body=json.dumps({'detail':'版本仓库不可用，请检查发布目录'}).encode()
                    self.send_response(503)
                self.send_header('Content-Type','application/json')
                self.send_header('Cache-Control','private, no-store')
                self.send_header('Content-Length',str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if cmd=='business':
                files=authorized('subscriptions',token)['subscriptions']
                if not allowed_files(files):raise PermissionError()
                with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as peer:
                    peer.settimeout(3)
                    peer.connect('/var/lib/smartrealm-monitor/request.sock')
                    peer.sendall(b'business')
                    status=202 if peer.recv(16)==b'ok' else 429
                self.send_response(status);self.send_header('Cache-Control','no-store');self.end_headers();return
            if cmd=='alias':
                status=save_alias(profile['username'],authorized('subscriptions',token)['subscriptions'],req)
                self.send_response(status);self.send_header('Cache-Control','no-store');self.end_headers();return
            if cmd in ('device_pair','device_revoke'):
                files=authorized('subscriptions',token)['subscriptions']
                fids=sorted(allowed_files(files))
                res=notify_rpc({
                    'op':cmd,
                    'username':profile['username'],
                    'fids':fids,
                    'fid':req.get('fid'),
                    'label':req.get('label'),
                    'device':req.get('device'),
                },timeout=5)
                body=json.dumps(res,ensure_ascii=False).encode('utf-8')
                self.send_response(200)
                self.send_header('Cache-Control','private, no-store')
                self.send_header('Content-Type','application/json')
                self.send_header('Content-Length',str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if cmd in ('sites_save','sites_probe'):
                res=notify_rpc({'op':cmd,'username':profile['username'],'sites':req.get('sites')},timeout=25)
                body=json.dumps(res,ensure_ascii=False).encode('utf-8')
                self.send_response(200)
                self.send_header('Cache-Control','private, no-store')
                self.send_header('Content-Type','application/json')
                self.send_header('Content-Length',str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if cmd=='vps_billing_save':
                if profile.get('is_admin') is not True:return self.send_error(403)
                res=notify_rpc({'op':'vps_billing_save','username':profile['username'],'isAdmin':True,'billing':req.get('billing') or {}})
                body=json.dumps(res,ensure_ascii=False).encode('utf-8')
                self.send_response(200 if res.get('ok') else 400)
                self.send_header('Content-Type','application/json')
                self.send_header('Content-Length',str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if cmd in ('digest_preview','digest_send'):
                files=authorized('subscriptions',token)['subscriptions']
                fids=sorted(allowed_files(files))
                res=notify_rpc({'op':cmd,'username':profile['username'],'isAdmin':profile.get('is_admin') is True,'fids':fids,'config':req.get('config') or {}},timeout=20)
                body=json.dumps(res,ensure_ascii=False).encode('utf-8')
                self.send_response(200 if res.get('ok') else 400)
                self.send_header('Content-Type','application/json')
                self.send_header('Content-Length',str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if cmd in ('notify_config','notify_test','notify_broadcast'):
                files=authorized('subscriptions',token)['subscriptions']
                fids=sorted(allowed_files(files))
                op='save' if cmd=='notify_config' else ('test' if cmd=='notify_test' else 'broadcast')
                payload={'op':op,'username':profile['username'],'isAdmin':profile.get('is_admin') is True,'fids':fids,'config':req.get('config'),'title':req.get('title'),'message':req.get('message')}
                res=notify_rpc(payload)
                body=json.dumps(res,ensure_ascii=False).encode('utf-8')
                self.send_response(200)
                self.send_header('Cache-Control','private, no-store')
                self.send_header('Content-Type','application/json')
                self.send_header('Content-Length',str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if cmd=='connections':
                import secrets
                fids=allowed_files(authorized('subscriptions',token)['subscriptions'])
                match=[i for i,e in devices().items() if i[:8]==req.get('device') and str(e.get('fid')) in fids]
                if len(match)!=1:return self.send_error(404)
                ident=match[0]
                with guard:
                    row=reports.get(ident,{})
                    if now()-row.get('received',0)>130 or 'routes' not in row:
                        return self.send_error(409)
                    jid=secrets.token_hex(12)
                    jobs[ident]=dict(id=jid,action='connections',node='',state='queued',start=now(),until=now()+15)
                    guard.notify_all()
                    guard.wait_for(lambda: jid in conn_results or jobs.get(ident,{}).get('state')=='failed', timeout=8)
                    snap=conn_results.pop(jid,None)
                if not snap:
                    return self.send_error(504)
                body=json.dumps(snap,ensure_ascii=False).encode('utf-8')
                self.send_response(200)
                self.send_header('Cache-Control','private, no-store')
                self.send_header('Content-Type','application/json')
                self.send_header('Content-Length',str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if cmd == 'mobile_pair_create':
                subs_payload=authorized('subscriptions',token)
                files=subs_payload.get('subscriptions') or []
                u_short=subs_payload.get('user_short_code') or ''
                fids=sorted(allowed_files(files))
                target_fid=int(req.get('fid') or (fids[0] if fids else 0))
                sub_entry=next((f for f in files if int(f.get('id') or 0)==target_fid), None)
                sub_name=(sub_entry.get('name') if sub_entry else 'SmartRealm') or 'SmartRealm'
                f_code=((sub_entry.get('custom_short_code') or sub_entry.get('file_short_code')) if sub_entry else '') or ''
                short_url=f'/{f_code}{u_short}' if (f_code and u_short) else ''
                res=notify_rpc({
                    'op':'mobile_pair_create',
                    'username':profile['username'],
                    'isAdmin':profile.get('is_admin') is True,
                    'fids':fids,
                    'fid':target_fid,
                    'subName':sub_name,
                    'shortUrl':short_url,
                    'clientHint':req.get('clientHint') or 'auto',
                },timeout=8)
                body=json.dumps(res,ensure_ascii=False).encode('utf-8')
                self.send_response(200 if res.get('ok') else int(res.get('status') or 400))
                self.send_header('Cache-Control','private, no-store')
                self.send_header('Content-Type','application/json')
                self.send_header('Content-Length',str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if cmd in ('mobile_create','mobile_rename','mobile_revoke'):
                files=authorized('subscriptions',token)['subscriptions']
                fids=sorted(allowed_files(files))
                rpc_req={
                    'op':cmd,
                    'username':profile['username'],
                    'isAdmin':profile.get('is_admin') is True,
                    'fids':fids,
                    'id':req.get('id') or '',
                    'fid':req.get('fid'),
                    'label':req.get('label') or '',
                    'platform':req.get('platform') or 'android',
                    'clientHint':req.get('clientHint') or 'auto',
                }
                res=notify_rpc(rpc_req,timeout=8)
                body=json.dumps(res,ensure_ascii=False).encode('utf-8')
                self.send_response(200 if res.get('ok') else int(res.get('status') or 400))
                self.send_header('Cache-Control','private, no-store')
                self.send_header('Content-Type','application/json')
                self.send_header('Content-Length',str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if cmd in ('run_backup','set_blocked_nodes'):
                if profile.get('is_admin') is not True:return self.send_error(403)
                rpc_req={'op':cmd,'username':profile['username'],'isAdmin':True}
                if cmd=='set_blocked_nodes':rpc_req['nodes']=req.get('nodes') or []
                res=notify_rpc(rpc_req,timeout=35 if cmd=='run_backup' else 10)
                body=json.dumps(res,ensure_ascii=False).encode('utf-8')
                self.send_response(200 if res.get('ok') else 400)
                self.send_header('Cache-Control','private, no-store')
                self.send_header('Content-Type','application/json')
                self.send_header('Content-Length',str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if cmd in ('measure','all','select','auto','preferences','fullPath','upgrade'):
                status=enqueue(req,authorized('subscriptions',token)['subscriptions'])
                self.send_response(status)
                self.send_header('Cache-Control','no-store')
                self.end_headers()
                return
            if profile.get('is_admin') is not True:raise PermissionError()
            if cmd=='cost':
                key=req.get('provider')
                price=req.get('price')
                if key not in ('JMS','WgetCloud') or type(price) not in (int,float) or not 0<=price<=100000 or req.get('currency') not in ('CNY','USD'):return self.send_error(400)
                with ops.session(SCORES) as db:ops.write(db,'cost:'+key,dict(price=price,currency=req['currency']))
                self.send_response(204);self.end_headers();return

            if cmd not in ('host','probe'):return self.send_error(400)
            sample=Path('/var/lib/smartrealm-monitor/sample.json')
            def stamp():
                d=json.loads(sample.read_text())
                return d['time'] if cmd=='host' else (d['network'] or {}).get('time',0)
            old=stamp()
            with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as s:
                s.settimeout(3)
                s.connect('/var/lib/smartrealm-monitor/request.sock')
                s.sendall(cmd.encode())
                if s.recv(8)!=b'ok':return self.send_error(429)
            until=time.monotonic()+(45 if cmd=='probe' else 7)
            while stamp()<=old:
                if time.monotonic()>until:return self.send_error(504)
                time.sleep(.25)
            self.send_response(204)
            self.send_header('Cache-Control','no-store')
            self.end_headers()
        except PermissionError:self.send_error(403)
        except Exception:self.send_error(503)
    def do_GET(self):
        if self.path.startswith('/api/smartrealm/mobile-enroll'):
            body = Path('/usr/local/share/smartrealm-mobile-enroll.html').read_bytes()
            self.send_response(200)
            self.send_header('Cache-Control', 'private, no-store')
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path!='/api/smartrealm/overview':return self.send_error(404)
        token=self.headers.get('MM-Authorization')
        if not token:return self.send_error(401)
        try:
            profile=authorized('user/profile',token)
            files=authorized('subscriptions',token)['subscriptions']
            data=json.loads(Path('/var/lib/smartrealm-monitor/sample.json').read_text())
            if abs(time.time()-data['time'])>60:raise ValueError()
            result=visible(data,profile,files)
            if profile.get('is_admin') is True:
                try:
                    vendors=authorized('user/external-subscriptions',token)
                    with ops.session(SCORES) as db:result['vendors']=ops.vendors(db,vendors)
                except (OSError,PermissionError,TypeError,ValueError,AttributeError,sqlite3.Error):pass
                try:
                    dev_alerts={}
                    fid_names={str(f['id']):f.get('name') or f.get('filename') or str(f['id']) for f in files}
                    for fid_k,cval in result.get('clients',{}).items():
                        fname=fid_names.get(str(fid_k),f'订阅 #{fid_k}')
                        for drow in cval.get('devices') or []:
                            who=f"{fname} · {drow.get('displayName') or '设备'}"
                            if result['time']-int(drow.get('received') or 0)<=130 and drow.get('ip') and drow.get('ip')!=ops.TARGET:
                                dev_alerts.setdefault(str(fid_k),[]).append(f"{who} · 出口漂移 {drow.get('ip')}")
                            sc_map=drow.get('scores') or {}
                            total_sc=len(sc_map)
                            broken=sum(1 for sc in sc_map.values() if sc.get('until'))
                            active_node=drow.get('node') or ''
                            active_broken=bool(active_node and (sc_map.get(active_node) or {}).get('until'))
                            widespread=broken>=max(5,math.ceil(total_sc*0.3)) or (total_sc>0 and total_sc-broken<=3)
                            if result['time']-int(drow.get('received') or 0)<=130 and broken and (active_broken or widespread):
                                dev_alerts.setdefault(str(fid_k),[]).append(f'{who} · {broken}/{total_sc} 条线路熔断（需关注）')
                    v_alerts=[]
                    net_info=result.get('network') or {}
                    for v in result.get('vendors') or []:
                        vlines=[l for l in (net_info.get('lines') or []) if l.get('provider')==v.get('name')]
                        if vlines and net_info and result['time']-int(net_info.get('time') or 0)<=420 and all(l.get('ms') is None for l in vlines):
                            v_alerts.append(f"{v.get('name')} · 服务器探测全部失败")
                        if v.get('total') and v.get('used') is not None and v['used']>=0.9*v['total']:
                            v_alerts.append(f"{v.get('name')} · 套餐用量已达到 90%")
                    top_routes=[]
                    switches_24h=0
                    breakers_now=0
                    for crow in (result.get('clients') or {}).values():
                        for drow in crow.get('devices') or []:
                            disp=drow.get('dispatch') or {}
                            switches_24h+=int(disp.get('changes') or 0)
                            for rname,sc in (drow.get('scores') or {}).items():
                                if sc.get('until'): breakers_now+=1
                                if sc.get('combined') is not None and not sc.get('reason'):
                                    clean_r=re.sub(r'\s*→\s*SmartRealm$','',rname).strip()
                                    clean_r=re.sub(r'^(WgetCloud|JMS)-',r'\1 · ',clean_r)
                                    top_routes.append({'name':clean_r,'score':round(float(sc['combined']),1),'ms':int(sc.get('median') or sc.get('effective') or 0)})
                    top_routes.sort(key=lambda x:x['score'],reverse=True)
                    dedup_routes=[]
                    seen_r=set()
                    for tr in top_routes:
                        if tr['name'] not in seen_r:
                            seen_r.add(tr['name'])
                            dedup_routes.append(tr)
                    digest_meta={'topRoutes':dedup_routes[:3],'switches24h':switches_24h,'breakers':breakers_now}
                    notify_rpc({'op':'sync_context','username':profile['username'],'isAdmin':True,'fids':sorted(allowed_files(files)),'deviceAlerts':dev_alerts,'vendorAlerts':v_alerts,'fidNames':fid_names,'digestMeta':digest_meta},timeout=2)
                    vr=notify_rpc({'op':'vps_billing_get','username':profile['username'],'isAdmin':True},timeout=2)
                    if vr.get('ok'):result['vpsBilling']=vr.get('data')
                except Exception:pass
            try:
                fids=sorted(allowed_files(files))
                fid_names={str(f['id']):f.get('name') or f.get('filename') or str(f['id']) for f in files}
                if profile.get('is_admin') is not True:
                    notify_rpc({'op':'sync_context','username':profile['username'],'isAdmin':False,'fids':fids,'fidNames':fid_names},timeout=2)
                om=notify_rpc({'op':'ops_meta'},timeout=3)
                if om.get('ok') and isinstance(om.get('data'),dict):
                    omd=om['data']
                    blocked_set=set(omd.get('blockedNodes') or [])
                    rc_map=omd.get('routingCounts') or {}
                    result['blockedNodes']=list(omd.get('blockedNodes') or [])
                    if profile.get('is_admin') is True:
                        result['opsMeta']={'backups':omd.get('backups'),'audit':omd.get('audit') or []}
                    sw1h_map={}
                    try:
                        with closing(sqlite3.connect(SCORES,timeout=2)) as sdb:
                            for dv,cnt in sdb.execute("SELECT substr(device,1,8), count(*) FROM journal WHERE kind='changed' AND stamp>? GROUP BY substr(device,1,8)",(now()-3600,)).fetchall():
                                sw1h_map[dv]=cnt
                    except Exception:pass
                    for fid_k,cval in (result.get('clients') or {}).items():
                        fname_l=str(fid_names.get(str(fid_k),'')).lower()
                        exp_rc=None
                        for rk,rv in rc_map.items():
                            if rk=='__global__':continue
                            short_rk=rk[3:] if rk.startswith('sr-') else rk
                            if rk==fname_l or short_rk==fname_l or short_rk in fname_l:
                                exp_rc=rv;break
                        if exp_rc is None and '__global__' in rc_map:exp_rc=rc_map['__global__']
                        for drow in cval.get('devices') or []:
                            reasons=[]
                            acc=drow.get('access') or {}
                            dev_rc=acc.get('ruleCount')
                            sw1h=sw1h_map.get(drow.get('device',''),0)
                            _ver_s = str(acc.get('agentVersion') or '').lstrip('vV')
                            _smart_capable = False
                            try:
                                _vp = tuple(int(x) for x in _ver_s.split('.')[:3])
                                _smart_capable = len(_vp) >= 3 and _vp >= (2, 6, 11)
                            except Exception:
                                _smart_capable = False
                            if isinstance(dev_rc,int) and isinstance(exp_rc,int) and exp_rc>0:
                                if _smart_capable:
                                    if dev_rc < exp_rc:
                                        reasons.append(f'本机生效规则 {dev_rc} 条少于服务端 {exp_rc} 条，请在客户端刷新订阅')
                                elif not (exp_rc <= dev_rc <= exp_rc + 22):
                                    reasons.append(f'本机生效规则 {dev_rc} 条与服务端 {exp_rc} 条不一致，请在客户端刷新订阅')
                            if blocked_set and any(r in blocked_set for r in (drow.get('routes') or [])):
                                reasons.append('包含已全局屏蔽节点，请在客户端刷新订阅摘除')
                            drow['subDrift']={'stale':bool(reasons),'reasons':reasons,'ruleCount':dev_rc,'expectedRuleCount':exp_rc,'switches1h':sw1h}
                nr=notify_rpc({'op':'status','username':profile['username'],'isAdmin':profile.get('is_admin') is True,'fids':fids},timeout=3)
                if nr.get('ok'):result['notify']=nr.get('data')
                sr=notify_rpc({'op':'sites_status','username':profile['username']},timeout=3)
                if sr.get('ok'):result['customSites']=sr.get('data')
                mr=notify_rpc({'op':'mobile_list','fids':fids},timeout=3)
                if mr.get('ok'):result['mobileDevices']=mr.get('data') or []
                dr=notify_rpc({'op':'device_list','fids':fids},timeout=3)
                if dr.get('ok'):
                    ddata=dr.get('data') or {}
                    with guard:
                        live_by_short={ident[:8]:row for ident,row in reports.items()}
                        acc_by_short={ident[:8]:load_access_link(ident) for ident in devices().keys()}
                    for item in ddata.get('devices') or []:
                        lr=live_by_short.get(item['device'])
                        ac=acc_by_short.get(item['device'])
                        if isinstance(ac,dict):
                            if ac.get('model'):item['model']=ac['model']
                            if ac.get('osUser'):item['osUser']=ac['osUser']
                            if ac.get('agentVersion'):item['agentVersion']=ac['agentVersion']
                            if ac.get('source'):item['sourceIp']=ac['source']
                            comp=str(ac.get('computer') or '').strip()
                            if comp and not re.fullmatch(r'\d{1,3}(?:\.\d{1,3}){3}',comp):
                                if not item.get('label') or re.fullmatch(r'\d{1,3}(?:\.\d{1,3}){3}',str(item.get('label') or '')):
                                    item['label']=comp
                                if not item.get('hostname') or re.fullmatch(r'\d{1,3}(?:\.\d{1,3}){3}',str(item.get('hostname') or '')):
                                    item['hostname']=comp
                        if lr:
                            item['lastSeen']=int(lr.get('received') or 0)
                            item['online']=(now()-item['lastSeen'])<130
                            item['node']=lr.get('node') or ''
                            item['ip']=lr.get('ip') or ''
                            item['delay']=lr.get('delay')
                        else:
                            item['online']=False
                            item['lastSeen']=0
                    result['enrolledDevices']=ddata
            except Exception:pass
            body=json.dumps(result).encode()
        except PermissionError:return self.send_error(403)
        except Exception:return self.send_error(503)
        self.send_response(200)
        self.send_header('Cache-Control','private, no-store')
        self.send_header('Content-Type','application/json')
        self.send_header('Content-Length',str(len(body)))
        self.end_headers()
        self.wfile.write(body)


network_samples={}
def network_best(fid,ip,registry):
    eligible=[]
    cur=now()
    for ident,sample in list(network_samples.items()):
        row=reports.get(ident,{})
        if (str(registry.get(ident,{}).get("fid"))==str(fid) and sample["source"]==ip and
            row.get("node")==sample["node"] and row.get("strategy") in ("native","scored") and
            0<=cur-sample["stamp"]<=130 and cur-row.get("received",0)<=130 and
            row.get("delay",0)>0):
            eligible.append(sample)
    if not eligible:
        for ident,entry in registry.items():
            if str(entry.get("fid"))!=str(fid): continue
            src=(entry.get("sourceIp") or "").strip()
            if src!=ip: continue
            row=reports.get(ident,{})
            rec=int(row.get("received") or 0)
            node=row.get("node") or ""
            delay=int(row.get("delay") or 0)
            if node and delay>0 and cur-rec<=130 and row.get("strategy") in ("native","scored"):
                eligible.append(dict(source=src,node=node,ms=delay,stamp=rec,probe=ident[:8]))
    return min(eligible,key=lambda s:(s["ms"],-s["stamp"],s["probe"]),default={})

def _start_follow_unix_server():
    import os, socketserver, threading
    sock_path="/run/smartrealm-follow/best.sock"
    d=os.path.dirname(sock_path)
    if not os.path.isdir(d):
        return
    try: os.unlink(sock_path)
    except FileNotFoundError: pass
    class UnixBestHandler(BaseHTTPRequestHandler):
        def log_message(self,*args): pass
        def do_POST(self):
            if self.path!="/internal/network-best":
                return self.send_error(404)
            try:
                size=int(self.headers.get("Content-Length","0"))
                if not 0<size<=512: raise ValueError()
                req=json.loads(self.rfile.read(size))
                reg=devices()
                with guard:
                    res=network_best(req["fid"],req["ip"],reg)
                body=json.dumps(res).encode()
                self.send_response(200)
                self.send_header("Content-Type","application/json")
                self.send_header("Content-Length",str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            except Exception:
                self.send_error(400)
    class UnixHTTPServer(socketserver.ThreadingUnixStreamServer):
        daemon_threads=True
    srv=UnixHTTPServer(sock_path,UnixBestHandler)
    os.chmod(sock_path,0o666)
    threading.Thread(target=srv.serve_forever,daemon=True).start()

if __name__=='__main__':
    class OverviewServer(ThreadingHTTPServer):
        request_queue_size=96
    _start_follow_unix_server()
    OverviewServer(('127.0.0.1',18974),Handler).serve_forever()
