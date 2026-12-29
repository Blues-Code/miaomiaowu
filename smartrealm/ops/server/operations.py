"""Per-device policy, event journal and reachability checks. No proxy credentials."""
import json,os,sqlite3,time
from contextlib import contextmanager

TARGET=os.environ.get('SR_TARGET_IP','203.0.113.10')
BASE_SITES=('GitHub','Google','ChatGPT','Claude','Gemini','SmartRealm')
SITES=BASE_SITES+('DeepSeek', 'Grok', 'Copilot', 'Perplexity', 'Mistral', 'Qwen', 'Kimi', '豆包', '文心一言', '智谱清言')
DEFAULTS={'profile':'default','avoid':[],'prefer':'','quiet':False,'smartAuto':False}
@contextmanager
def session(path):
    db=sqlite3.connect(path,timeout=3)
    try:
        with db:
            db.executescript("""
              CREATE TABLE IF NOT EXISTS settings(owner TEXT PRIMARY KEY,value TEXT);
              CREATE TABLE IF NOT EXISTS journal(id INTEGER PRIMARY KEY,device TEXT,stamp INTEGER,kind TEXT,detail TEXT,UNIQUE(device,stamp,kind,detail));
              CREATE INDEX IF NOT EXISTS events_by_device ON journal(device,stamp);
              CREATE TABLE IF NOT EXISTS checks(device TEXT,stamp INTEGER,site TEXT,data TEXT,PRIMARY KEY(device,stamp,site));
              CREATE TABLE IF NOT EXISTS circuits(device TEXT,node TEXT,until INTEGER,PRIMARY KEY(device,node));
            """)
            yield db
    finally:db.close()

def settings(db,key,default):
    row=db.execute('SELECT value FROM settings WHERE owner=?',(key,)).fetchone()
    return json.loads(row[0]) if row else default.copy()

def write(db,key,value):
    db.execute('INSERT OR REPLACE INTO settings VALUES(?,?)',(key,json.dumps(value)))

def event(db,dev,t,kind,**detail):
    db.execute('INSERT OR IGNORE INTO journal(device,stamp,kind,detail) VALUES(?,?,?,?)',(dev,t,kind,json.dumps(detail,sort_keys=True)))

def update_policy(db,ident,p,names,t):
    if not isinstance(p,dict):raise ValueError()
    p=dict(DEFAULTS,**{k:v for k,v in p.items() if k in DEFAULTS})
    if p['profile'] not in ('default','home','office','mobile') or not isinstance(p['prefer'],str) or len(p['prefer'])>64 or type(p['quiet'])!=bool or type(p['smartAuto'])!=bool:raise ValueError()
    if not isinstance(p['avoid'],list) or not set(p['avoid'])<set(names):raise ValueError()
    if settings(db,ident,DEFAULTS)['profile']!=p['profile']:
        write(db,'boundary:'+ident,dict(start=t))
    write(db,ident,p)
    if not p.get('smartAuto'):
        clear_smart_pin(db,ident)
    event(db,ident,t,'policy',profile=p['profile'],excluded=len(p['avoid']),prefer=p['prefer'],smartAuto=p['smartAuto'])

def clear_smart_pin(db,ident):
    cur=settings(db,'smart_last:'+ident,{})
    if cur and cur.get('active'):
        cur=dict(cur,active=False)
        write(db,'smart_last:'+ident,cur)

def is_smart_pinned(db,ident,fixed,fixed_source=''):
    if not fixed:
        return False
    if fixed_source=='smart':
        return True
    if fixed_source=='manual':
        return False
    cur=settings(db,'smart_last:'+ident,{})
    return bool(cur.get('active') and cur.get('node')==fixed)

