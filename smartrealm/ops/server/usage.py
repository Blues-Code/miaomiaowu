"""Publish per-client counters and sync managed probe timings."""
import json, os, re
from pathlib import Path
from contextlib import closing
from datetime import datetime, timezone, timedelta
import sqlite3
import sys

SOURCE = os.environ.get('SR_XUI_DB', '/data/smartrealm-proxy/3x-ui/db/x-ui.db')
DEST = os.environ.get('SR_TRAFFIC_DB', '/opt/smartrealm-miaomiaowu/data/traffic.db')
# Guard against both renames and re-use of a deleted account or file.
_DEFAULT_BINDINGS = [(1, 3, 'wei'), (2, 5, 'wang'), (3, 6, 'Guo'), (4, 1, 'lei')]
BINDINGS = [tuple(x) for x in json.loads(os.environ['SR_BINDINGS_JSON'])] if os.environ.get('SR_BINDINGS_JSON') else _DEFAULT_BINDINGS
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
DEFAULT = [60,5,0]

def policy(note):
    m=HEADING.fullmatch(note.partition('\n')[0])
    if not m:
        return None
    interval,timeout,tolerance=[int(n or 0) for n in m.groups()]
    if 30<=interval<=3600 and 1<=timeout<=20 and 0<=tolerance<=1000:
        return [interval,timeout,tolerance]

def render(base,settings):
    if not settings:
        return base
    # Node names end with the client identifier, independent of the requesting account.
    line="  var timing="+json.dumps(settings,sort_keys=True)+"[exits[0].name.split('-').pop()] || [60,5,0];\n"
    return (base.replace('  var paths=[],seen={};',line+'  var paths=[],seen={};')
                .replace('tolerance:0','tolerance:timing[2]')
                .replace('timeout:5000,interval:60','timeout:timing[1]*1000,interval:timing[0]'))

def update_policy(db,settings):
    scripts=db.execute("SELECT id,username,content FROM override_scripts WHERE enabled=1 AND hook='post_fetch' ORDER BY id").fetchall()
    if [(i,u) for i,u,_ in scripts]!=OWNERS or len(set(s for _,_,s in scripts))!=1:
        return False
    old=scripts[0][2]
    base=BASE.read_text()
    current=re.search(r'^  var timing=(\{[0-9, ":a-zA-Z\[\]]+\})\[exits',old,re.M)
    previous=json.loads(current[1]) if current else {}
    if render(base,previous)!=old:
        return False  # never overwrite a separately edited script
    new=render(base,settings)
    if new!=old:
        db.execute("UPDATE override_scripts SET content=?,updated_at=CURRENT_TIMESTAMP WHERE enabled=1 AND hook='post_fetch' AND content=?",(new,old))
    return True

def sync(src, dst, action):
    now = datetime.now(timezone(timedelta(hours=8)))
    rows = {}
    if action != 'remove':
        with closing(sqlite3.connect('file:'+src+'?mode=ro', uri=True, timeout=2)) as db:
            db.execute('PRAGMA query_only=ON')
            for cid,email,up,down in db.execute("""
                SELECT c.id,c.email,t.up,t.down FROM clients c
                JOIN client_traffics t ON t.email=c.email
                WHERE t.inbound_id=1 AND c.id IN (1,3,5,6)
            """):
                if (cid,email) in rows:
                    raise ValueError('duplicate counter')
                rows[cid,email]=(up,down)
    missing=[]
    policies={}
    mode = 'ro' if action=='preview' else 'rw'
    with closing(sqlite3.connect('file:'+dst+'?mode='+mode,uri=True,timeout=2)) as db, db:
        if mode=='rw':
            db.execute('BEGIN IMMEDIATE')
        for fid,cid,email in BINDINGS:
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
            if not update_policy(db,{k:v for k,v in policies.items() if v!=DEFAULT}):
                print('Probe policy skipped: template changed',file=sys.stderr)
    if missing:
        raise ValueError('unmatched: '+','.join(missing))

if __name__=='__main__':
    action=sys.argv[1]
    if action not in ('preview','sync','remove'):
        raise SystemExit(2)
    sync(SOURCE,DEST,action)
