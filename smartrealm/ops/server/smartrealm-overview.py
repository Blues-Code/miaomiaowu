import os, re
import http.client,json,time,socket
from pathlib import Path
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer

import base64,hashlib,ipaddress,secrets,threading
import sys
sys.path.insert(0,str(Path(__file__).resolve().parent))
import operations as ops
import agent_releases
import smartrealm_access
import smartrealm_devices
import computer_hw  # 电脑硬件清单白名单清洗(Agent v0.4.1+ 心跳里的 hw)
import security_telemetry
from functools import lru_cache
cert_info=lru_cache(maxsize=1)(ops.certificate)
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.exceptions import InvalidSignature
reports={}
guard=threading.Condition()
def devices():
    pf = Path('/var/lib/smartrealm-monitor/devices.json')
    if pf.exists():
        try:
            d = json.loads(pf.read_text())
            if isinstance(d, dict):
                return d
        except Exception:
            pass
    pf_legacy = Path('/etc/smartrealm-devices.json')
    if pf_legacy.exists():
        try:
            d = json.loads(pf_legacy.read_text())
            if isinstance(d, dict):
                return d
        except Exception:
            pass
    return {}

# In-memory, short-lived, single delivery. No URLs, shell commands or credentials.
jobs={}
fast_jobs={}
def now():return int(time.time())
def log(message):print(message,file=sys.stderr,flush=True)

class Reject(Exception):
    """带明确 HTTP 状态码的拒绝。"""
    def __init__(self,code):
        super().__init__(code)
        self.code=code

_WEB_REMOTE_KEY_PATH = Path("/var/lib/smartrealm-scores/web_remote_sign.key")
_WEB_REMOTE_KEY_CACHE = None

def _web_remote_key():
    global _WEB_REMOTE_KEY_CACHE
    if _WEB_REMOTE_KEY_CACHE is not None:
        return _WEB_REMOTE_KEY_CACHE
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives import serialization
    if _WEB_REMOTE_KEY_PATH.exists():
        raw = _WEB_REMOTE_KEY_PATH.read_bytes()
        if len(raw) == 32:
            _WEB_REMOTE_KEY_CACHE = Ed25519PrivateKey.from_private_bytes(raw)
            return _WEB_REMOTE_KEY_CACHE
    priv = Ed25519PrivateKey.generate()
    raw = priv.private_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PrivateFormat.Raw,
        encryption_algorithm=serialization.NoEncryption(),
    )
    _WEB_REMOTE_KEY_PATH.parent.mkdir(parents=True, exist_ok=True)
    _WEB_REMOTE_KEY_PATH.write_bytes(raw)
    try:
        os.chmod(_WEB_REMOTE_KEY_PATH, 0o600)
    except Exception:
        pass
    _WEB_REMOTE_KEY_CACHE = priv
    return priv

def _web_remote_pubkey_b64():
    from cryptography.hazmat.primitives import serialization
    pub = _web_remote_key().public_key().public_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PublicFormat.Raw,
    )
    return base64.b64encode(pub).decode("ascii")

def remote_audit(event, **fields):
    log(json.dumps(dict(event=event, time=now(), **fields), ensure_ascii=False))


def remote_devices():
    # 旧静态表没有吊销记录，不能用作远控的故障回退。
    try:
        registry = json.loads(smartrealm_devices.RUNTIME_REGISTRY.read_text())
        if not isinstance(registry, dict):
            raise ValueError()
        return registry
    except (OSError, ValueError) as exc:
        raise Reject(503) from exc


def remote_owners(registry):
    try:
        return smartrealm_access.remote_owners(registry)
    except (sqlite3.Error, OSError, ValueError, AttributeError, TypeError) as exc:
        raise Reject(503) from exc


def web_remote_ready(acc):
    # 完整接入心跳间隔 120 秒。订阅查询等简报不能续期。
    return bool(acc and acc.get('remoteRunning') is True and acc.get('remoteApproval') is True and
                acc.get('remoteMode') == 'assist' and now() - int(acc.get('remoteSigned') or 0) <= 180)


def issue_web_remote_ticket(profile, files, req):
    want = str(req.get("device") or "").strip().lower()
    uname = profile.get("username")
    registry = remote_devices()
    owners = remote_owners(registry)
    allowed = allowed_files(files)
    match = [i for i in owners if uname and owners[i] == uname and
             str(registry[i]['fid']) in allowed and want in (i.lower(), i[:8].lower())]
    if len(match) != 1:
        remote_audit('remote.ticket.denied', user=uname)
        raise PermissionError()
    ident = match[0]
    entry = registry[ident]
    viewer_key = req.get("viewerKey")
    if not isinstance(viewer_key, str) or len(viewer_key) != 44 or len(base64.b64decode(viewer_key, validate=True)) != 32:
        raise ValueError("bad viewerKey")
    acc = load_access_link(ident) or {}
    online = now() - int(reports.get(ident, {}).get("received") or 0) <= 150
    if acc.get('remoteMode') in ('trusted', 'unattended'):
        remote_audit('remote.ticket.desktop_only', user=uname, device=ident)
        raise Reject(412)
    if not online or not web_remote_ready(acc):
        remote_audit('remote.ticket.unavailable', user=uname, device=ident)
        raise Reject(409)
    exp = now() + 90
    nonce = secrets.token_hex(12)
    msg = f"sr-web-remote-v2:{ident}:{uname}:{exp}:{nonce}:{viewer_key}"
    sig = base64.b64encode(_web_remote_key().sign(msg.encode("utf-8"))).decode("ascii")
    remote_audit("remote.ticket.issued", user=uname, device=ident)
    label = acc.get("computer") or entry.get("hostname") or entry.get("label") or ident[:8]
    return {
        "ok": True,
        "deviceId": ident,
        "code": ident[:8].upper(),
        "name": label,
        "os": entry.get("os") or "",
        "online": online,
        "remoteRunning": True,
        "signalUrl": CN_SIGNAL_URL,
        "hostKey": entry.get("public") or "",
        "ticket": {
            "deviceId": ident,
            "user": uname,
            "exp": exp,
            "nonce": nonce,
            "viewerKey": viewer_key or "",
            "sig": sig,
        },
    }

def verify(raw,signature):
    m=json.loads(raw)
    if not isinstance(m,dict) or not isinstance(m.get('device'),str):raise ValueError()
    ident=m['device']
    registry = remote_devices() if m.get('kind') in ('remoteLease', 'peersRemote') else devices()
    entry=registry.get(ident)
    if not entry:raise PermissionError()
    Ed25519PublicKey.from_public_bytes(base64.b64decode(entry['public'])).verify(base64.b64decode(signature,validate=True),raw)
    if type(m.get('time'))!=int or abs(now()-m['time'])>60:raise ValueError()
    return ident,entry,m,registry

def route(name):
    return isinstance(name,str) and 0<len(name)<=120 and name.isprintable() and name not in ('DIRECT','REJECT','COMPATIBLE','PASS') and not name.startswith('SmartRealm')

def number(n):return type(n)==int and 0<=n<=60000

def owned_devices(profile,files):
    """请求者有权查看和控制的设备：订阅已分配给他，且设备归属于他（管理员不限）。"""
    allowed=allowed_files(files)
    access=smartrealm_access.directory()
    return {i:e for i,e in devices().items() if str(e.get('fid')) in allowed and
            access.allows(profile.get('username'),profile.get('is_admin') is True,e)}

def pick_device(profile,files,want):
    want=str(want or '').strip().lower()
    match=[(i,e) for i,e in owned_devices(profile,files).items() if want and want in (i.lower(),i[:8].lower())]
    if len(match)!=1:raise PermissionError('device not authorized')
    return match[0]

