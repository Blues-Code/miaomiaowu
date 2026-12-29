"""Only pre-staged, read-only bundles may become the public agent download."""
from pathlib import Path
from contextlib import closing
import base64, hashlib, json, os, re, sqlite3, threading, time, uuid
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
RELEASE_PUB_HEX = "8a29616a39a96386a8339eae37fb1a408c6d15fe87cead5a2426530f3616be1d"
RELEASE_PUB = Ed25519PublicKey.from_public_bytes(bytes.fromhex(RELEASE_PUB_HEX))

STORE = Path('/srv/smartrealm-releases')
CHANNEL = Path('/srv/smartrealm-channel')
VERSION = re.compile(r'v[0-9]+\.[0-9]+\.[0-9]+')
BINARIES = ['smartrealm-agent-' + p for p in (
    'darwin-arm64','darwin-amd64','linux-amd64','linux-arm64','windows-amd64.exe')]
FILES = BINARIES + ['install.sh','install.ps1','upgrade.sh','upgrade.ps1']
OPTIONAL_FILES = ['smartrealm-app-darwin-arm64.tar.gz', 'smartrealm-app-darwin-amd64.tar.gz', 'release-notes.json']
DEFAULT = dict(interval=60, controller=0, proxy=0)


DATABASE = Path('/var/lib/smartrealm-scores/agent-releases.sqlite')
_lock = threading.Lock()


def state():
    try:
        rev=os.readlink(CHANNEL/'current')
    except FileNotFoundError:
        return dict(revision='', active='', previous='', settings=DEFAULT, events=[])
    with closing(sqlite3.connect(DATABASE)) as db:
        row=db.execute('SELECT active,previous,interval,controller,proxy FROM releases WHERE revision=?',(rev,)).fetchone()
        if not row:raise ValueError('发布记录不可读')
        # An unlinked revision (interrupted before atomic switch) is never published.
        events=db.execute("""WITH RECURSIVE changes(revision,parent,stamp,action,active,actor) AS (
            SELECT revision,parent,stamp,action,active,actor FROM releases WHERE revision=?
            UNION ALL SELECT r.revision,r.parent,r.stamp,r.action,r.active,r.actor
            FROM releases r JOIN changes c ON r.revision=c.parent LIMIT 50)
            SELECT stamp,action,active,actor FROM changes""",(rev,))
        return dict(revision=rev,active=row[0],previous=row[1],
            settings=dict(interval=row[2],controller=row[3],proxy=row[4]),
            events=[dict(time=t,action=a,version=v,user=u) for t,a,v,u in events])


def validate(settings):
    if not isinstance(settings,dict) or settings.keys()!=DEFAULT.keys():
        raise ValueError('安装参数不完整')
    if any(type(v) is not int or not 0<=v<=65535 for v in settings.values()):
        raise ValueError('端口必须在 0 到 65535 之间')
    if settings['interval'] not in (30,60,120):
        raise ValueError('上报间隔不支持')
    if settings['controller'] and settings['controller']==settings['proxy']:
        raise ValueError('控制端口和代理端口不能相同')
    return settings


def inspect(folder, verify=False):
    if not VERSION.fullmatch(folder.name) or folder.is_symlink() or not folder.is_dir():
        raise ValueError('无效版本')
    names = {f.name for f in folder.iterdir()}
    req_set = set(FILES + ['SHA256SUMS.txt'])
    allowed_set = set(FILES + OPTIONAL_FILES + ['SHA256SUMS.txt', 'SHA256SUMS.txt.sig'])
    if not req_set.issubset(names) or not names.issubset(allowed_set):
        raise ValueError("发布包不完整")
    if any(f.is_symlink() or not f.is_file() or not f.stat().st_size for f in folder.iterdir()):
        raise ValueError('发布包文件异常')
    lines=(folder/'SHA256SUMS.txt').read_text().splitlines()
    sums={}
    for line in lines:
        pair=line.split()
        if len(pair)!=2 or not re.fullmatch('[a-f0-9]{64}',pair[0]):
            raise ValueError('清单格式错误')
        sums[pair[1]]=pair[0]
    expected_artifacts = names - {'SHA256SUMS.txt', 'SHA256SUMS.txt.sig'}
    if len(lines)!=len(expected_artifacts) or set(sums)!=expected_artifacts:
        raise ValueError('校验清单不完整')
    sig_path = folder / 'SHA256SUMS.txt.sig'
    if verify and not sig_path.exists():
        raise ValueError('发布包没有离线签名')
    if sig_path.exists():
        try:
            sig = base64.b64decode(sig_path.read_text().strip())
            RELEASE_PUB.verify(sig, (folder / 'SHA256SUMS.txt').read_bytes())
        except Exception:
            raise ValueError("离线 Ed25519 签名校验失败")
    if verify:
        for name in sorted(expected_artifacts):
            with (folder/name).open('rb') as fp:
                h=hashlib.sha256()
                for block in iter(lambda:fp.read(131072),b''):
                    h.update(block)
                if h.hexdigest()!=sums[name]:
                    raise ValueError('发布校验失败：'+name)
    return sum((folder/n).stat().st_size for n in BINARIES)


