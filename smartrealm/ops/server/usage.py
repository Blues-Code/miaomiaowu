"""Publish per-client counters and sync managed probe timings."""
import json, os, re
from pathlib import Path
from contextlib import closing
from datetime import datetime, timezone, timedelta
import sqlite3
import sys

SOURCE = os.environ.get('SR_XUI_DB', '/data/smartrealm-proxy/3x-ui/db/x-ui.db')
DEST = os.environ.get('SR_TRAFFIC_DB', '/opt/smartrealm-miaomiaowu/data/traffic.db')
# 订阅与 3X-UI 客户端的对应关系 (订阅 id, 客户端 id, 邮箱)。不设 SR_BINDINGS_JSON 时按文件名 smartrealm-<邮箱>.yaml 自动识别。
FIXED_BINDINGS = [tuple(x) for x in json.loads(os.environ['SR_BINDINGS_JSON'])] if os.environ.get('SR_BINDINGS_JSON') else None

def discover_bindings(src=None, dst=None):
    if FIXED_BINDINGS is not None:
        return FIXED_BINDINGS
    with closing(sqlite3.connect('file:'+(dst or DEST)+'?mode=ro', uri=True, timeout=2)) as db:
        files = {name.lower(): fid for fid, name in db.execute('SELECT id,filename FROM subscribe_files') if name}
    with closing(sqlite3.connect('file:'+(src or SOURCE)+'?mode=ro', uri=True, timeout=2)) as db:
        clients = db.execute("""SELECT DISTINCT c.id,c.email FROM clients c JOIN client_traffics t ON t.email=c.email
            WHERE t.inbound_id=1 AND c.email NOT LIKE 'mob-%' ORDER BY c.id""").fetchall()
    found = {}
    for cid, email in clients:
        fid = files.get('smartrealm-'+(email or '').lower()+'.yaml')
        if fid is not None:
            found.setdefault(fid, (fid, cid, email))
    return [found[fid] for fid in sorted(found)]

PREFIX = '【个人流量】'
SEPARATOR = ' ｜ '

def original(text):
    if text.startswith(PREFIX):
        return text.partition(SEPARATOR)[2]
    return text

def line(up, down, now):
    size = lambda n: f'{n / 2**30:.2f} GiB'
    return (f'{PREFIX}上传 {size(up)} · 下载 {size(down)} · 累计 {size(up+down)}'
            f'（{now:%m-%d %H:%M} UTC+8）')

# Only the three bounded numbers in the managed heading influence the template.
HEADING = re.compile(r'Mihomo · 固定出口 [0-9.]+ · 动态全量择快 · ([0-9]{1,4}) 秒探测 / ([0-9]{1,2}) 秒超时(?: · 容差 ([0-9]{1,4}) ms)?')
BASE = Path(__file__).with_name('pool.js')
_DEFAULT_OWNERS = [(1, 'wei'), (2, 'sr-wang'), (3, 'sr-lei'), (4, 'sr-guo')]
OWNERS = [tuple(x) for x in json.loads(os.environ['SR_OWNERS_JSON'])] if os.environ.get('SR_OWNERS_JSON') else _DEFAULT_OWNERS
DEFAULT = [60,5,200]  # 与 pool.js 主选路组的 interval / timeout / tolerance 一致

def policy(note):
    m=HEADING.fullmatch(note.partition('\n')[0])
    if not m:
        return None
    interval,timeout,tolerance=[d if n is None else int(n) for n,d in zip(m.groups(),DEFAULT)]
    if 30<=interval<=3600 and 1<=timeout<=20 and 0<=tolerance<=1000:
        return [interval,timeout,tolerance]

# blocked={...} 的内容由 smartrealm-notifier 在服务器上改写，这里只认结构、不认内容。
PATHS = re.compile(r'^  var paths=\[\],seen=\{\}(?:,blocked=\{([^\n]*?)/\*SR_BLOCKED\*/\})?;$',re.M)
TIMING = re.compile(r"^  var timing=(\{[^\n]*\})\[exits\[0\]\.name\.split\('-'\)\.pop\(\)\] \|\| \[\d+,\d+,\d+\];\n",re.M)
FIELDS = (('tolerance:200','tolerance:timing[2]'),
          ('timeout:5000,interval:60','timeout:timing[1]*1000,interval:timing[0]'))