def telemetry_scope(username,files):
    """安全统计的成员隔离：带上本人改名前的名字，并排除归属他人的设备（旧数据按小写用户名入库，单靠名字分不开）。"""
    allowed=allowed_files(files)
    access=smartrealm_access.directory()
    return dict(aliases=access.former_names(username),
        exclude=[i for i,e in devices().items() if str(e.get('fid')) in allowed and not access.allows(username,False,e)])

def enqueue(req,files,profile,auth_token=''):
    import secrets
    if req['action'] in ('startRemote', 'stopRemote'):
        remote_audit('remote.command.denied', user=profile.get('username'), action=req['action'])
        raise PermissionError()
    ident,_=pick_device(profile,files,req.get('device'))
    with guard:
        row=reports.get(ident,{})
        if now()-row.get('received',0)>150 or 'routes' not in row:return 409
        action=req['action']
        if action in ('addGuardDomain','addExemptDomain'):
            import re as _re
            dom=str(req.get('target') or '').strip().lower().lstrip('.').rstrip('.')
            if not dom or len(dom)>128 or not _re.fullmatch(r'[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?', dom) or '.' not in dom:
                return 400
            q=fast_jobs.setdefault(ident,[])
            if len(q)>=20:return 429
            q.append(dict(id=secrets.token_hex(12),action=action,target=dom,node='',state='queued',start=now(),until=now()+30))
            guard.notify_all()
            return 202
        old=jobs.get(ident,{})
        if old.get('until',0)>now() and old.get('state') in ('queued','working'):return 409
        if action=='fullPath':return path_start(ident)
        if action=='upgrade':
            target_ver=agent_releases.state().get('active','') or ''
            if not target_ver:return 400
            jobs[ident]=dict(id=secrets.token_hex(12),action='upgrade',target=target_ver,node='',state='queued',start=now(),until=now()+20)
            guard.notify_all()
            return 202
        if action=='refreshSub':
            import urllib.parse
            entry=devices().get(ident,{})
            fid=str(entry.get('fid') or '')
            if not fid:return 400
            fname=''
            for f in (files or []):
                if str(f.get('id'))==fid:
                    fname=str(f.get('filename') or '')
                    break
            if not fname:return 404
            dev_owner=smartrealm_access.directory().owner(entry)
            sub_url=smartrealm_devices.sign_device_sub_url(ident, fid, dev_owner, fname) if (dev_owner and hasattr(smartrealm_devices, 'sign_device_sub_url')) else ''
            if not sub_url:
                tok=(authorized('user/token',auth_token) or {}).get('token','')
                if not tok:return 403
                sub_url=CN_ENTRY_ORIGIN+'/api/clash/subscribe?t=clash&filename='+urllib.parse.quote(fname)+'&token='+urllib.parse.quote(tok)
            jobs[ident]=dict(id=secrets.token_hex(12),action='refreshSub',target=sub_url,node='',state='queued',start=now(),until=now()+35)
            guard.notify_all()
            return 202
        if action=='migrateCore':
            jobs[ident]=dict(id=secrets.token_hex(12),action=action,target='',node='',state='queued',start=now(),until=now()+45)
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
        if action in ('select','auto'):
            with ops.session(SCORES) as db:ops.clear_smart_pin(db,ident)
        jobs[ident]=dict(id=secrets.token_hex(12),action=action,node=name,state='queued',start=now(),until=now()+30)
        guard.notify_all()
        return 202

import sqlite3,math,statistics
from contextlib import closing

SCORES='/var/lib/smartrealm-scores/history.sqlite'
CN_ENTRY_ORIGIN = os.environ.get('SR_CN_ENTRY_ORIGIN', 'https://mesh.example.com').rstrip('/')
# 自建部署才设置 SR_EXIT_IP（可以是空串，表示由客户端自己记）。官方部署没有这个变量，回执不变。
SELF_HOSTED_EXIT = os.environ.get('SR_EXIT_IP')
if SELF_HOSTED_EXIT is not None: SELF_HOSTED_EXIT = SELF_HOSTED_EXIT.strip()
CN_SIGNAL_URL = os.environ.get('SR_SIGNAL_URL', CN_ENTRY_ORIGIN.replace('https://', 'wss://').replace('http://', 'ws://') + '/remote-signal/ws')
TRUSTED_PROXY_IPS = {x.strip() for x in os.environ.get('SR_TRUSTED_PROXY_IPS', '172.18.0.2').split(',') if x.strip()}

def _is_trusted_source(source):
    cand=source.split(',')[-1].strip()
    return cand==ops.TARGET or cand in TRUSTED_PROXY_IPS

# Agents >= (2, 6, 11) inject local smart-split/app rules beyond server rules; legacy agents use +22 tolerance.
SMART_SPLIT_MIN_AGENT = (2, 6, 11)
LEGACY_RULE_TOLERANCE = 22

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
    """校验并保存一次接入上报，调用方须持有 guard；这里只做本机读写，不做跨进程调用。"""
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
    # Agents send several access reports (startup/periodic/manual check) and retry the identical signed
    # message via the CN entry; tolerate same-second duplicates and small reordering, but never let an
    # older report overwrite newer state. Hard replay window is still enforced by verify() (60s).
    prev_signed=prev.get('signed',0) or 0
    if message['time']<prev_signed-10:raise ValueError()
    stale_report=message['time']<prev_signed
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
    em_s=message.get('engineMode')
    if isinstance(em_s,str) and em_s in ('builtin','external','stopped'): extra['engineMode']=em_s
    elif prev.get('engineMode'): extra['engineMode']=prev['engineMode']
    mm_s=message.get('meshMode')
    if isinstance(mm_s,str) and mm_s in ('builtin','external','stopped'): extra['meshMode']=mm_s
    elif prev.get('meshMode'): extra['meshMode']=prev['meshMode']
    mip_s=message.get('meshIp')
    if isinstance(mip_s,str) and len(mip_s.strip())<=48:
        if mip_s.strip(): extra['meshIp']=mip_s.strip()
    elif prev.get('meshIp') and mm_s!='stopped': extra['meshIp']=prev['meshIp']
    # 缺少能力声明的旧客户端不能沿用之前的网页准入。
    mode = message.get('remoteMode')
    if isinstance(message.get('remoteRunning'),bool):
        if message.get('remoteApproval') is True and mode in ('off', 'assist', 'trusted', 'unattended'):
            extra.update(remoteApproval=True, remoteMode=mode, remoteSigned=message['time'])
        extra['remoteRunning']=message['remoteRunning']
        if message['remoteRunning'] and isinstance(message.get('remoteUrl'),str) and message['remoteUrl'].startswith(('http://','https://')):
            ru=message['remoteUrl'][:256]
            mip_eff=extra.get('meshIp') or prev.get('meshIp') or ''
            if mip_eff and ('://127.0.0.1:' in ru or '://localhost:' in ru):
                ru=ru.replace('://127.0.0.1:',f'://{mip_eff}:').replace('://localhost:',f'://{mip_eff}:')
            extra['remoteUrl']=ru
        else:
            extra['remoteUrl']=''
    elif 'remoteRunning' in prev:
        for key in ('remoteRunning', 'remoteUrl', 'remoteMode', 'remoteApproval', 'remoteSigned'):
            if key in prev: extra[key] = prev[key]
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
    if not stale_report:save_access_link(ident,data)
    return data