def _load_release_notes_map():
    notes = {}
    folders = [f for f in STORE.glob('v*') if VERSION.fullmatch(f.name) and not f.is_symlink() and f.is_dir()]
    folders.sort(key=lambda f: tuple(map(int, f.name[1:].split('.'))), reverse=True)
    for folder in folders:
        nf = folder / 'release-notes.json'
        if not nf.is_file() or nf.is_symlink():
            continue
        try:
            data = json.loads(nf.read_text(encoding='utf-8'))
            for entry in data.get('releases') or []:
                ver = str(entry.get('version') or '').strip()
                if ver and ver not in notes:
                    notes[ver] = dict(
                        date=str(entry.get('date') or ''),
                        title=str(entry.get('title') or ''),
                        items=[
                            dict(type=str(it.get('type') or 'feat'), text=str(it.get('text') or ''))
                            for it in (entry.get('items') or [])
                            if isinstance(it, dict) and str(it.get('text') or '').strip()
                        ],
                    )
        except Exception:
            continue
    return notes


def overview():
    result=state()
    notes_map=_load_release_notes_map()
    rows=[]
    for folder in STORE.glob('v*'):
        if not VERSION.fullmatch(folder.name) or folder.is_symlink():continue
        row=dict(version=folder.name,created=int(folder.stat().st_mtime),signed=(folder/'SHA256SUMS.txt.sig').is_file())
        if folder.name in notes_map:
            row['note']=notes_map[folder.name]
        try:row['bytes']=inspect(folder)
        except (ValueError,OSError):row['error']='文件或清单不完整'
        rows.append(row)
    result['versions']=sorted(rows,key=lambda r:tuple(map(int,r['version'][1:].split('.'))),reverse=True)
    return result


def manage(profile, req):
    if profile.get('is_admin') is not True:raise PermissionError()
    op=req['action']
    if op=='agent_list':return overview()
    with _lock:
        data=state()
        if req.get('revision')!=data['revision']:raise ValueError('状态已变更，请刷新后重试')
        if op=='agent_settings':
            data['settings']=validate(req.get('settings'))
        elif op in ('agent_publish','agent_rollback'):
            version=req.get('version')
            if not isinstance(version,str) or not VERSION.fullmatch(version) or version==data['active']:
                raise ValueError('请选择其他有效版本')
            if op=='agent_rollback' and version!=data['previous']:raise ValueError('回滚目标已变化')
            inspect(STORE/version,True)
            data['previous'],data['active']=data['active'],version
        else:raise ValueError('不支持的操作')
        rev=uuid.uuid4().hex
        opts=data['settings']
        with closing(sqlite3.connect(DATABASE)) as db,db:
            db.execute("""CREATE TABLE IF NOT EXISTS releases(
                revision TEXT PRIMARY KEY,parent TEXT,stamp INTEGER,actor TEXT,action TEXT,
                active TEXT,previous TEXT,interval INTEGER,controller INTEGER,proxy INTEGER)""")
            db.execute("INSERT INTO releases VALUES(?,?,?,?,?,?,?,?,?,?)",
                (rev,data['revision'],int(time.time()),profile['username'],op,data['active'],
                 data['previous'],opts['interval'],opts['controller'],opts['proxy']))
        # Switch only after the record is durable. Caddy reads only the files link.
        folder=CHANNEL/rev
        folder.mkdir()
        folder.chmod(0o751)
        if data['active']:(folder/'files').symlink_to(STORE/data['active'])
        tmp=CHANNEL/('.next-'+rev)
        tmp.symlink_to(rev)
        tmp.replace(CHANNEL/'current')
        return overview()