def render(base,settings):
    if not settings:
        return base
    if len(PATHS.findall(base))!=1 or any(base.count(a)!=1 for a,_ in FIELDS):
        raise ValueError('pool.js 结构已变化，找不到探测参数的插入位置')
    # Node names end with the client identifier, independent of the requesting account.
    line="  var timing="+json.dumps(settings,sort_keys=True)+"[exits[0].name.split('-').pop()] || "+json.dumps(DEFAULT,separators=(',',':'))+";\n"
    text=PATHS.sub(lambda m:line+m[0],base)
    for a,b in FIELDS:
        text=text.replace(a,b)
    return text

def template(text):
    """去掉本程序写入的探测参数和屏蔽名单，还原成可与 pool.js 比较的模板。

    也能还原旧版 render 写坏的脚本（引用了 timing 却没有插入 var timing）。其余任何改动都会保留，从而被判为人工编辑。
    """
    m=TIMING.search(text)
    if m:
        try:
            values=json.loads(m[1]).values()
        except ValueError:
            return text
        if all(isinstance(v,list) and len(v)==3 and all(type(n) is int for n in v) for v in values):
            text=text[:m.start()]+text[m.end():]
    for a,b in FIELDS:
        text=text.replace(b,a)
    return PATHS.sub('  var paths=[],seen={},blocked={/*SR_BLOCKED*/};',text)

def update_policy(db,settings):
    scripts=db.execute("SELECT id,username,content FROM override_scripts WHERE enabled=1 AND hook='post_fetch' ORDER BY id").fetchall()
    if [(i,u) for i,u,_ in scripts]!=OWNERS or len(set(s for _,_,s in scripts))!=1:
        return False
    old=scripts[0][2]
    base=BASE.read_text(encoding='utf-8')
    if template(old)!=template(base):
        return False  # never overwrite a separately edited script
    new=render(base,settings)
    if new!=old:
        db.execute("UPDATE override_scripts SET content=?,updated_at=CURRENT_TIMESTAMP WHERE enabled=1 AND hook='post_fetch' AND content=?",(new,old))
    return True

def sync(src, dst, action):
    now = datetime.now(timezone(timedelta(hours=8)))
    rows = {}
    bindings = discover_bindings(src, dst)
    if action != 'remove':
        with closing(sqlite3.connect('file:'+src+'?mode=ro', uri=True, timeout=2)) as db:
            db.execute('PRAGMA query_only=ON')
            for cid,email,up,down in db.execute("""
                SELECT c.id,c.email,t.up,t.down FROM clients c
                JOIN client_traffics t ON t.email=c.email
                WHERE t.inbound_id=1
            """):
                if not any(cid==c for _,c,_ in bindings):
                    continue
                if (cid,email) in rows:
                    raise ValueError('duplicate counter')
                rows[cid,email]=(up,down)
    missing=[]
    policies={}
    broken=None
    mode = 'ro' if action=='preview' else 'rw'
    with closing(sqlite3.connect('file:'+dst+'?mode='+mode,uri=True,timeout=2)) as db, db:
        if mode=='rw':
            db.execute('BEGIN IMMEDIATE')
        for fid,cid,email in bindings:
            filename = 'smartrealm-'+email.lower()+'.yaml'
            rec=db.execute('SELECT description FROM subscribe_files WHERE id=? AND filename=?',(fid,filename)).fetchone()
            if not rec:
                missing.append(filename)
                continue
            old=rec[0] or ''
            new=original(old)
            policies[email]=policy(new)
            if action!='remove':
                pair=rows.get((cid,email))
                if not pair:
                    missing.append(email)
                    label=PREFIX+'暂无对应计数'
                else:
                    label=line(*pair,now)
                new=label+SEPARATOR+new
                if action=='preview':
                    print(email,pair,label)
            if mode=='rw' and new!=old:
                db.execute('UPDATE subscribe_files SET description=? WHERE id=? AND filename=?',(new,fid,filename))
        if action=='sync' and not missing and all(policies.values()):
            try:
                if not update_policy(db,{k:v for k,v in policies.items() if v!=DEFAULT}):
                    print('Probe policy skipped: template changed',file=sys.stderr)
            except ValueError as exc:
                broken=exc  # 流量数字照常提交，提交后再报错，让 systemd 记录失败
    if broken:
        raise broken
    if missing:
        raise ValueError('unmatched: '+','.join(missing))

if __name__=='__main__':
    action=sys.argv[1]
    if action not in ('preview','sync','remove'):
        raise SystemExit(2)
    sync(SOURCE,DEST,action)