def access_ack(ident,data):
    """组装接入上报的回执。要等 notifier 回应，不得在持有 guard 时调用。"""
    sync_res={}
    try:
        sync_res=notify_rpc({
            'op':'device_sync',
            'device':ident,
            'computer':data.get('computer',''),
            'model':data.get('model',''),
            'osUser':data.get('osUser',''),
            'agentVersion':data.get('agentVersion',''),
            'machineId':data.get('machineId',''),
        },timeout=3) or {}
    except Exception:pass
    latest=''
    try: latest=agent_releases.state().get('active','') or ''
    except Exception: pass
    ack={}
    if latest:
        ack['latestVersion']=latest
    for _k in ('subUrl', 'subRevision', 'subSummary'):
        if sync_res.get(_k):
            ack[_k]=sync_res[_k]
    try:
        dev_rec=devices().get(ident) or {}
        dev_fid=dev_rec.get('fid')
        if dev_fid:
            with closing(sqlite3.connect('file:/opt/smartrealm-miaomiaowu/data/traffic.db?mode=ro',uri=True,timeout=2)) as tdb:
                frow=tdb.execute('SELECT selected_tags, updated_at, filename FROM subscribe_files WHERE id=?',(int(dev_fid),)).fetchone()
                ov_ts=tdb.execute('SELECT COALESCE(MAX(updated_at), "") FROM override_scripts WHERE enabled=1').fetchone()[0]
                if frow:
                    stags_raw, f_upd, f_name = frow[0] or '[]', str(frow[1] or ''), str(frow[2] or '')
                    if f_name:
                        import urllib.parse as _up
                        dev_owner = ''
                        sub_users = [r[0] for r in tdb.execute(
                            'SELECT us.username FROM user_subscriptions us JOIN users u ON u.username=us.username WHERE us.subscription_id=? AND u.role!=? LIMIT 2',
                            (int(dev_fid), 'admin'),
                        ).fetchall() if r and r[0]]
                        if len(sub_users) == 1:
                            dev_owner = str(sub_users[0]).strip()
                        if not dev_owner:
                            dev_owner = smartrealm_access.directory().owner(dev_rec)
                        signed_url = ''
                        if dev_owner and hasattr(smartrealm_devices, 'sign_device_sub_url'):
                            signed_url = smartrealm_devices.sign_device_sub_url(ident, dev_fid, dev_owner, f_name)
                        if signed_url:
                            ack['subUrl'] = signed_url
                        elif not ack.get('subUrl'):
                            tok_row = None
                            if dev_owner:
                                tok_row = tdb.execute('SELECT token FROM user_tokens WHERE username=?', (dev_owner,)).fetchone()
                            else:
                                rows = tdb.execute('SELECT ut.token FROM user_subscriptions us JOIN user_tokens ut ON us.username=ut.username WHERE us.subscription_id=? LIMIT 2', (int(dev_fid),)).fetchall()
                                if len(rows) == 1:
                                    tok_row = rows[0]
                            if tok_row and tok_row[0]:
                                ack['subUrl'] = CN_ENTRY_ORIGIN + '/api/clash/subscribe?t=clash&filename=' + _up.quote(f_name) + '&token=' + _up.quote(str(tok_row[0]))
                    try: stags=json.loads(stags_raw)
                    except Exception: stags=[]
                    if not isinstance(stags, list): stags=[]
                    ext_tags=[t for t in stags if isinstance(t,str) and t and not t.lower().startswith('smartrealm')]
                    ncnt=0
                    if ext_tags:
                        ph=','.join('?'*len(ext_tags))
                        ncnt=tdb.execute(f'SELECT COUNT(*) FROM nodes WHERE enabled=1 AND tag IN ({ph})', ext_tags).fetchone()[0]
                    try:
                        # 个人安全通知只发到明确绑定且当前有效的设备，不按订阅人数推断。
                        n_owner = smartrealm_access.remote_owners({ident: dev_rec}).get(ident, "")
                        nrows = tdb.execute(
                            "SELECT n.id, n.category, n.level, n.title, n.body, n.created_at, COALESCE(nr.read_at, 0) "
                            "FROM notifications n "
                            "LEFT JOIN notification_reads nr ON nr.notification_id = n.id AND nr.username = ? "
                            "WHERE n.username = '' OR n.username = ? "
                            "ORDER BY n.created_at DESC, n.id DESC LIMIT 15",
                            (n_owner, n_owner),
                        ).fetchall()
                        ack["notices"] = [
                            {
                                "id": int(r[0]),
                                "category": str(r[1] or "announcement"),
                                "level": str(r[2] or "info"),
                                "title": str(r[3] or ""),
                                "body": str(r[4] or ""),
                                "createdAt": int(r[5] or 0),
                                "read": bool(r[6]),
                            }
                            for r in nrows
                        ]
                    except Exception:
                        pass
                    sig=hashlib.sha256(f'{dev_fid}|{stags_raw}|{f_upd}|{ncnt}|{ov_ts}'.encode()).hexdigest()[:12]
                    ack['subRevision']=sig
                    ack['subSummary']=f'订阅已更新（{len(ext_tags)} 个外部机场 · {ncnt} 节点），请在客户端点击「更新订阅」生效'
    except Exception:
        pass
    if SELF_HOSTED_EXIT is not None:
        ack['exitIp'] = SELF_HOSTED_EXIT
    try:
        ack['webRemotePubKey'] = _web_remote_pubkey_b64()
    except Exception:
        pass
    return json.dumps(ack, ensure_ascii=False).encode() if ack else b'{}'

path_runs={}
# 等待客户端回传的实时连接请求：任务 id → 设备与结果。只有登记在此的 id 才会被接收。
conn_waits={}
mobile_pings={}
ping_slots=threading.BoundedSemaphore(8)

MESH_KEY_LIMIT=4
MESH_KEY_WINDOW=60
mesh_calls={}
mesh_busy=set()

def mesh_key(ident):
    """向 notifier 申请组网密钥。Headscale 可能很慢，全程不占用 guard；按设备限流且不并发。"""
    t=time.monotonic()
    with guard:
        recent=[x for x in mesh_calls.get(ident,()) if t-x<MESH_KEY_WINDOW]
        if ident in mesh_busy or len(recent)>=MESH_KEY_LIMIT:raise Reject(429)
        mesh_calls[ident]=recent+[t]
        mesh_busy.add(ident)
    try:res=notify_rpc({'op':'mesh_authkey','device':ident},timeout=12) or {}
    except OSError as e:raise Reject(503) from e
    finally:
        with guard:mesh_busy.discard(ident)
    if not res.get('ok'):raise ValueError(res.get('detail') or 'mesh authkey failed')
    return json.dumps({'serverUrl':res['serverUrl'],'authKey':res['authKey'],'user':res.get('user','')}).encode()

def _bridge_mobile_ping_to_mmw(mob_id):
    try:
        import urllib.request
        with closing(sqlite3.connect("/opt/smartrealm-miaomiaowu/data/traffic.db", timeout=2)) as db:
            row = db.execute("SELECT token FROM mobile_devices WHERE id=? AND revoked=0", (mob_id,)).fetchone()
        if row and row[0]:
            urllib.request.urlopen(f"http://127.0.0.1:18881/api/mobile/ping/{row[0]}", timeout=2).read()
    except Exception:
        pass
    finally:
        ping_slots.release()

