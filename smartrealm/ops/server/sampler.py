import select,os,sys,time,sqlite3,json,socket,ipaddress,subprocess,shutil,urllib.request,uuid,secrets,base64
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from collections import deque
from contextlib import closing
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from usage import discover_bindings,SOURCE,DEST

ROOT=Path('/var/lib/smartrealm-monitor')
TARGET_IP=os.environ.get('SR_TARGET_IP','203.0.113.10')

def _detect_wan_iface():
    explicit=os.environ.get('SR_WAN_IFACE','').strip()
    if explicit and Path('/sys/class/net',explicit,'statistics').exists():
        return explicit
    try:
        for line in Path('/proc/net/route').read_text().splitlines()[1:]:
            parts=line.split()
            if len(parts)>=2 and parts[1]=='00000000' and Path('/sys/class/net',parts[0],'statistics').exists():
                return parts[0]
    except OSError:
        pass
    try:
        for p in sorted(Path('/sys/class/net').iterdir()):
            if p.name!='lo' and (p/'statistics'/'tx_bytes').exists():
                return p.name
    except OSError:
        pass
    return 'eth0'

WAN_IFACE=_detect_wan_iface()

def _load_ingress_countries():
    raw=os.environ.get('SR_INGRESS_COUNTRIES_JSON','').strip()
    if raw:
        try:
            d=json.loads(raw)
            if isinstance(d,dict):return d
        except Exception:pass
    for fp in ('/etc/smartrealm-ingress-countries.json',str(ROOT/'ingress-countries.json')):
        pf=Path(fp)
        if pf.exists():
            try:
                d=json.loads(pf.read_text())
                if isinstance(d,dict):return d
            except Exception:pass
    return {}

def rows(file,query):
    with closing(sqlite3.connect('file:'+file+'?mode=ro',uri=True,timeout=2)) as db:
        return db.execute(query).fetchall()

# 面板把节点配置加密后存库，格式见 internal/storage/url_cipher.go。
SEALED='enc:v1:'
def unsealer():
    """返回 SQL 函数 plain()：解开密文，未加密的原样返回。密钥每轮重读，恢复备份后不必重启。"""
    aead=None
    def plain(stored):
        nonlocal aead
        if not isinstance(stored,str) or not stored.startswith(SEALED):return stored
        if aead is None:
            key=Path(os.environ.get('SUBSCRIPTION_KEY_FILE') or Path(DEST).with_name('subscription_url.key'))
            aead=AESGCM(HKDF(hashes.SHA256(),32,None,b'miaomiaowu subscription url enc').derive(bytes.fromhex(key.read_text().strip())))
        body=stored[len(SEALED):]
        raw=base64.urlsafe_b64decode(body+'='*(-len(body)%4))
        return aead.decrypt(raw[:12],raw[12:],None).decode()
    return plain

def panel_rows(query):
    with closing(sqlite3.connect('file:'+DEST+'?mode=ro',uri=True,timeout=2)) as db:
        db.create_function('plain',1,unsealer())
        return db.execute(query).fetchall()

def ticks():
    c=list(map(int,Path('/proc/stat').read_text().splitlines()[0].split()[1:9]))
    return time.monotonic(),sum(c),c[3]+c[4],*[int(Path('/sys/class/net',WAN_IFACE,'statistics',d+'_bytes').read_text()) for d in ('tx','rx')]

