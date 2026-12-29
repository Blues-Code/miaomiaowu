"""Fixed-destination VPS checks. No device, HTTP request or account fields are inputs."""
import json, os, re, sqlite3, subprocess, time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path

ROOT=Path('/var/lib/smartrealm-monitor')
EXIT=os.environ.get('SR_TARGET_IP','203.0.113.10')
SITES={
 'Claude':('claude.ai/cdn-cgi/trace','status.claude.com','claude.ai'),
 'ChatGPT':('chatgpt.com/cdn-cgi/trace','status.openai.com',''),
 'Gemini':('gemini.google.com','www.google.com/appsstatus/dashboard/incidents.json','Gemini'),
 'DeepSeek':('www.deepseek.com/favicon.ico','status.deepseek.com/',''),
 'Grok':('grok.com/cdn-cgi/trace','status.x.ai/',''),
 'Copilot':('copilot.microsoft.com','status.cloud.microsoft/',''),
 'Perplexity':('www.perplexity.ai/cdn-cgi/trace','status.perplexity.com','Website'),
 'Mistral':('mistral.ai/cdn-cgi/trace','status.mistral.ai','Vibe'),
 'Kimi':('www.kimi.com','status.moonshot.cn','Kimi'),
 'Qwen':('chat.qwen.ai','',''),
 '豆包':('www.doubao.com','',''),
 '智谱清言':('chatglm.cn','',''),
 '文心一言':('yiyan.baidu.com','',''),
 'GitHub':('github.com','www.githubstatus.com',''),
 'Google':('www.gstatic.com/generate_204','status.search.google.com/incidents.json',''),
 'SmartRealm':(os.environ.get('SR_SITE_ORIGIN','https://sub.example.com').split('://')[-1].strip('/'),'',''),
}

def fetch(path,head=False):
    args=['/usr/bin/curl','-q','--noproxy','*','-4','--interface',EXIT,'-s',
          '-A','Mozilla/5.0 SmartRealm-Probe/1.0',
          '--proto','=https','--max-time','7','--max-filesize','2097152',
          '-w','\n%{local_ip} %{http_code} %{time_connect} %{time_appconnect} %{time_starttransfer} %{time_total}']
    res=subprocess.run(args+(['-I'] if head else [])+['https://'+path],stdout=subprocess.PIPE,timeout=10)
    payload,_,tail=res.stdout.rpartition(b'\n')
    parts=tail.decode().split()
    if res.returncode or len(parts)!=6 or parts[0]!=EXIT:raise ValueError('unverified source')
    return payload,[int(parts[1])]+[round(1000*float(x)) for x in parts[2:]]

def official(path,component):
    if not path:return '未接入'
    payload,values=fetch(path if '/' in path else path+'/api/v2/summary.json')
    if values[0]!=200:return '状态页 '+str(values[0])
    if path.endswith('/'):
        if re.search(rb'>\s*All Systems Operational\s*<',payload,re.I):return '平台正常'
        return '状态页可达'
    info=json.loads(payload)
    if path.endswith('incidents.json'):
        if not isinstance(info,list) or not info: return '未知'
        if component and not any(x.get('service_name')==component for x in info):return '未知'
        active=any(not x.get('end') and (not component or x.get('service_name')==component or
                   any(p.get('title')==component for p in x.get('affected_products',[]))) for x in info)
        return '有事件' if active else '暂无活动事件'
    if component:
        value=next((c['status'] for c in info['components'] if c['name']==component),None)
        return '正常' if value=='operational' else ('服务异常或维护' if value else '未知')
    level=info['status']['indicator']
    return '平台正常' if level=='none' else ('平台有事件' if level else '未知')

CLAUDE_RESTRICTED_CC={'CN','HK','MO','RU','BY','KP','IR','SY','CU'}

def _parse_cf_loc(payload):
    m=re.search(rb'(?m)^loc=([A-Za-z]{2})\s*$',payload)
    return m.group(1).decode('ascii').upper() if m else ''

def check(item):
    site,(host,path,component)=item
    is_trace=host.endswith('/cdn-cgi/trace')
    use_get=is_trace or host.endswith('.ico')
    try:
        body,values=fetch(host,head=not use_get)
        if not use_get and values[0]==405:
            body,values=fetch(host,head=False)
    except Exception:body,values=b'',[0]*5
    if is_trace and values[0]==200 and site=='Claude':
        loc=_parse_cf_loc(body)
        if loc in CLAUDE_RESTRICTED_CC:
            values[0]=451
    try:status=official(path,component)
    except Exception:status='状态未知'
    challenge=(not is_trace) and (b'cf-mitigated: challenge' in body.lower())
    return dict(site=site,official=status,challenge=challenge,
                data=[EXIT,*values])

def run():
    out=ROOT/'quality.json'
    def publish(result):
        tmp=out.with_suffix('.tmp')
        tmp.write_text(json.dumps(result))
        tmp.replace(out)
    try:
        if fetch('api.ipify.org')[0].decode().strip()!=EXIT:raise ValueError()
        with ThreadPoolExecutor(5) as pool:rows=list(pool.map(check,SITES.items()))
        if fetch('api.ipify.org')[0].decode().strip()!=EXIT:raise ValueError()
        t=int(time.time())
        with closing(sqlite3.connect(ROOT/'quality.db')) as db,db:
            db.execute('CREATE TABLE IF NOT EXISTS web(stamp INTEGER,site TEXT,ok INTEGER,PRIMARY KEY(stamp,site))')
            for x in rows:
                db.execute('INSERT OR REPLACE INTO web VALUES(?,?,?)',(t,x['site'],int(200<=x['data'][1]<400)))
                x['ok'],x['count']=db.execute('SELECT sum(ok),count(*) FROM web WHERE site=?',(x['site'],)).fetchone()
                x['time']=t
        publish(dict(time=t,exit=EXIT,rows=rows))
    except Exception:
        publish(dict(time=int(time.time()),error=True,rows=[]))

def path_step(conn,index):
    # Only a numeric index in this server's fixed list. No forwarded headers or URLs.
    with conn:
        if not 0<=index<len(SITES):return
        site=list(SITES)[index]
        target=SITES[site][0]
        is_trace=target.endswith('/cdn-cgi/trace')
        try:
            body,v=fetch(target,head=not is_trace)
            if is_trace and v[0]==200 and site=='Claude':
                if _parse_cf_loc(body) in CLAUDE_RESTRICTED_CC:
                    v[0]=451
            result=dict(site=site,host=target,code=v[0],ms=v[4],exit=EXIT)
        except Exception:
            result=dict(site=site,host=target,code=0,ms=0,exit=EXIT)
        try:conn.sendall(json.dumps(result).encode()+b'\n')
        except OSError:pass