def record_mobile_ping(path):
    import urllib.parse, re
    qs=urllib.parse.parse_qs(urllib.parse.urlsplit(path).query)
    mid=(qs.get('ping') or [''])[0].strip()
    if not re.match(r'^m-[0-9a-f]{8,32}$', mid):
        return False
    with guard:
        t=now()
        # 这个入口不鉴权，编号由对方给出：限制内存占用与回写并发。
        if len(mobile_pings)>=4096:
            for old in [k for k,v in mobile_pings.items() if t-v>150]:mobile_pings.pop(old)
            if len(mobile_pings)>=4096:return False
        mobile_pings[mid]=t
    if not ping_slots.acquire(blocking=False):return True
    threading.Thread(target=_bridge_mobile_ping_to_mmw, args=(mid,), daemon=True).start()
    return True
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
    ident,entry,m,devs=verify(raw,signature)
    if not str(entry.get('fid','')).isdigit():raise PermissionError()
    if m.get('kind')=='securitySync':
        acc = load_access_link(ident) or {}
        ident_meta = {
            'owner': smartrealm_access.directory().owner(entry) or str(entry.get('owner') or ''),
            'fid': str(entry.get('fid') or ''),
            'device_id': ident,
            'device_label': str(acc.get('computer') or entry.get('label') or entry.get('hostname') or ident[:8]),
            'os': str(entry.get('os') or ''),
        }
        res = security_telemetry.ingest_security_sync(ident_meta, m)
        return json.dumps(res, ensure_ascii=False).encode('utf-8')
    if m.get('kind') in ('pathStep','pathFinish','pathStart','pathRead'):
        try:return path_control(ident,m,source)
        except PermissionError:raise
        except OSError as e:raise ValueError() from e
    if m.get('kind')=='access':
        with guard:data=access_info(ident,m,source)
        return access_ack(ident,data)
    if m.get('kind')=='meshKey':return mesh_key(ident)
    kind = m.get('kind')
    if kind == 'peerStartRemote':
        remote_audit('remote.command.denied', device=ident, action=kind)
        raise PermissionError()
    if kind in ('peersRemote', 'remoteLease'):
        owners = remote_owners(devs)
        req_owner = owners.get(ident)
        if not req_owner:
            remote_audit('remote.owner.denied', device=ident)
            raise PermissionError()
        if kind == 'remoteLease':
            viewer = m.get('viewerDevice')
            if not isinstance(viewer, str) or (viewer and owners.get(viewer) != req_owner):
                remote_audit('remote.lease.denied', device=ident)
                raise PermissionError()
            return json.dumps(dict(ok=True, allowed=True, viewerKey=devs[viewer]['public'] if viewer else '')).encode()
        out_peers = []
        for did, rec in devs.items():
            if owners.get(did) != req_owner:
                continue
            acc = load_access_link(did) or {}
            mesh_ip = acc.get('meshIp') or ''
            rem_url = acc.get('remoteUrl') or ''
            if rem_url and mesh_ip and ('://127.0.0.1:' in rem_url or '://localhost:' in rem_url):
                rem_url = rem_url.replace('://127.0.0.1:', f'://{mesh_ip}:').replace('://localhost:', f'://{mesh_ip}:')
            out_peers.append({
                'deviceId': did,
                'computer': acc.get('computer') or rec.get('hostname') or rec.get('label') or '',
                'os': rec.get('os') or '',
                'meshIp': mesh_ip,
                'remoteRunning': bool(acc.get('remoteRunning')),
                'remoteUrl': rem_url,
                'publicKey': rec.get('public') or '',
                'seen': acc.get('seen') or 0,
            })
        return json.dumps({'peers': out_peers, 'webRemotePubKey': _web_remote_pubkey_b64()}, ensure_ascii=False).encode()
    with guard:
        if m.get('kind')=='selfCheck':
            row=reports.get(ident)
            if not row:return b'{}'
            view=display(ident,row,True)
            return json.dumps({k:view[k] for k in ('access','ip','received') if k in view}).encode()
        if m.get('kind')=='wait':
            if m.get('pathVersion')==1 and path_ready(ident):
                if path_start(ident,automatic=True)==202:path_due[ident]=now()+PATH_INTERVAL
            def ready():
                fq=fast_jobs.get(ident)
                while fq and fq[0]['until']<=now():
                    fq.pop(0)
                if fq:return True
                j=jobs.get(ident,{})
                return j.get('state')=='queued' and j['until']>now()
            if guard.wait_for(ready,timeout=20):
                fq=fast_jobs.get(ident)
                while fq and fq[0]['until']<=now():
                    fq.pop(0)
                if fq:
                    fj=fq.pop(0)
                    fj.update(state='done')
                    return json.dumps(fj).encode()
                j=jobs[ident]
                if j['action']=='upgrade':
                    j.update(state='done',until=now()+5)
                else:
                    j.update(state='working',until=now()+95)
                if j['action']=='fullPath':
                    with closing(sqlite3.connect(SCORES,timeout=3)) as db,db:
                        db.execute('UPDATE probes SET deadline=? WHERE id=?',(j['until'],j['id']))
                return json.dumps(j).encode()
            return b'{}'
        if m.get('kind')=='connections':
            jid=str(m.get('id') or '')
            wait=conn_waits.get(jid)
            # 不在等待名单里的（迟到或伪造的）直接丢弃，不落内存。
            if wait and wait['device']==ident and isinstance(m.get('data'),dict):
                wait['data']=m['data']
                guard.notify_all()
            return b'{}'
        if m.get('kind')=='decision':
            names=reports.get(ident,{}).get('routes',[])
            with ops.session(SCORES) as db:ops.decision(db,ident,m,m['time'],names)
            return b'{}'
        if m.get('kind')=='networkBest':
            node=str(m.get('node') or '').strip()
            ms=m.get('ms')
            src_ip=source.split(',')[-1].strip() if source else ''
            if node and isinstance(ms,(int,float)) and ms>0:
                network_samples[ident]=dict(node=node,ms=int(ms),source=src_ip,probe=ident[:8],stamp=now())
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
        if isinstance(m.get('lossPct'),(int,float)) and 0<=m['lossPct']<=100:
            result['lossPct']=int(m['lossPct'])
        if isinstance(m.get('jitterMs'),(int,float)) and 0<=m['jitterMs']<=60000:
            result['jitterMs']=int(m['jitterMs'])
        if isinstance(m.get('p95Ms'),(int,float)) and 0<=m['p95Ms']<=60000:
            result['p95Ms']=int(m['p95Ms'])
        if isinstance(m.get('downMbps'),(int,float)) and 0<=m['downMbps']<=10000:
            result['downMbps']=round(float(m['downMbps']),1)
        if isinstance(m.get('trafficUp'),(int,float)) and isinstance(m.get('trafficDown'),(int,float)):
            tr_info=record_device_traffic(ident,m['trafficUp'],m['trafficDown'],m.get('upRate',0),m.get('downRate',0),now())
            if tr_info:result['traffic']=tr_info
        elif 'traffic' in old:
            result['traffic']=old['traffic']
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
        fixed_source=m.get('fixedSource') if m.get('fixedSource') in ('manual','smart','') else ''
        smart_target=None
        with ops.session(SCORES) as db:
            smart_pinned=ops.is_smart_pinned(db,ident,result['fixed'],fixed_source)
            if smart_pinned:
                result['strategy']='scored'
                result['fixedSource']='smart'
            elif result['fixed']:
                result['fixedSource']='manual'
                if fixed_source=='manual':
                    ops.clear_smart_pin(db,ident)
            else:
                result['fixedSource']=''
                cur_j=jobs.get(ident,{})
                if not (cur_j.get('smart') and cur_j.get('state') in ('queued','working') and cur_j.get('until',0)>now()):
                    ops.clear_smart_pin(db,ident)
            rec_action=''
            if m.get('id'):
                rec_action='smart_select' if (job['action']=='select' and job.get('smart')) else job['action']
            ops.record(db,ident,result,m,m['time'],rec_action)
            if not m.get('id') and result.get('scores') and (not result.get('fixed') or smart_pinned):
                smart_target=ops.maybe_smart_pick(db,ident,result['scores'],result['node'],result['fixed'],now(),result,smart_pinned=smart_pinned)
        reports[ident]=result
        if smart_target and (jobs.get(ident,{}).get('until',0)<=now() or jobs.get(ident,{}).get('state') not in ('queued','working')):
            jobs[ident]=dict(id=secrets.token_hex(12),action='select',node=smart_target,smart=True,state='queued',start=now(),until=now()+25)
            guard.notify_all()
        if m.get('id'):job.update(state='done')
        elif 'strategy' in result and 'scores' in result:
            return json.dumps({'blocked':[k for k,s in result['scores'].items() if 'until' in s or s['reason']=='已排除'],'choices':{k:[s['combined'],s['last']] for k,s in result['scores'].items() if 'combined' in s}}).encode()
        return b'{}'