def system(prev,cur):
    t,c,i,tx,rx=cur
    dt=t-prev[0]
    mem={s.split(':')[0]:int(s.split()[1]) for s in Path('/proc/meminfo').read_text().splitlines()}
    fs=shutil.disk_usage('/')
    procs=set()
    for p in Path('/proc').glob('[0-9]*/comm'):
        try:procs.add(p.read_text().strip())
        except OSError:pass
    services={'Caddy':'caddy' in procs,'3X-UI':'x-ui' in procs,'Xray':any(n.startswith('xray-linux') for n in procs)}
    try:
        with urllib.request.urlopen('http://127.0.0.1:18881/api/setup/status',timeout=2) as r:
            services['妙妙屋']=json.load(r).get('needs_setup') is False
    except Exception:services['妙妙屋']=False
    links=subprocess.check_output(['ss','-Htn','state','established','(','dst','127.0.0.1','and','dport','=',':18444',')'],timeout=3).splitlines()
    return dict(cpu=round(100*(1-(i-prev[2])/max(1,c-prev[1])),1),cores=os.cpu_count(),load=round(os.getloadavg()[0],2),
        memory=[(mem['MemTotal']-mem['MemAvailable'])*1024,mem['MemTotal']*1024],disk=[fs.used,fs.total],
        uptime=int(float(Path('/proc/uptime').read_text().split()[0])),services=services,connections=len(links),
        tx=max(0,round((tx-prev[3])/dt)),rx=max(0,round((rx-prev[4])/dt)))

# Optional provider ingress IP -> country map loaded from config/env (never hardcoded in repo).
COUNTRIES=_load_ingress_countries()
def probe(item):
    tag,name,host,port=item
    label=name.removeprefix(tag+'-')
    if tag=='JMS':label=label.split('@')[-1].split('.')[0]
    ms=None
    country=None
    try:
        for af,_,_,_,addr in socket.getaddrinfo(host,int(port),type=socket.SOCK_STREAM):
            ip=ipaddress.ip_address(addr[0])
            if not ip.is_global or ip.is_multicast:continue
            if tag=="JMS":country=COUNTRIES.get(str(ip))
            try:
                with socket.socket(af,socket.SOCK_STREAM) as s:
                    s.settimeout(3)
                    t=time.monotonic()
                    s.connect(addr)
                    ms=max(1,round((time.monotonic()-t)*1000))
                    break
            except OSError:pass
    except (OSError,ValueError,TypeError):pass
    return dict(provider=tag,name=label[:60],country=country,ms=ms)

def network():
    targets=panel_rows("""select e.name,n.node_name,json_extract(plain(n.clash_config),'$.server'),json_extract(plain(n.clash_config),'$.port')
        from nodes n join external_subscriptions e on n.raw_url=e.url and n.username=e.username
        where lower(e.name) not like 'smartrealm%' and e.username='wei' and n.enabled=1 and n.tag=e.name order by n.id""")
    with ThreadPoolExecutor(4) as pool:lines=list(pool.map(probe,targets))
    ip=None
    for u in ('https://api.ipify.org','https://ipv4.icanhazip.com','https://ifconfig.me/ip'):
        try:
            with urllib.request.urlopen(urllib.request.Request(u,headers={'User-Agent':'SmartRealm-Sampler/1.0'}),timeout=5) as r:
                ip=str(ipaddress.IPv4Address(r.read(64).strip().decode()))
            break
        except Exception:continue
    return dict(ip=ip,lines=lines,time=int(time.time()))

def configured():
    sources=panel_rows("""select f.id,f.filename,n.tag,json_extract(plain(n.clash_config),'$.server'),json_extract(plain(n.clash_config),'$.port')
       from subscribe_files f join json_each(f.selected_tags) tag join nodes n on n.tag=tag.value
       where n.username='wei' and n.enabled=1 and n.tag like 'SmartRealm%' and f.auto_sync_custom_rules=1""")
    routes={}
    for fid,cid,email in discover_bindings():
        targets=[(ip,port) for k,fn,t,ip,port in sources if k==fid and fn=='smartrealm-'+email.lower()+'.yaml']
        if (TARGET_IP,443) in targets and all(ip==TARGET_IP and port in (443,8388) for ip,port in targets):routes[fid]=TARGET_IP
    return routes