def maybe_smart_pick(db,ident,scores,current,fixed,t,telemetry=None,smart_pinned=False):
    prefs=settings(db,ident,DEFAULTS)
    if not prefs.get('smartAuto') or (fixed and not smart_pinned) or not scores:
        return None
    cur_s=scores.get(current) or {}
    cur_bad=bool(cur_s.get('until') or cur_s.get('reason')=='已排除' or cur_s.get('combined') is None)
    tel=telemetry or {}
    loss=int(tel.get('lossPct') or 0)
    jitter=int(tel.get('jitterMs') or 0)
    mbps=float(tel.get('downMbps') or 0.0)
    urgent_reason=''
    urgent_cooldown=30
    if loss>=20:
        urgent_reason=f"突发丢包 {loss}% · 秒切止损"
    elif jitter>=280 and loss>0:
        urgent_reason=f"严重抖动 {jitter}ms + 丢包 · 秒切止损"
    elif 0<mbps<1.0:
        urgent_reason=f"链路限速 {mbps:.1f}Mbps · 切换高速线"
        urgent_cooldown=180
    is_urgent=cur_bad or bool(urgent_reason)
    if prefs.get('quiet') and slot(t)=='凌晨' and not is_urgent:
        return None
    last_sw=settings(db,'smart_last:'+ident,{}).get('t',0)
    if urgent_reason:
        if t-int(last_sw)<urgent_cooldown:
            return None
    elif not cur_bad and t-int(last_sw)<600:
        return None
    cands=[(n,sc) for n,sc in scores.items() if n!=current and not sc.get('reason') and sc.get('combined') is not None]
    if not cands:
        return None
    best_n,best_s=max(cands,key=lambda kv:kv[1]['combined'])
    if not is_urgent:
        score_gap=float(best_s['combined'])-float(cur_s.get('combined',0))
        eff_gap=float(cur_s.get('effective',0))-float(best_s.get('effective',0))
        if score_gap<6.0 or eff_gap<150.0:
            return None
    write(db,'smart_last:'+ident,dict(t=t,node=best_n,prev=current,active=True))
    extra=dict(before=current,node=best_n,score=best_s['combined'],was=cur_s.get('combined'))
    if urgent_reason:
        extra['reason']=urgent_reason
    if loss>0: extra['lossPct']=loss
    if jitter>0: extra['jitterMs']=jitter
    if mbps>0: extra['downMbps']=mbps
    event(db,ident,t,'smart_switch',**extra)
    return best_n