def _traffic_day(ts):
    import datetime
    return datetime.datetime.fromtimestamp(int(ts) + 8 * 3600, datetime.timezone.utc).strftime("%Y-%m-%d")

def load_device_traffic_history(db, ident, ts):
    try:
        db.execute("""
            CREATE TABLE IF NOT EXISTS device_traffic_hourly(
              device TEXT, hour INTEGER, up INTEGER DEFAULT 0, down INTEGER DEFAULT 0,
              PRIMARY KEY(device, hour)
            )
        """)
        cutoff = (int(ts) // 3600) - 31 * 24
        rows = db.execute(
            "SELECT hour, up, down FROM device_traffic_hourly WHERE device=? AND hour>=? ORDER BY hour ASC",
            (ident, cutoff),
        ).fetchall()
        return [[int(h), int(u), int(d)] for h, u, d in rows]
    except Exception:
        return []

def record_device_traffic(ident, raw_up, raw_down, up_rate, down_rate, ts):
    try:
        raw_up = max(0, int(raw_up))
        raw_down = max(0, int(raw_down))
        up_rate = max(0, int(up_rate or 0))
        down_rate = max(0, int(down_rate or 0))
        day = _traffic_day(ts)
        hour = int(ts) // 3600
        with closing(sqlite3.connect(SCORES, timeout=3)) as db, db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS device_traffic(
                  device TEXT, day TEXT, up INTEGER DEFAULT 0, down INTEGER DEFAULT 0,
                  last_up INTEGER DEFAULT 0, last_down INTEGER DEFAULT 0, updated INTEGER DEFAULT 0,
                  PRIMARY KEY(device, day)
                )
            """)
            db.execute("""
                CREATE TABLE IF NOT EXISTS device_traffic_hourly(
                  device TEXT, hour INTEGER, up INTEGER DEFAULT 0, down INTEGER DEFAULT 0,
                  PRIMARY KEY(device, hour)
                )
            """)
            # Track monotonic delta per device across restarts/day rollovers
            prev = db.execute(
                "SELECT day, up, down, last_up, last_down FROM device_traffic WHERE device=? ORDER BY updated DESC LIMIT 1",
                (ident,),
            ).fetchone()
            du, dd = 0, 0
            next_last_up, next_last_down = raw_up, raw_down
            if prev:
                p_day, p_up, p_down, last_up, last_down = prev
                if raw_up >= last_up:
                    du = raw_up - last_up
                elif raw_up < last_up * 0.5 and (last_up - raw_up) > 50 * 1024 * 1024:
                    # Genuine counter reset (new traffic.json / wiped state)
                    du = raw_up
                else:
                    # Minor flush-lag dip across hot-upgrade/restart: ignore & keep high-water mark
                    du = 0
                    next_last_up = last_up
                if raw_down >= last_down:
                    dd = raw_down - last_down
                elif raw_down < last_down * 0.5 and (last_down - raw_down) > 50 * 1024 * 1024:
                    dd = raw_down
                else:
                    dd = 0
                    next_last_down = last_down
                # Guard against huge bogus jumps
                if du > 200 * 1024**3: du = 0
                if dd > 200 * 1024**3: dd = 0
            cur_day = db.execute(
                "SELECT up, down FROM device_traffic WHERE device=? AND day=?", (ident, day)
            ).fetchone()
            if cur_day:
                new_up = cur_day[0] + du
                new_down = cur_day[1] + dd
                db.execute(
                    "UPDATE device_traffic SET up=?, down=?, last_up=?, last_down=?, updated=? WHERE device=? AND day=?",
                    (new_up, new_down, next_last_up, next_last_down, int(ts), ident, day),
                )
            else:
                new_up, new_down = du, dd
                db.execute(
                    "INSERT INTO device_traffic(device, day, up, down, last_up, last_down, updated) VALUES(?,?,?,?,?,?,?)",
                    (ident, day, new_up, new_down, raw_up, raw_down, int(ts)),
                )
            # Record hourly bucket (seed current hour with today's accumulated traffic on first migration)
            day_start_hour = ((hour + 8) // 24) * 24 - 8
            has_today_hr = db.execute(
                "SELECT 1 FROM device_traffic_hourly WHERE device=? AND hour>=? LIMIT 1",
                (ident, day_start_hour),
            ).fetchone()
            if not has_today_hr and (new_up > 0 or new_down > 0):
                db.execute(
                    "INSERT INTO device_traffic_hourly(device, hour, up, down) VALUES(?,?,?,?) "
                    "ON CONFLICT(device, hour) DO UPDATE SET up=up+excluded.up, down=down+excluded.down",
                    (ident, hour, new_up, new_down),
                )
            elif du > 0 or dd > 0:
                db.execute(
                    "INSERT INTO device_traffic_hourly(device, hour, up, down) VALUES(?,?,?,?) "
                    "ON CONFLICT(device, hour) DO UPDATE SET up=up+excluded.up, down=down+excluded.down",
                    (ident, hour, du, dd),
                )
            # Prune hourly buckets older than 32 days
            db.execute("DELETE FROM device_traffic_hourly WHERE device=? AND hour<?", (ident, hour - 32 * 24))
            tot = db.execute(
                "SELECT COALESCE(SUM(up),0), COALESCE(SUM(down),0) FROM device_traffic WHERE device=?", (ident,)
            ).fetchone()
            history = load_device_traffic_history(db, ident, ts)
            return {
                "todayUp": int(new_up),
                "todayDown": int(new_down),
                "totalUp": int(tot[0] or 0),
                "totalDown": int(tot[1] or 0),
                "upRate": up_rate,
                "downRate": down_rate,
                "day": day,
                "history": history,
            }
    except Exception:
        return None

def live_connections(ident):
    """向设备要一次实时连接快照。走快速队列，不占用也不覆盖正在执行的控制任务。"""
    with guard:
        row=reports.get(ident,{})
        if now()-row.get('received',0)>130 or 'routes' not in row:raise Reject(409)
        q=fast_jobs.setdefault(ident,[])
        q[:]=[j for j in q if j['until']>now()]
        if len(q)>=20:raise Reject(429)
        jid=secrets.token_hex(12)
        wait=conn_waits[jid]=dict(device=ident)
        q.append(dict(id=jid,action='connections',node='',state='queued',start=now(),until=now()+15))
        guard.notify_all()
        try:guard.wait_for(lambda:'data' in wait,timeout=8)
        finally:
            conn_waits.pop(jid,None)
            q[:]=[j for j in q if j['id']!=jid]
        return wait.get('data')

def display(ident,row,can_control):
    result={k:row[k] for k in ('device','received','ip','node','delay')}
    if can_control and 'routes' in row:
        result=dict(row)
        if last_path(ident):result['fullPath']=last_path(ident)
        result['pathLog']=probe_log(ident)
        link=load_access_link(ident)
        if link:result['access']=link
        with ops.session(SCORES) as db:
            result['dispatch']=ops.view(db,ident,now())
            if isinstance(result.get('traffic'), dict) and not result['traffic'].get('history'):
                result['traffic'] = dict(result['traffic'], history=load_device_traffic_history(db, ident, now()))
        job=jobs.get(ident)
        if job:
            state=job['state']
            if state in ('queued','working') and now()>=job['until']:state='expired'
            result.update(state=state,action=job['action'],jobId=job.get('id',''),jobError=job.get('error',''))
    return result

def record(raw,signature):
    ident,_,msg,_=verify(raw,signature)
    if set(msg)!={'device','node','time','delay','ip'}:raise ValueError()
    now=int(time.time())
    if type(msg['delay'])!=int or not 0<msg['delay']<=60000:raise ValueError()
    name=msg['node']
    if not isinstance(name,str) or not 0<len(name)<=120 or not name.isprintable() or name in ('DIRECT','REJECT','COMPATIBLE','PASS'):raise ValueError()
    ip=ipaddress.IPv4Address(str(msg['ip']))
    if not ip.is_global:raise ValueError()
    with guard:
        last=reports.get(ident)
        if last and (last['time']>=msg['time'] or now-last['received']<15):raise PermissionError()
        reports[ident]=dict(msg,received=now,ip=str(ip),device=ident[:8])
    return str(ip)

def panel_token(headers):
    """取面板登录令牌：请求头，或浏览器自动带上的 Cookie。规则与 internal/auth/session_cookie.go 一致。"""
    token=(headers.get('MM-Authorization') or '').strip()
    if token:return token
    site=headers.get('Sec-Fetch-Site')
    if site:
        if site not in ('same-origin','none'):return ''
    elif headers.get('Origin'):
        host=urlsplit(headers['Origin']).netloc.lower()
        if not host or host not in ((headers.get('Host') or '').lower(),(headers.get('X-Forwarded-Host') or '').lower()):return ''
    cookies=dict(part.strip().partition('=')[::2] for part in (headers.get('Cookie') or '').split(';'))
    return cookies.get('__Host-mmw_session') or cookies.get('mmw_session') or ''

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
from urllib.parse import unquote,urlsplit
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

def allowed_files(files):
    return {str(f['id']) for f in files if f.get('id') is not None}

def save_alias(profile,files,req):
    alias=req.get('alias')
    if not isinstance(alias,str) or len(alias)>32 or any(not c.isprintable() for c in alias):return 400
    ident,_=pick_device(profile,files,req.get('device'))
    with ops.session(SCORES) as db:ops.write(db,alias_key(profile['username'],ident),dict(alias=alias.strip()))
    return 204

def visible(data,profile,files):
    if not profile.get('username'):raise PermissionError()
    allowed=allowed_files(files)
    clients={k:v for k,v in data['clients'].items() if k in allowed}
    if not clients:raise PermissionError()
    registry=owned_devices(profile,files)
    try:
        remote_users = remote_owners(remote_devices())
    except Reject:
        remote_users = {}
    with guard:
        for ident,entry in registry.items():
            fid=str(entry['fid'])
            if fid not in clients:
                clients[fid]=dict(last=0,rate=[0,0],history=[],landing=ops.TARGET,devices=[])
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
            device['remoteEligible'] = remote_users.get(ident) == profile['username']
            device['webRemoteReady'] = device['remoteEligible'] and web_remote_ready(acc)
            if not device['remoteEligible'] and isinstance(acc, dict):
                device['access'] = {k:v for k,v in acc.items() if not k.startswith('remote')}
            clients[fid].setdefault('devices',[]).append(device)
    for fid in list(clients.keys()):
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


def monitor_snapshot():
    """设备告警与周报素材。由后台线程定时上报给 notifier，不依赖有人打开面板。"""
    access=smartrealm_access.directory()
    registry=devices()
    t=now()
    with guard:
        live=[(i,r,load_access_link(i) or {}) for i,r in reports.items() if i in registry]
    alerts=[]
    routes={}
    breakers=0
    for ident,row,link in live:
        entry=registry[ident]
        scores=row.get('scores') or {}
        broken=[n for n,s in scores.items() if s.get('until')]
        breakers+=len(broken)
        for name,s in scores.items():
            if s.get('combined') is None or s.get('reason'):continue
            short=re.sub(r'^(WgetCloud|JMS)-',r'\1 · ',re.sub(r'\s*→\s*SmartRealm$','',name).strip())
            item=dict(name=short,score=round(float(s['combined']),1),ms=int(s.get('median') or s.get('effective') or 0))
            if short not in routes or item['score']>routes[short]['score']:routes[short]=item
        if t-row['received']>130:continue
        who=str(link.get('computer') or entry.get('label') or entry.get('hostname') or '设备')
        base=dict(fid=str(entry.get('fid')),owner=access.owner(entry))
        if row.get('ip') and row['ip']!=ops.TARGET:
            alerts.append(dict(base,key='device-exit:'+ident,text=f"{who} · 出口漂移 {row['ip']}"))
        widespread=len(broken)>=max(5,math.ceil(len(scores)*0.3)) or len(scores)-len(broken)<=3
        if broken and (row.get('node') in broken or widespread):
            alerts.append(dict(base,key='device-breaker:'+ident,text=f'{who} · {len(broken)}/{len(scores)} 条线路熔断（需关注）'))
    with ops.session(SCORES) as db:
        switches,=db.execute("SELECT count(*) FROM journal WHERE kind='changed' AND stamp>=?",(t-86400,)).fetchone()
    top=sorted(routes.values(),key=lambda x:x['score'],reverse=True)[:3]
    return dict(op='monitor_report',devices=alerts,digest=dict(topRoutes=top,switches24h=switches,breakers=breakers))

# 重启后先等各设备重新上报，否则会把“还没收到”当成“已恢复”。
MONITOR_WARMUP=180
def monitor_loop():
    time.sleep(MONITOR_WARMUP)
    while True:
        try:notify_rpc(monitor_snapshot(),timeout=5)
        except Exception as e:log(f'设备状态上报失败: {e!r}')
        time.sleep(60)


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


AGENT_ASSET_DIR = Path("/srv/smartrealm-agent")
CORE_ASSET_DIR = Path("/srv/smartrealm-core")
AGENT_ASSET_ALLOW = {
    "install.sh", "install.ps1", "upgrade.sh", "upgrade.ps1",
    "SHA256SUMS.txt", "SHA256SUMS.txt.sig",
    "smartrealm-agent-darwin-arm64", "smartrealm-agent-darwin-amd64",
    "smartrealm-agent-linux-amd64", "smartrealm-agent-linux-arm64",
    "smartrealm-agent-windows-amd64.exe",
}
CORE_ASSET_ALLOW = {
    "SHA256SUMS.txt", "core-release.txt", "core-release.txt.sig",
    "mihomo-darwin-arm64.gz", "mihomo-darwin-amd64.gz",
    "mihomo-linux-amd64.gz", "mihomo-linux-arm64.gz",
    "mihomo-windows-amd64.gz",
    "GeoSite.dat.gz", "Country.mmdb.gz",
    "tailremote-darwin-arm64.zip", "tailremote-windows-amd64.zip",
}
def _serve_agent_asset(handler, req_path):
    name = req_path[len("/agent/"):].split("?", 1)[0].strip("/")
    if name.startswith("core/"):
        cname = name[len("core/"):]
        if cname not in CORE_ASSET_ALLOW:
            handler.send_response(404); handler.end_headers(); return True
        fp = CORE_ASSET_DIR / cname
    elif name in AGENT_ASSET_ALLOW:
        fp = AGENT_ASSET_DIR / name
    else:
        handler.send_response(404); handler.end_headers(); return True
    try:
        st = fp.stat()
    except OSError:
        handler.send_response(404); handler.end_headers(); return True
    ct = "text/plain; charset=utf-8" if name.endswith((".sh", ".ps1", ".txt", ".sig")) else "application/octet-stream"
    handler.send_response(200)
    handler.send_header("Content-Type", ct)
    handler.send_header("Content-Length", str(st.st_size))
    handler.send_header("Cache-Control", "public, max-age=300")
    handler.end_headers()
    if handler.command != "HEAD":
        with fp.open("rb") as f:
            while True:
                chunk = f.read(65536)
                if not chunk:
                    break
                handler.wfile.write(chunk)
    return True

BODY_SECONDS=20
BODY_PER_CLIENT=32
bodies={}
body_guard=threading.Lock()

class Handler(BaseHTTPRequestHandler):
    # 单次收发的上限。长轮询最多等 20 秒，期间没有套接字读写，不受影响。
    timeout=30
    def log_message(self,*args):pass
    def read_body(self,limit):
        """读取请求正文。此时多半还没鉴权：限制大小、总时长（慢速滴灌也会超时）和单个来源的并发。"""
        size=int(self.headers.get('Content-Length','0'))
        if not 0<size<=limit:raise ValueError()
        peer=(self.headers.get('X-Forwarded-For') or self.client_address[0]).split(',')[-1].strip()
        with body_guard:
            if bodies.get(peer,0)>=BODY_PER_CLIENT:raise Reject(429)
            bodies[peer]=bodies.get(peer,0)+1
        data=bytearray()
        end=time.monotonic()+BODY_SECONDS
        try:
            while len(data)<size:
                left=end-time.monotonic()
                if left<=0:raise Reject(408)
                self.connection.settimeout(left)
                chunk=self.rfile.read1(size-len(data))
                if not chunk:raise ValueError()
                data+=chunk
        except socket.timeout:raise Reject(408)
        finally:
            self.connection.settimeout(self.timeout)
            with body_guard:
                bodies[peer]-=1
                if not bodies[peer]:del bodies[peer]
        return bytes(data)
    def do_HEAD(self):
        if self.path.startswith("/agent/"):
            _serve_agent_asset(self, self.path); return
        if self.path.startswith('/api/smartrealm/mobile-enroll') and 'ping=' in self.path:
            status=204 if record_mobile_ping(self.path) else 400
            self.send_response(status)
            self.send_header('Cache-Control','no-store')
            self.end_headers()
            return
        try:status=receipt(self.path,self.headers.get('X-Forwarded-For',''))
        except (ValueError,OSError,sqlite3.Error):status=503
        self.send_response(status)
        self.send_header('Cache-Control','no-store')
        self.end_headers()
    def do_POST(self):
        try:self.post()
        except Reject as e:self.send_error(e.code)
    def post(self):
        if self.path.startswith('/api/smartrealm/mobile-enroll'):
            try:
                req=json.loads(self.read_body(4096))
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
            except Reject:raise
            except Exception:
                return self.send_error(400)
        if self.path!='/api/smartrealm/overview':return self.send_error(404)
        if 'X-SR-Signature' in self.headers:
            try:
                if self.headers.get('X-SR-Control')=='1':
                    reply=control(self.read_body(262144),self.headers['X-SR-Signature'],self.headers.get('X-Forwarded-For',''))
                    self.send_response(200)
                    self.send_header('Cache-Control','private, no-store')
                    self.end_headers()
                    self.wfile.write(reply)
                    return
                ip=record(self.read_body(1024),self.headers['X-SR-Signature'])
            except (PermissionError,InvalidSignature):return self.send_error(403)
            except (ValueError,TypeError,KeyError):return self.send_error(400)
            self.send_response(200)
            self.send_header('Cache-Control','private, no-store')
            self.end_headers()
            self.wfile.write(ip.encode())
            return
        if self.headers.get('X-SR-Enroll')=='1':
            try:
                req=json.loads(self.read_body(2048))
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
            except Reject:raise
            except Exception:
                return self.send_error(400)
        token=panel_token(self.headers)
        if not token:return self.send_error(401)
        try:
            profile=authorized('user/profile',token)
            if not profile.get('username'):raise PermissionError()
            try:req=json.loads(self.read_body(20000))
            except ValueError:return self.send_error(400)
            if not isinstance(req,dict):return self.send_error(400)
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
            if cmd=='securityAnalytics':
                files=authorized('subscriptions',token)['subscriptions']
                fids=[str(x) for x in sorted(allowed_files(files))]
                data=security_telemetry.query_security_analytics(profile.get('is_admin') is True, profile['username'], fids, req, **telemetry_scope(profile['username'],files))
                body=json.dumps(data,ensure_ascii=False).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type','application/json')
                self.send_header('Cache-Control','private, no-store')
                self.send_header('Content-Length',str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if cmd=='securityDomains':
                files=authorized('subscriptions',token)['subscriptions']
                fids=[str(x) for x in sorted(allowed_files(files))]
                data=security_telemetry.query_security_domains(profile.get('is_admin') is True, profile['username'], fids, req, **telemetry_scope(profile['username'],files))
                body=json.dumps(data,ensure_ascii=False).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type','application/json')
                self.send_header('Cache-Control','private, no-store')
                self.send_header('Content-Length',str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if cmd=='setDomainVerdict':
                data=security_telemetry.set_domain_verdict(profile.get('is_admin') is True, profile['username'], req)
                body=json.dumps(data,ensure_ascii=False).encode('utf-8')
                self.send_response(200 if data.get('ok') else 400)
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
            if cmd=='webRemoteTicket':
                files=authorized('subscriptions',token)['subscriptions']
                try:data=issue_web_remote_ticket(profile,files,req)
                except ValueError:raise Reject(400)
                body=json.dumps(data,ensure_ascii=False).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type','application/json')
                self.send_header('Cache-Control','private, no-store')
                self.send_header('Content-Length',str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if cmd=='alias':
                status=save_alias(profile,authorized('subscriptions',token)['subscriptions'],req)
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
                    'isAdmin':profile.get('is_admin') is True,
                    'owner':req.get('owner'),
                },timeout=5)
                if cmd == 'device_revoke' and isinstance(res, dict) and res.get('ok'):
                    rev = str((res.get('data') or {}).get('revoked') or req.get('device') or '').strip()
                    if rev:
                        with guard:
                            for k in [k for k in list(reports.keys()) if k == rev or k[:8] == rev]:
                                reports.pop(k, None)
                                jobs.pop(k, None)
                                path_runs.pop(k, None)
                                path_starts.pop(k, None)
                                path_due.pop(k, None)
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
                files=authorized('subscriptions',token)['subscriptions']
                ident,_=pick_device(profile,files,req.get('device'))
                snap=live_connections(ident)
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
            if cmd in ('measure','all','select','auto','preferences','fullPath','upgrade','refreshSub','migrateCore','startRemote','stopRemote','addGuardDomain','addExemptDomain'):
                status=enqueue(req,authorized('subscriptions',token)['subscriptions'],profile,token)
                self.send_response(status)
                self.send_header('Cache-Control','no-store')
                self.end_headers()
                return
            if profile.get('is_admin') is not True:raise PermissionError()
            if cmd=='cost':
                key=req.get('provider')
                price=req.get('price')
                if not isinstance(key,str) or not 0<len(key)<=64 or not key.isprintable() or key.lower().startswith('smartrealm') or type(price) not in (int,float) or not 0<=price<=100000 or req.get('currency') not in ('CNY','USD'):return self.send_error(400)
                with ops.session(SCORES) as db:ops.write(db,'cost:'+key,dict(price=price,currency=req['currency']))
                self.send_response(204);self.end_headers();return

            if cmd=='hardening':
                act=str(req.get('op') or '')
                wire=None
                if act=='ssfp_on': wire=b'ssfp:on'
                elif act=='ssfp_off': wire=b'ssfp:off'
                elif act=='latency_on': wire=b'latency:on'
                elif act=='latency_off': wire=b'latency:off'
                elif act=='latency_set':
                    ms=int(req.get('delayMs') or 0)
                    if not (40<=ms<=300): return self.send_error(400)
                    wire=f'latency:set:{ms}'.encode('ascii')
                else:
                    return self.send_error(400)
                sample=Path('/var/lib/smartrealm-monitor/sample.json')
                old_t=json.loads(sample.read_text()).get('time',0)
                with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as s:
                    s.settimeout(25)
                    s.connect('/var/lib/smartrealm-monitor/request.sock')
                    s.sendall(wire)
                    if s.recv(8)!=b'ok': return self.send_error(500)
                until=time.monotonic()+12
                while json.loads(sample.read_text()).get('time',0)<=old_t:
                    if time.monotonic()>until: break
                    time.sleep(.25)
                hdata=json.loads(sample.read_text()).get('hardening') or {}
                body=json.dumps({'ok':True,'hardening':hdata},ensure_ascii=False).encode('utf-8')
                self.send_response(200)
                self.send_header('Cache-Control','no-store')
                self.send_header('Content-Type','application/json')
                self.send_header('Content-Length',str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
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
        except Reject:raise
        except PermissionError:self.send_error(403)
        except Exception as e:
            log(f'请求处理失败: {e!r}')
            self.send_error(503)
    def do_GET(self):
        if self.path.startswith("/agent/"):
            _serve_agent_asset(self, self.path); return
        if self.path.startswith('/api/smartrealm/mobile-enroll'):
            if 'burst=' in self.path:
                import urllib.parse
                qs=urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
                br=(qs.get('burst') or [''])[0].strip()
                sz=max(4096,min(262144,int(br))) if br.isdigit() else 131072
                payload_bytes=(b"SR"*((sz+1)//2))[:sz]
                self.send_response(200)
                self.send_header('Content-Type','application/octet-stream')
                self.send_header('Cache-Control','no-store')
                self.send_header('Content-Length',str(len(payload_bytes)))
                self.end_headers()
                self.wfile.write(payload_bytes)
                return
            if 'ping=' in self.path:
                status=204 if record_mobile_ping(self.path) else 400
                self.send_response(status)
                self.send_header('Cache-Control','no-store')
                self.end_headers()
                return
            body = Path('/usr/local/share/smartrealm-mobile-enroll.html').read_bytes()
            self.send_response(200)
            self.send_header('Cache-Control', 'private, no-store')
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if self.path!='/api/smartrealm/overview':return self.send_error(404)
        token=panel_token(self.headers)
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
                    notify_rpc({'op':'sync_context','username':profile['username'],'isAdmin':True,'fids':sorted(allowed_files(files)),'fidNames':{str(f['id']):f.get('name') or f.get('filename') or str(f['id']) for f in files}},timeout=2)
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
                        try:
                            _smpl = json.loads(Path('/var/lib/smartrealm-monitor/sample.json').read_text())
                            if isinstance(_smpl.get('hardening'), dict):
                                result['hardening'] = _smpl['hardening']
                        except Exception:
                            pass
                    sw1h_map={}
                    try:
                        with closing(sqlite3.connect(SCORES,timeout=2)) as sdb:
                            for dv,cnt in sdb.execute("SELECT substr(device,1,8), count(*) FROM journal WHERE kind='changed' AND stamp>? GROUP BY substr(device,1,8)",(now()-3600,)).fetchall():
                                sw1h_map[dv]=cnt
                    except Exception:pass
                    for fid_k,cval in (result.get('clients') or {}).items():
                        fname_l=str(fid_names.get(str(fid_k),'')).lower()
                        exp_rc=None
                        personal_rc=0
                        for rk,rv in rc_map.items():
                            if rk in ('','__global__','global'):continue
                            short_rk=rk[3:] if rk.startswith('sr-') else rk
                            if short_rk and (rk==fname_l or short_rk==fname_l or short_rk in fname_l):
                                personal_rc=rv;break
                        global_rc=rc_map.get('__global__',0) or rc_map.get('',0) or rc_map.get('global',0)
                        if personal_rc or global_rc:
                            exp_rc=personal_rc+global_rc
                        for drow in cval.get('devices') or []:
                            reasons=[]
                            acc=drow.get('access') or {}
                            dev_rc=acc.get('ruleCount')
                            sw1h=sw1h_map.get(drow.get('device',''),0)
                            _ver_s = str(acc.get('agentVersion') or '').lstrip('vV')
                            _smart_capable = False
                            try:
                                _vp = tuple(int(x) for x in _ver_s.split('.')[:3])
                                _smart_capable = len(_vp) >= 3 and _vp >= SMART_SPLIT_MIN_AGENT
                            except Exception:
                                _smart_capable = False
                            if isinstance(dev_rc,int) and isinstance(exp_rc,int) and exp_rc>0:
                                if _smart_capable:
                                    if dev_rc < exp_rc:
                                        reasons.append(f'本机生效规则 {dev_rc} 条少于服务端 {exp_rc} 条')
                                elif not (exp_rc <= dev_rc <= exp_rc + LEGACY_RULE_TOLERANCE):
                                    reasons.append(f'本机生效规则 {dev_rc} 条与服务端 {exp_rc} 条不一致')
                            if blocked_set and any(r in blocked_set for r in (drow.get('routes') or [])):
                                reasons.append('包含已全局屏蔽节点，建议更新订阅摘除')
                            drow['subDrift']={'stale':bool(reasons),'reasons':reasons,'ruleCount':dev_rc,'expectedRuleCount':exp_rc,'switches1h':sw1h}
                nr=notify_rpc({'op':'status','username':profile['username'],'isAdmin':profile.get('is_admin') is True,'fids':fids},timeout=3)
                if nr.get('ok'):result['notify']=nr.get('data')
                sr=notify_rpc({'op':'sites_status','username':profile['username']},timeout=3)
                if sr.get('ok'):result['customSites']=sr.get('data')
                mr=notify_rpc({'op':'mobile_list','fids':fids,'username':profile['username'],'isAdmin':profile.get('is_admin') is True},timeout=3)
                if mr.get('ok'):
                    mobs=mr.get('data') or []
                    t_now=now()
                    with guard:
                        mp=dict(mobile_pings)
                    for m in mobs:
                        lp=mp.get(m.get('id',''),0)
                        m['vpnLastSeen']=lp
                        m['vpnOnline']=bool(lp and (t_now-lp)<=150)
                    result['mobileDevices']=mobs
                dr=notify_rpc({'op':'device_list','fids':fids,'username':profile['username'],'isAdmin':profile.get('is_admin') is True},timeout=3)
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
                try:
                    if fids:
                        ph = ",".join("?" for _ in fids)
                        with closing(sqlite3.connect("file:/opt/smartrealm-miaomiaowu/data/traffic.db?mode=ro", uri=True, timeout=2)) as vdb:
                            vrows = vdb.execute(
                                f"""SELECT v.fid, v.client, v.visited FROM subscription_visits v
                                   JOIN (SELECT fid, MAX(visited) AS mv FROM subscription_visits WHERE fid IN ({ph}) GROUP BY fid) m
                                   ON v.fid = m.fid AND v.visited = m.mv
                                   GROUP BY v.fid""",
                                [int(x) for x in fids],
                            ).fetchall()
                            result['subscriptionVisits'] = {
                                str(vfid): {'client': str(vcli or ""), 'visited': int(vts or 0)}
                                for vfid, vcli, vts in vrows
                            }
                except Exception:
                    pass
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
            src=str((load_access_link(ident) or {}).get("source") or "")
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

# 上限要大于“在线设备数（每台一条长轮询）+ 面板并发”，同时远小于进程的文件句柄上限。
MAX_CONNECTIONS=256

class OverviewServer(ThreadingHTTPServer):
    request_queue_size=96
    daemon_threads=True
    def __init__(self,*args,**kw):
        self.slots=threading.BoundedSemaphore(MAX_CONNECTIONS)
        super().__init__(*args,**kw)
    def process_request(self,request,client_address):
        if not self.slots.acquire(blocking=False):
            try:
                request.settimeout(1)
                request.sendall(b'HTTP/1.0 503 Service Unavailable\r\nRetry-After: 5\r\nContent-Length: 0\r\n\r\n')
            except OSError:pass
            self.shutdown_request(request)
            return
        try:super().process_request(request,client_address)
        except BaseException:
            self.slots.release()
            raise
    def process_request_thread(self,request,client_address):
        try:super().process_request_thread(request,client_address)
        finally:self.slots.release()

if __name__=='__main__':
    # 附属功能起不来时只记日志，不能拖垮面板主服务。
    try:_start_follow_unix_server()
    except OSError as e:log(f'同入口优选服务未启动: {e}')
    threading.Thread(target=monitor_loop,daemon=True).start()
    OverviewServer(('127.0.0.1',18974),Handler).serve_forever()