def account(db,now):
    data={(i,e):(u,d,last) for i,e,u,d,last in rows(SOURCE,"""select c.id,c.email,t.up,t.down,t.last_online from clients c
       join client_traffics t on t.email=c.email where t.inbound_id=1""")}
    routes=configured()
    result={}
    with db:
        for fid,cid,email in discover_bindings():
            if (cid,email) not in data:continue
            up,down,last=data[cid,email]
            row=db.execute('select stamp,up,down,started from counters where fid=?',(fid,)).fetchone()
            started=row[3] if row else now
            rate=None
            if row and now>row[0]:
                delta=[max(0,up-row[1]),max(0,down-row[2])]
                if now-row[0]<90:
                    rate=[round(v/(now-row[0])) for v in delta]
                    db.execute('insert into totals values(?,?,?,?) on conflict(fid,bucket) do update set up=up+excluded.up,down=down+excluded.down',(fid,now//3600,*delta))
            db.execute('insert or replace into counters values(?,?,?,?,?)',(fid,now,up,down,started))
            history=db.execute('select bucket,up,down from totals where fid=? order by bucket',(fid,)).fetchall()
            result[fid]=dict(landing=routes.get(fid),rate=rate,last=int((last or 0)/1000),history=history,started=started)
        db.execute('delete from totals where bucket<?',(now//3600-720,))
    return result

def availability(db,net):
    with db:
        db.execute('create table if not exists checks(provider,name,stamp,ok,primary key(provider,name,stamp))')
        db.execute('delete from checks where stamp<=?',(net['time']-86400,))
        db.executemany('insert or replace into checks values(?,?,?,?)',[(x['provider'],x['name'],net['time'],int(x['ms'] is not None)) for x in net['lines']])
        stats={(p,n):(ok,total) for p,n,ok,total in db.execute('select provider,name,sum(ok),count(*) from checks group by provider,name')}
        for line in net['lines']:
            line['ok'],line['tests']=stats[line['provider'],line['name']]

CONTAINER='smartrealm-3xui'
# 3X-UI 只在重启时重读客户端名单。“需要重启”写成文件：重启失败、超时或本进程中途退出后仍会继续重试，
# 否则已吊销的手机凭证会一直有效。
RELOAD_PENDING=ROOT/'xui-reload.pending'
RELOAD_EVERY=60
_last_reload=None

def reload_xui():
    """有待生效的改动时重启 3X-UI。重启会断开所有人的连接，两次尝试至少间隔 RELOAD_EVERY 秒。"""
    global _last_reload
    if not RELOAD_PENDING.exists():return
    if _last_reload is not None and time.monotonic()-_last_reload<RELOAD_EVERY:return
    _last_reload=time.monotonic()
    try:
        subprocess.run(['docker','restart',CONTAINER],timeout=40,check=True,stdout=subprocess.DEVNULL)
    except (OSError,subprocess.SubprocessError) as e:
        print(f'3X-UI 重启失败，{RELOAD_EVERY} 秒后重试: {e}',file=sys.stderr,flush=True)
        return
    RELOAD_PENDING.unlink(missing_ok=True)

def hot_add(clients):
    """把新客户端直接加进运行中的 xray，不必重启、不断开别人。没有确认全部成功就返回 False，由重启兜底。

    只用于新增：吊销仍要重启，因为移除客户端不会断开它已建立的连接。
    """
    def run(*args,**kw):
        return subprocess.run(['docker','exec',*args],timeout=10,check=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,**kw).stdout
    try:
        with closing(sqlite3.connect(SOURCE,timeout=3)) as db:
            tag,protocol=db.execute('SELECT tag,protocol FROM inbounds WHERE id=1').fetchone()
        config=json.loads(run(CONTAINER,'cat','/app/bin/config.json'))
        api=config['api']['tag']
        port=next(int(x['port']) for x in config['inbounds'] if x.get('tag')==api)
        users=dict(inbounds=[dict(tag=tag,port=443,protocol=protocol,settings=dict(
            decryption='none',clients=[dict(id=c['id'],email=c['email']) for c in clients]))])
        out=run('-i',CONTAINER,'sh','-c','exec /app/bin/xray-linux-* api adu --server=127.0.0.1:$0 stdin:',str(port),
                input=json.dumps(users).encode()).decode(errors='replace')
    except (OSError,subprocess.SubprocessError,sqlite3.Error,ValueError,TypeError,KeyError,AttributeError,StopIteration) as e:
        print(f'3X-UI 在线添加客户端失败，改为重启: {e!r}',file=sys.stderr,flush=True)
        return False
    # xray 添加失败时退出码也是 0，只能看它报告的数量。
    if f'Added {len(clients)} user(s) in total.' in out:return True
    print(f'3X-UI 在线添加客户端失败，改为重启: {out.strip()[-300:]}',file=sys.stderr,flush=True)
    return False

# 出口指纹防护（ssfp 与 ssfp-latency 服务）的状态采集与开关，供面板显示和控制。
_hardening_cache = {"at": 0, "data": None}

def collect_hardening(force=False):
    now_t = time.time()
    if not force and _hardening_cache["data"] is not None and now_t - _hardening_cache["at"] < 25:
        return _hardening_cache["data"]
    out = {
        "ntp": False,
        "bbr": "",
        "tcpRmemMax": 0,
        "conntrackAcct": False,
        "ssfpActive": False,
        "ssfpVersion": "",
        "ebpf": {"rewritten": 0, "unchanged": 0, "adjust_fail": 0, "parse_fail": 0, "marked": 0},
        "latencyActive": False,
        "handshakeDelayMs": 0,
        "handshakeJitterMs": 0,
        "ackDelayMs": 0,
        "dropped": 0,
        "overlimits": 0,
        "updatedAt": int(now_t),
    }
    try:
        r = subprocess.run(["timedatectl", "show", "-p", "NTPSynchronized", "--value"], capture_output=True, text=True, timeout=2)
        out["ntp"] = (r.stdout.strip().lower() == "yes")
    except Exception:
        pass
    try:
        out["bbr"] = Path("/proc/sys/net/ipv4/tcp_congestion_control").read_text().strip()
    except Exception:
        pass
    try:
        parts = Path("/proc/sys/net/ipv4/tcp_rmem").read_text().strip().split()
        if len(parts) >= 3:
            out["tcpRmemMax"] = int(parts[2])
    except Exception:
        pass
    try:
        out["conntrackAcct"] = (Path("/proc/sys/net/netfilter/nf_conntrack_acct").read_text().strip() == "1")
    except Exception:
        pass
    try:
        r = subprocess.run(["systemctl", "is-active", "ssfp.service"], capture_output=True, text=True, timeout=2)
        out["ssfpActive"] = (r.stdout.strip() == "active")
    except Exception:
        pass
    try:
        r = subprocess.run(["systemctl", "is-active", "ssfp-latency.service"], capture_output=True, text=True, timeout=2)
        out["latencyActive"] = (r.stdout.strip() == "active")
    except Exception:
        pass
    try:
        r = subprocess.run(["/usr/local/bin/ssfp", "version"], capture_output=True, text=True, timeout=2)
        out["ssfpVersion"] = r.stdout.strip().split()[-1] if r.stdout.strip() else ""
    except Exception:
        pass
    if out["ssfpActive"]:
        try:
            r = subprocess.run(["/usr/local/bin/ssfp", "check", "-c", "/etc/ssfp/config.toml"], capture_output=True, text=True, timeout=4)
            import re as _re
            m = _re.search(r'\{[^}]*"rewritten"[^}]*\}', r.stdout + "\n" + r.stderr)
            if m:
                ev = json.loads(m.group(0))
                for k in ("rewritten", "unchanged", "adjust_fail", "parse_fail", "marked"):
                    out["ebpf"][k] = int(ev.get(k, 0))
        except Exception:
            pass
    try:
        lconf = Path("/etc/ssfp/latency.conf")
        if lconf.exists():
            for line in lconf.read_text().splitlines():
                s = line.strip()
                if s.startswith("HANDSHAKE_DELAY_MS="):
                    out["handshakeDelayMs"] = int(s.split("=", 1)[1].strip().strip('"\''))
                elif s.startswith("HANDSHAKE_JITTER_MS="):
                    out["handshakeJitterMs"] = int(s.split("=", 1)[1].strip().strip('"\''))
                elif s.startswith("ACK_DELAY_MS="):
                    out["ackDelayMs"] = int(s.split("=", 1)[1].strip().strip('"\''))
    except Exception:
        pass
    try:
        import re as _re
        dropped = 0
        overlimits = 0
        for dev in (WAN_IFACE, "ssfpifb0"):
            r = subprocess.run(["tc", "-s", "qdisc", "show", "dev", dev], capture_output=True, text=True, timeout=2)
            for m in _re.finditer(r"dropped\s+(\d+),\s*overlimits\s+(\d+)", r.stdout):
                dropped += int(m.group(1))
                overlimits += int(m.group(2))
        out["dropped"] = dropped
        out["overlimits"] = overlimits
    except Exception:
        pass
    _hardening_cache["at"] = now_t
    _hardening_cache["data"] = out
    return out

def apply_hardening_cmd(cmd_str):
    if cmd_str == "ssfp:on":
        subprocess.run(["systemctl", "start", "ssfp.service"], timeout=15, check=False)
    elif cmd_str == "ssfp:off":
        subprocess.run(["systemctl", "stop", "ssfp.service"], timeout=15, check=False)
    elif cmd_str == "latency:on":
        subprocess.run(["systemctl", "start", "ssfp-latency.service"], timeout=15, check=False)
    elif cmd_str == "latency:off":
        subprocess.run(["systemctl", "stop", "ssfp-latency.service"], timeout=15, check=False)
    elif cmd_str.startswith("latency:set:"):
        ms = int(cmd_str.split(":", 2)[2])
        if not (40 <= ms <= 300):
            return False
        lconf = Path("/etc/ssfp/latency.conf")
        if lconf.exists():
            lines = lconf.read_text().splitlines()
            out_lines = []
            for line in lines:
                if line.startswith("HANDSHAKE_DELAY_MS="):
                    out_lines.append(f"HANDSHAKE_DELAY_MS={ms}")
                elif line.startswith("ACK_DELAY_MS="):
                    out_lines.append(f"ACK_DELAY_MS={ms}")
                else:
                    out_lines.append(line)
            lconf.write_text("\n".join(out_lines) + "\n")
            r = subprocess.run(["systemctl", "is-active", "ssfp-latency.service"], capture_output=True, text=True, timeout=2)
            if r.stdout.strip() == "active":
                subprocess.run(["systemctl", "restart", "ssfp-latency.service"], timeout=20, check=False)
    else:
        return False
    collect_hardening(force=True)
    return True


def sync_mobile_xui(now):
    """Provision dedicated 3X-UI VLESS UUIDs for active mobile devices and sync real-time online/traffic."""
    # 默认停用：手机与归属人共用凭证，在线状态靠 204 探测上报。启用后吊销手机会重启 3X-UI，断开所有人的连接。
    if os.environ.get('SR_MOBILE_XUI_SYNC')!='1':return
    try:
        with closing(sqlite3.connect(DEST, timeout=3)) as mdb:
            cols = {r[1].lower() for r in mdb.execute("PRAGMA table_info(mobile_devices)").fetchall()}
            if 'xui_uuid' not in cols:
                return
            mrows = mdb.execute(
                "SELECT id, label, status, revoked, xui_uuid, xui_email FROM mobile_devices"
            ).fetchall()
        if not mrows:
            return
        need_reload = revoked_any = False
        added = []
        with closing(sqlite3.connect(SOURCE, timeout=3)) as xdb:
            inb = xdb.execute("SELECT settings FROM inbounds WHERE id=1").fetchone()
            if not inb:
                return
            settings = json.loads(inb[0] or '{}')
            clients = settings.get('clients')
            if not isinstance(clients, list):
                clients = []
            by_email = {str(c.get('email') or ''): c for c in clients}
            now_ms = int(now * 1000)

            with closing(sqlite3.connect(DEST, timeout=3)) as mdb:
                for dev_id, label, status, revoked, xui_uuid, xui_email in mrows:
                    if str(dev_id).startswith('auto-'):
                        continue
                    # Revoke in 3X-UI if mobile device was revoked
                    if revoked and xui_email and xui_email in by_email:
                        clients = [c for c in clients if c.get('email') != xui_email]
                        by_email.pop(xui_email, None)
                        xdb.execute("UPDATE client_traffics SET enable=0 WHERE inbound_id=1 AND email=?", (xui_email,))
                        need_reload = revoked_any = True
                        continue
                    if revoked or status != 'active':
                        continue
                    # Provision dedicated 3X-UI client if missing
                    if not xui_uuid or not xui_email:
                        new_uuid = str(uuid.uuid4())
                        clean_id = str(dev_id).removeprefix('m-')[:12]
                        new_email = f"mob-{clean_id}"
                        xui_uuid, xui_email = new_uuid, new_email
                        mdb.execute(
                            "UPDATE mobile_devices SET xui_uuid=?, xui_email=? WHERE id=?",
                            (xui_uuid, xui_email, dev_id),
                        )
                    if xui_email not in by_email:
                        client_obj = {
                            "comment": f"SmartRealm Mobile · {label or dev_id}"[:64],
                            "created_at": now_ms,
                            "email": xui_email,
                            "enable": True,
                            "expiryTime": 0,
                            "group": "mobile",
                            "id": xui_uuid,
                            "limitIp": 0,
                            "reset": 0,
                            "resetDay": 0,
                            "resetMax": 0,
                            "resetWeekday": 0,
                            "security": "auto",
                            "subId": secrets.token_hex(8),
                            "tgId": 0,
                            "totalGB": 0,
                            "trafficReset": "never",
                            "trafficResetDay": 1,
                            "updated_at": now_ms,
                        }
                        clients.append(client_obj)
                        added.append(client_obj)
                        by_email[xui_email] = client_obj
                        exists_ct = xdb.execute(
                            "SELECT 1 FROM client_traffics WHERE inbound_id=1 AND email=?", (xui_email,)
                        ).fetchone()
                        if not exists_ct:
                            xdb.execute(
                                "INSERT INTO client_traffics(inbound_id, enable, email, up, down, expiry_time, total, reset, last_online) VALUES(1, 1, ?, 0, 0, 0, 0, 0, 0)",
                                (xui_email,),
                            )
                        need_reload = True
                if need_reload:
                    restart_due = revoked_any or RELOAD_PENDING.exists()
                    RELOAD_PENDING.touch()  # 必须先于提交落盘
                    settings['clients'] = clients
                    xdb.execute("UPDATE inbounds SET settings=? WHERE id=1", (json.dumps(settings, ensure_ascii=False),))
                    xdb.commit()
                    if not restart_due and hot_add(added):
                        RELOAD_PENDING.unlink(missing_ok=True)

                # Sync real-time online timestamp & traffic counters from 3X-UI back into mobile_devices
                for email, up, down, last_online in xdb.execute(
                    "SELECT email, up, down, last_online FROM client_traffics WHERE inbound_id=1 AND email LIKE 'mob-%'"
                ).fetchall():
                    last_sec = int((last_online or 0) // 1000)
                    mdb.execute(
                        "UPDATE mobile_devices SET xui_last_online=?, xui_up=?, xui_down=? WHERE xui_email=?",
                        (last_sec, int(up or 0), int(down or 0), email),
                    )
                mdb.commit()

    except (sqlite3.Error, OSError, ValueError, TypeError, AttributeError) as e:
        print(f'手机凭证同步失败: {e!r}', file=sys.stderr, flush=True)


def main():
    db=sqlite3.connect(ROOT/'series.db')
    db.executescript('create table if not exists totals(fid,bucket,up,down,primary key(fid,bucket));create table if not exists counters(fid primary key,stamp,up,down,started);')
    import quality
    path_pool=ThreadPoolExecutor(4)
    quality_pool=ThreadPoolExecutor(1)
    pending=None
    last_quality=0
    # Refresh the fixed-exit site quality on a schedule so the UI never shows a stale (e.g. old 403) result.
    QUALITY_EVERY=900
    auto_quality=0
    pool=ThreadPoolExecutor(1)
    job=pool.submit(network)
    net=None
    prev=ticks()
    samples=deque(maxlen=180)
    if (ROOT/'sample.json').exists():
        previous=json.loads((ROOT/'sample.json').read_text())
        samples.extend(x for x in previous['samples'] if time.time()-x[0]<1800)
        if previous['network']:availability(db,previous['network'])
    endpoint=ROOT/'request.sock'
    endpoint.unlink(missing_ok=True)
    server=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
    server.bind(str(endpoint))
    endpoint.chmod(0o660)
    server.listen(4)
    last_probe=last_host=0
    time.sleep(1)
    while True:
        now=int(time.time())
        if job is not None and job.done():
            net=job.result()
            availability(db,net)
            job=None
        if job is None and now-net['time']>=300:job=pool.submit(network)
        if now-auto_quality>=QUALITY_EVERY and (pending is None or pending.done()):
            auto_quality=now
            last_quality=time.monotonic()
            pending=quality_pool.submit(quality.run)
        cur=ticks()
        host=system(prev,cur)
        samples.append([now,host['tx'],host['rx']])
        client=account(db,now)
        sync_mobile_xui(now)
        reload_xui()
        prev=cur
        tmp=ROOT/'sample.tmp'
        tmp.write_text(json.dumps(dict(time=now,host=host,samples=list(samples),clients=client,network=net,hardening=collect_hardening())))
        tmp.replace(ROOT/'sample.json')
        deadline=time.monotonic()+10
        while time.monotonic()<deadline:
            if job is not None and job.done():break
            delay=max(0,deadline-time.monotonic())
            if not select.select([server],[],[],min(delay,1) if job else delay)[0]:continue
            conn,_=server.accept()
            with conn:
                conn.settimeout(1)
                try:
                    cmd=conn.recv(32)
                    start=time.monotonic()
                    if cmd==b'probe':
                        if job is not None or start-last_probe<20:
                            conn.sendall(b'busy')
                            continue
                        last_probe=start
                        job=pool.submit(network)
                        conn.sendall(b'ok')
                    elif len(cmd)==7 and cmd.startswith(b'path:') and cmd[5:].isdigit():
                        path_pool.submit(quality.path_step,conn.dup(),int(cmd[5:]))
                        continue
                    elif cmd==b'business':
                        if pending is not None and (not pending.done() or start-last_quality<60):
                            conn.sendall(b'busy')
                            continue
                        last_quality=start
                        pending=quality_pool.submit(quality.run)
                        conn.sendall(b'ok')
                    elif cmd==b'host':
                        if start-last_host<3:
                            conn.sendall(b'busy')
                            continue
                        last_host=start
                        conn.sendall(b'ok')
                        time.sleep(max(0,1.1-(start-prev[0])))
                        break
                    elif cmd in (b'ssfp:on',b'ssfp:off',b'latency:on',b'latency:off') or (cmd.startswith(b'latency:set:') and cmd[12:].isdigit()):
                        done=apply_hardening_cmd(cmd.decode('ascii'))
                        conn.sendall(b'ok' if done else b'err')
                        if done:break
                except OSError:pass

if __name__=='__main__':main()