def slot(t):
    h=(t//3600+8)%24
    return '凌晨' if h<7 else '日间' if h<18 else '晚高峰' if h<23 else '深夜'

def apply(db,ident,samples,scores,t):
    # Each time bucket is independent. Never carry another device's history across.
    import statistics
    prefs=settings(db,ident,DEFAULTS)
    scope=ident if prefs["profile"]=="default" else ident+":"+prefs["profile"]
    opened=dict(db.execute('SELECT node,until FROM circuits WHERE device=?',(scope,)))
    for n,s in scores.items():
        h=samples[n]
        until=opened.get(n)
        if until and len(h)>=2 and h[-2][0]>=until and h[-1][0]-h[-2][0]<=150 and h[-2][1] and h[-1][1]:
            db.execute('DELETE FROM circuits WHERE device=? AND node=?',(scope,n))
            event(db,ident,t,'recovered',node=n)
            until=None
        if not until and len(h)>=3 and h[-1][0]>=t-180 and h[-1][0]-h[-3][0]<=300 and all(ms==0 for _,ms in h[-3:]):
            until=t+900
            db.execute('INSERT INTO circuits VALUES(?,?,?)',(scope,n,until))
            event(db,ident,t,'open',node=n,until=until)
        if until:
            s.update(until=until,reason='熔断中' if until>t else '恢复观察')
        if n in prefs['avoid']:s['reason']='已排除'
        same=[ms for stamp,ms in h if slot(stamp)==slot(t) and ms]
        s['periodCount']=len(same)
        if s['median']:
            s['effective']=round(.6*statistics.median(same)+.4*s['median'],1) if len(same)>=10 else s['median']
    fastest=min((s['effective'] for s in scores.values() if not s['reason']),default=None)
    for name,s in scores.items():
        if fastest and not s['reason']:
            bonus=1 if prefs['prefer'] and name.startswith(prefs['prefer']+'-') else 0
            s['combined']=round(min(100,65*fastest/s['effective']+.35*s['stable']+bonus),2)

def record(db,dev,result,m,t,action):
    db.execute('DELETE FROM journal WHERE stamp<?',(t-30*86400,))
    old=settings(db,'last:'+dev,{})
    ip=result['ip']
    node=result['node']
    if ip!=old.get('ip'):
        event(db,dev,t,'exit' if ip!=TARGET else 'verified',ip=ip,node=node)
    if old and old['node']!=node:
        event(db,dev,t,'changed',before=old['node'],node=node,was=old['delay'],delay=result['delay'],ip=ip,mode=result.get('strategy','native'))
    if action in ('select','auto'):event(db,dev,t,action,node=node)
    write(db,'last:'+dev,dict(ip=ip,node=node,delay=result['delay']))
    if action=='business':
        measurements=m.get('business')
        if not isinstance(measurements,dict) or set(measurements) not in (set(BASE_SITES),set(SITES)):raise ValueError()
        for site,r in measurements.items():
            if not isinstance(r,list) or len(r)!=5 or not all(type(n)==int and 0<=n<=60000 for n in r):raise ValueError()
            db.execute('INSERT OR REPLACE INTO checks VALUES(?,?,?,?)',(dev,t,site,json.dumps([node,*r])))
        event(db,dev,t,'business',node=node,total=len(measurements),count=sum(200<=r[0]<400 for r in measurements.values()))

def decision(db,dev,m,t,names):
    cause=m.get('cause')
    if cause not in ('best','margin','streak','cooldown','manual','noData','take','failure','retry','rollback','release','guard','verifiedSwitch'):raise ValueError()
    a,b=m.get('active'),m.get('other')
    if a not in names or (b and b not in names):raise ValueError()
    detail={k:m.get(k,0) for k in ('gap','streak','remaining','margin')}
    if not all(type(v) in (int,float) and -100<=v<=60000 for v in detail.values()):raise ValueError()
    event(db,dev,t,cause,node=a,other=b,**detail)

def view(db,dev,t):
    recent=db.execute('SELECT stamp,kind,detail FROM journal WHERE device=? ORDER BY stamp DESC,id DESC LIMIT 60',(dev,))
    events=[dict(time=ts,kind=k,**json.loads(d)) for ts,k,d in recent]
    changes=db.execute("""SELECT stamp,kind,detail FROM journal WHERE device=? AND kind IN ('changed','exit','verified','open','recovered','rollback','select','auto','failure') ORDER BY stamp DESC,id DESC LIMIT 100""",(dev,))
    for ts,k,d in changes:
        item=dict(time=ts,kind=k,**json.loads(d))
        if item not in events:events.append(item)
    events.sort(key=lambda x:-x['time'])
    last={}
    for ts,site,r in db.execute('SELECT stamp,site,data FROM checks WHERE device=? ORDER BY stamp DESC',(dev,)):
        vals=json.loads(r)
        row=last.setdefault(site,dict(time=ts,site=site,data=vals,count=0,ok=0))
        row['count']+=1
        row['ok']+=int(200<=vals[1]<400)
    return dict(events=events,business=[last[k] for k in SITES if k in last and last[k]["time"]==next(iter(last.values()))["time"]],prefs=settings(db,dev,DEFAULTS),period=slot(t),
        changes=db.execute("SELECT count(*) FROM journal WHERE device=? AND kind='changed' AND stamp>=?",(dev,t-86400)).fetchone()[0])

def certificate(hour):
    import socket,ssl
    ctx=ssl.create_default_context()
    result={}
    for name in tuple(x.strip() for x in os.environ.get('SR_CERT_HOSTS','sub.example.com,www.example.com').split(',') if x.strip()):
        try:
            with socket.create_connection(('127.0.0.1',443),timeout=2) as raw,ctx.wrap_socket(raw,server_hostname=name) as stream:
                result[name]=int(ssl.cert_time_to_seconds(stream.getpeercert()['notAfter']))
        except (OSError,KeyError,ValueError):result[name]=None
    return result

def vendors(db,items):
    from datetime import datetime
    output=[]
    for raw in items:
        name=raw.get('name')
        if not name or name.lower().startswith('smartrealm'):continue
        item={k:raw.get(k) for k in ('name','upload','download','total','expire','last_sync_at','auto_update','traffic_mode')}
        mode=item['traffic_mode']
        used=None if not item['total'] or mode=='none' else sum(item[k] or 0 for k in ('upload','download') if mode in (k,'both',None,''))
        item['used']=used
        item['price']=settings(db,'cost:'+name,{})
        output.append(item)
        if used is None:continue
        try:ts=int(datetime.fromisoformat(item['last_sync_at'].replace('Z','+00:00')).timestamp())
        except (AttributeError,ValueError):continue
        key='usage:'+name
        old=settings(db,key,{})
        if not old or used<old['used'] or item['total']!=old['total']:
            old=dict(start=ts,base=used,total=item['total'])
        if ts-old['start']>=3600 and used>old['base']:
            item['days']=round(max(0,item['total']-used)*(ts-old['start'])/86400/(used-old['base']),1)
        if ts!=old.get('time'):write(db,key,dict(old,time=ts,used=used))
    return output
