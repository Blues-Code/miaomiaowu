import sys
sys.path.insert(0, "/usr/local/lib")
import smartrealm_access
import smartrealm_sites
import smartrealm_devices
import json
import os
import re
import socket
import sqlite3
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import namedtuple
from contextlib import closing
from datetime import datetime, timezone, timedelta
from pathlib import Path

SOCK_PATH = Path('/var/lib/smartrealm-monitor/notify.sock')
SAMPLE_PATH = Path('/var/lib/smartrealm-monitor/sample.json')
STATE_DIR = Path('/var/lib/smartrealm-notifier')
STATE_FILE = STATE_DIR / 'state.json'
TRAFFIC_DB = Path('/opt/smartrealm-miaomiaowu/data/traffic.db')
POOL_FILE = Path('/opt/smartrealm-miaomiaowu/pool.js')
TARGET_IP = os.environ.get('SR_TARGET_IP', '203.0.113.10')
SITE_ORIGIN = os.environ.get('SR_SITE_ORIGIN', 'https://sub.example.com').rstrip('/')
CN_ENTRY_ORIGIN = os.environ.get('SR_CN_ENTRY_ORIGIN', 'https://mesh.example.com').rstrip('/')
CERT_HOSTS = tuple(x.strip() for x in os.environ.get('SR_CERT_HOSTS', 'sub.example.com,www.example.com').split(',') if x.strip())
TZ_CN = timezone(timedelta(hours=8))
GB = 2 ** 30

SECRET_FIELDS = (
    'wxpusherAppToken',
    'pushplusToken',
    'serverchanKey',
    'webhookUrl',
    'telegramToken',
)

DEFAULT_VPS_BILLING = {
    'quotaGb': 500.0,
    'resetDay': 24,
    'tzOffsetHours': -8,
    'annualCost': 55.82,
    'currency': 'USD',
    'renewalDate': '2027-10-24',
    'baseUsedGb': 0.0,
}

DEFAULT_USER_CONFIG = {
    'enabled': False,
    'channel': 'serverchan',
    'wxpusherAppToken': '',
    'wxpusherUid': '',
    'pushplusToken': '',
    'serverchanKey': '',
    'webhookUrl': '',
    'telegramToken': '',
    'telegramChatId': '',
    'budgetGb': 0,
    'receiveGlobalAlerts': True,
    'cooldownMinutes': 60,
    'notifyRecovery': True,
    'weeklyDigestEnabled': True,
    'quietEnabled': False,
    'quietStart': '23:00',
    'quietEnd': '08:00',
}


import alert_store
DATABASE = STATE_DIR / "notifications.sqlite"
from cryptography.fernet import Fernet, InvalidToken

# Use a provisioned key when present. ProtectSystem=strict makes /etc read-only.
KEY_FILE = Path("/etc/smartrealm-notifier.key")
if not KEY_FILE.exists():
    KEY_FILE = STATE_DIR / "notifier.key"
ENC_PREFIX = "enc:v1:"
_fernet_cache = None

def _get_fernet():
    global _fernet_cache
    if _fernet_cache is not None:
        return _fernet_cache
    if not KEY_FILE.exists():
        if (DATABASE.exists() and DATABASE.stat().st_size) or (STATE_FILE.exists() and ENC_PREFIX in STATE_FILE.read_text()):
            raise RuntimeError("已存在加密告警配置，请先恢复原密钥")
        key = Fernet.generate_key()
        with os.fdopen(os.open(KEY_FILE, os.O_CREAT|os.O_EXCL|os.O_WRONLY, 0o600), 'wb') as dest:
            dest.write(key)
    else:
        key = KEY_FILE.read_bytes().strip()
    _fernet_cache = Fernet(key)
    return _fernet_cache

def _enc_secret(val):
    if not val or not isinstance(val, str):
        return val
    if val.startswith(ENC_PREFIX):
        return val
    return ENC_PREFIX + _get_fernet().encrypt(val.encode("utf-8")).decode("ascii")

def _dec_secret(val):
    if not val or not isinstance(val, str):
        return val
    if not val.startswith(ENC_PREFIX):
        return val
    try:
        return _get_fernet().decrypt(val[len(ENC_PREFIX):].encode("ascii")).decode("utf-8")
    except (InvalidToken, OSError, ValueError) as exc:
        raise RuntimeError("无法解密告警配置，请恢复原密钥") from exc

def _transform_state_secrets(state, fn):
    import copy
    out = copy.deepcopy(state)
    if isinstance(out.get("sharedWxPusherToken"), str) and out["sharedWxPusherToken"]:
        out["sharedWxPusherToken"] = fn(out["sharedWxPusherToken"])
    for u in (out.get("users") or {}).values():
        cfg = u.get("config")
        if isinstance(cfg, dict):
            for k in SECRET_FIELDS:
                if k in cfg and isinstance(cfg[k], str) and cfg[k]:
                    cfg[k] = fn(cfg[k])
    return out

lock = threading.RLock()
_cert_cache = {'ts': 0, 'certs': {}}
STARTED = time.time()
# 各告警来源独立计时：某个来源停止上报时，只冻结它自己的告警，不会误报“已恢复”。
SOURCE_STALE = 300
_monitor = {'ts': 0, 'devices': [], 'digest': {}}
_synced_snapshot = {'fidNames': {}}


def log(message):
    print(message, file=sys.stderr, flush=True)


def now_ts():
    return int(time.time())


def fmt_cn(ts=None):
    dt = datetime.fromtimestamp(ts if ts is not None else now_ts(), TZ_CN)
    return dt.strftime('%Y-%m-%d %H:%M:%S UTC+8')


def load_legacy():
    if STATE_FILE.exists():
        raw = json.loads(STATE_FILE.read_text(encoding='utf-8'))
        users = raw.get('users')
        if not isinstance(users, dict):
            # Migrate v1 single-admin config seamlessly
            if 'users' in raw or not isinstance(raw.get('config'), dict):
                raise ValueError('无效的旧告警配置')
            users = {}
            old_cfg = raw.get('config')
            if isinstance(old_cfg, dict):
                migrated = dict(DEFAULT_USER_CONFIG)
                for k in DEFAULT_USER_CONFIG:
                    if k in old_cfg:
                        migrated[k] = old_cfg[k]
                if migrated.get('channel') == 'wecom_app':
                    migrated['channel'] = 'serverchan'
                users['__legacy_admin__'] = {
                    'config': migrated,
                    'isAdmin': True,
                    'fids': [],
                    'sent': raw.get('sent') or {},
                    'active': raw.get('active') or [],
                    'logs': (raw.get('logs') or []),
                }
        return _transform_state_secrets({
            'users': users,
            'sharedWxPusherToken': str(raw.get('sharedWxPusherToken') or ''),
        }, _dec_secret)
    return {'users': {}, 'sharedWxPusherToken': ''}


def load_state():
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    def migrate():
        original = load_legacy()
        _get_fernet()
        encrypted = _transform_state_secrets(original, _enc_secret)
        if _transform_state_secrets(encrypted, _dec_secret) != original:
            raise ValueError('告警迁移解密比对失败')
        return encrypted
    return _transform_state_secrets(alert_store.load(DATABASE, migrate), _dec_secret)


def save_state(state, event=None, adopted=None):
    alert_store.save(DATABASE, _transform_state_secrets(state, _enc_secret), event, adopted)


STATE = load_state()


def blocked_from_pool():
    """旧版本不落库屏蔽名单，只写进 pool.js；升级后首次启动从中找回。"""
    try:
        found = re.search(r'blocked=\{(.*?)/\*SR_BLOCKED\*/', POOL_FILE.read_text(encoding='utf-8'))
        return list(json.loads('{' + found[1] + '}')) if found else []
    except (OSError, ValueError) as exc:
        log(f'读取 pool.js 屏蔽名单失败: {exc}')
        return []


if 'blockedNodes' not in STATE:
    STATE['blockedNodes'] = blocked_from_pool()
smartrealm_devices.sync_runtime_registry()


def ensure_user(username, is_admin=False, fids=None):
    users = STATE['users']
    if username not in users:
        # Adopt migrated legacy admin config on first admin access
        if is_admin and '__legacy_admin__' in users:
            users[username] = users.pop('__legacy_admin__')
            save_state(STATE, adopted=username)
        else:
            users[username] = {
                'config': dict(DEFAULT_USER_CONFIG),
                'isAdmin': bool(is_admin),
                'fids': list(fids or []),
                'sent': {},
                'active': [],
                'logs': [],
            }
    entry = users[username]
    entry['isAdmin'] = bool(is_admin)
    if fids is not None:
        entry['fids'] = [str(x) for x in fids]
    cfg = dict(DEFAULT_USER_CONFIG)
    cfg.update(entry.get('config') or {})
    entry['config'] = cfg
    return entry


def has_credentials(cfg, shared_token=''):
    ch = cfg.get('channel') or 'serverchan'
    if ch == 'wxpusher':
        return False
    if ch == 'pushplus':
        return False
    if ch == 'serverchan':
        return bool((cfg.get('serverchanKey') or '').strip())
    if ch == 'webhook':
        return bool((cfg.get('webhookUrl') or '').strip())
    if ch == 'telegram':
        return bool((cfg.get('telegramToken') or '').strip() and (cfg.get('telegramChatId') or '').strip())
    return False


def public_status(username, is_admin=False, fids=None):
    with lock:
        entry = ensure_user(username, is_admin=is_admin, fids=fids)
        cfg = entry['config']
        safe = {}
        configured = {}
        for k, v in DEFAULT_USER_CONFIG.items():
            if k in SECRET_FIELDS:
                configured[k] = bool(str(cfg.get(k) or '').strip())
                safe[k] = ''
            else:
                safe[k] = cfg.get(k, v)
        shared_ready = bool(STATE.get('sharedWxPusherToken', '').strip())
        res = {
            'scope': 'admin' if is_admin else 'user',
            'username': username,
            'config': safe,
            'configured': configured,
            'sharedWxPusherReady': shared_ready,
            'logs': (entry.get('logs') or [])[:12],
            'activeCount': len(entry.get('active') or []),
        }
        if is_admin:
            bound = []
            for uname, uentry in STATE['users'].items():
                if uname == '__legacy_admin__':
                    continue
                ucfg = uentry.get('config') or {}
                if has_credentials(ucfg, STATE.get('sharedWxPusherToken', '')):
                    bound.append({
                        'username': uname,
                        'isAdmin': bool(uentry.get('isAdmin')),
                        'channel': ucfg.get('channel') or 'serverchan',
                        'enabled': bool(ucfg.get('enabled')),
                        'receiveGlobalAlerts': bool(ucfg.get('receiveGlobalAlerts', True)),
                    })
            res['boundUsers'] = bound
        return res


def merge_config(base, patch):
    merged = dict(base)
    if not isinstance(patch, dict):
        return merged
    allowed_channels = {'serverchan', 'webhook', 'telegram'}
    if patch.get('channel') in allowed_channels:
        merged['channel'] = patch['channel']
    for bk in ('enabled', 'notifyRecovery', 'quietEnabled', 'receiveGlobalAlerts', 'weeklyDigestEnabled'):
        if isinstance(patch.get(bk), bool):
            merged[bk] = patch[bk]
    if isinstance(patch.get('cooldownMinutes'), (int, float)):
        merged['cooldownMinutes'] = max(5, min(1440, int(patch['cooldownMinutes'])))
    if isinstance(patch.get('budgetGb'), (int, float)):
        merged['budgetGb'] = max(0, min(100000, round(float(patch['budgetGb']), 2)))
    for tk in ('quietStart', 'quietEnd'):
        val = patch.get(tk)
        if isinstance(val, str) and len(val) == 5 and val[2] == ':':
            merged[tk] = val
    for sk in ('wxpusherUid', 'telegramChatId'):
        if sk in patch and isinstance(patch[sk], str):
            merged[sk] = patch[sk].strip()[:200]
    for k in SECRET_FIELDS:
        if k in patch and isinstance(patch[k], str):
            val = patch[k].strip()
            if val == '__CLEAR__':
                merged[k] = ''
            elif val:
                merged[k] = val[:500]
    return merged


def http_json(url, payload=None, headers=None, timeout=12, form=False):
    hdrs = {'User-Agent': 'SmartRealm-Notifier/2.0'}
    if headers:
        hdrs.update(headers)
    data = None
    if payload is not None:
        if form:
            data = urllib.parse.urlencode(payload).encode('utf-8')
            hdrs['Content-Type'] = 'application/x-www-form-urlencoded'
        else:
            data = json.dumps(payload, ensure_ascii=False).encode('utf-8')
            hdrs['Content-Type'] = 'application/json; charset=utf-8'
    req = urllib.request.Request(url, data=data, headers=hdrs)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        body = resp.read().decode('utf-8', errors='replace')
        return resp.status, body


def send_via_channel(cfg, title, body_md, shared_wxpusher_token=''):
    ch = cfg.get('channel') or 'serverchan'
    if ch == 'wxpusher':
        app_token = (cfg.get('wxpusherAppToken') or shared_wxpusher_token or '').strip()
        uid = (cfg.get('wxpusherUid') or '').strip()
        if not app_token:
            raise ValueError('未配置 WxPusher AppToken（管理员配置全站共享 AppToken 后成员仅需填 UID）')
        if not uid:
            raise ValueError('请填写个人微信 WxPusher UID（UID_ 开头）')
        uids = [u.strip() for u in uid.replace('，', ',').split(',') if u.strip()]
        _, raw = http_json(
            'https://wxpusher.zjiecode.com/api/send/message',
            {
                'appToken': app_token,
                'summary': title[:100],
                'content': body_md,
                'contentType': 3,
                'uids': uids,
            },
        )
        res = json.loads(raw)
        if not res.get('success'):
            raise RuntimeError(res.get('msg') or raw[:160])
        return 'WxPusher 推送成功（请查收个人微信）'

    if ch == 'pushplus':
        token = (cfg.get('pushplusToken') or '').strip()
        if not token:
            raise ValueError('未配置 PushPlus 个人微信 Token')
        _, raw = http_json(
            'https://www.pushplus.plus/send',
            {'token': token, 'title': title, 'content': body_md, 'template': 'markdown'},
        )
        res = json.loads(raw)
        if res.get('code') != 200:
            raise RuntimeError(res.get('msg') or raw[:160])
        return 'PushPlus 推送成功（请查收个人微信）'

    if ch == 'serverchan':
        key = (cfg.get('serverchanKey') or '').strip()
        if not key:
            raise ValueError('未配置 Server酱 SendKey')
        url = f'https://sctapi.ftqq.com/{urllib.parse.quote(key, safe="")}.send'
        _, raw = http_json(url, {'title': title[:32], 'desp': body_md}, form=True)
        res = json.loads(raw)
        if res.get('code') != 0:
            raise RuntimeError(res.get('message') or res.get('info') or raw[:160])
        return 'Server酱推送成功（请查收个人微信）'

    if ch == 'webhook':
        url = (cfg.get('webhookUrl') or '').strip()
        smartrealm_sites.validate_public_https(url)
        lower = url.lower()
        if 'open.feishu.cn' in lower or 'open.larksuite.com' in lower:
            payload = {'msg_type': 'text', 'content': {'text': f'{title}\n\n{body_md}'}}
        elif 'oapi.dingtalk.com' in lower:
            payload = {'msgtype': 'markdown', 'markdown': {'title': title, 'text': f'### {title}\n\n{body_md}'}}
        elif 'api.day.app' in lower:
            payload = {'title': title, 'body': body_md, 'group': 'SmartRealm'}
        else:
            payload = {'title': title, 'content': body_md, 'source': 'SmartRealm', 'timestamp': now_ts()}
        status, raw = smartrealm_sites.post_public_https(
            url,
            json.dumps(payload, ensure_ascii=False).encode('utf-8'),
            {'User-Agent': 'SmartRealm-Notifier/2.0', 'Content-Type': 'application/json; charset=utf-8'},
        )
        if status >= 300:
            raise RuntimeError(f'HTTP {status}: {raw[:140]}')
        return f'Webhook 推送成功（HTTP {status}）'

    if ch == 'telegram':
        token = (cfg.get('telegramToken') or '').strip()
        chat_id = (cfg.get('telegramChatId') or '').strip()
        if not token or not chat_id:
            raise ValueError('请填写 Telegram Bot Token 与 Chat ID')
        url = f'https://api.telegram.org/bot{token}/sendMessage'
        _, raw = http_json(url, {'chat_id': chat_id, 'text': f'{title}\n\n{body_md}'})
        res = json.loads(raw)
        if not res.get('ok'):
            raise RuntimeError(res.get('description') or raw[:160])
        return 'Telegram 推送成功'

    raise ValueError(f'不支持的推送通道: {ch}')


def append_user_log(username, channel, kind, title, ok, detail):
    rec = {
        'time': now_ts(),
        'channel': channel,
        'kind': kind,
        'title': title,
        'ok': ok,
        'detail': str(detail)[:220],
    }
    with lock:
        entry = STATE['users'].get(username)
        if entry is not None:
            save_state(STATE, event=(username, rec))
            entry['logs'] = [rec] + (entry.get('logs') or [])[:19]
    return rec


def in_quiet_hours(cfg):
    if not cfg.get('quietEnabled'):
        return False
    try:
        sh, sm = map(int, cfg.get('quietStart', '23:00').split(':'))
        eh, em = map(int, cfg.get('quietEnd', '08:00').split(':'))
        cur = datetime.now(TZ_CN)
        now_m = cur.hour * 60 + cur.minute
        start_m = sh * 60 + sm
        end_m = eh * 60 + em
        if start_m == end_m:
            return False
        if start_m < end_m:
            return start_m <= now_m < end_m
        return now_m >= start_m or now_m < end_m
    except Exception:
        return False


def check_cert_expiry(host):
    ctx = ssl.create_default_context()
    with socket.create_connection((host, 443), timeout=5) as sock:
        with ctx.wrap_socket(sock, server_hostname=host) as ssock:
            cert = ssock.getpeercert()
            not_after = cert.get('notAfter')
            if not not_after:
                return 0
            return int(ssl.cert_time_to_seconds(not_after))


def calc_client_totals(client, ts):
    today_h = ((ts // 3600 + 8) // 24) * 24 - 8
    hist = client.get('history') or []
    out = []
    for days in (1, 7, 30):
        cutoff = today_h - 24 * (days - 1)
        total_gb = sum((u + d) / GB for t, u, d in hist if t >= cutoff)
        out.append(total_gb)
    return out


# 告警统一为 {稳定键: (来源, 展示文本)}：文本里的数值会变，冷却与恢复判断必须依赖稳定键。
Alerts = namedtuple('Alerts', 'everyone by_fid by_owner clients stale')


def vendor_alerts(net, ts):
    """机场用量与连通性告警，直接读库和采样结果，不依赖任何人打开面板。"""
    out = {}
    with closing(sqlite3.connect(f'file:{TRAFFIC_DB}?mode=ro', uri=True, timeout=2)) as db:
        names = {str(i): str(n) for i, n in db.execute('SELECT id,name FROM subscribe_files')}
        vendors = db.execute("""SELECT e.name,e.upload,e.download,e.total,e.traffic_mode FROM external_subscriptions e
            JOIN users u ON u.username=e.username WHERE u.role='admin'""").fetchall()
    with lock:
        _synced_snapshot['fidNames'].update(names)
    fresh = ts - int(net.get('time') or 0) <= 420
    for name, up, down, total, mode in vendors:
        if not name or name.lower().startswith('smartrealm'):
            continue
        lines = [x for x in net.get('lines') or [] if x.get('provider') == name]
        if fresh and lines and all(x.get('ms') is None for x in lines):
            out['vendor-probe:' + name] = ('vendor', f'{name} · 服务器探测全部失败')
        used = sum(v or 0 for k, v in (('upload', up), ('download', down)) if mode in (k, 'both', None, ''))
        if total and mode != 'none' and used >= 0.9 * total:
            out['vendor-quota:' + name] = ('vendor', f'{name} · 套餐用量已达到 90%')
    return out, fresh


def eval_all_alerts():
    everyone, by_fid, by_owner = {}, {}, {}
    stale = set()
    ts = now_ts()
    settled = time.time() - STARTED > SOURCE_STALE
    sample_clients = {}
    net = {}
    try:
        data = json.loads(SAMPLE_PATH.read_text(encoding='utf-8'))
        sample_clients = data.get('clients') or {}
        net = data.get('network') or {}
        if ts - int(data.get('time') or 0) > SOURCE_STALE:
            raise ValueError('采样数据已过期')
        host = data.get('host') or {}
        disk = host.get('disk')
        if isinstance(disk, list) and len(disk) >= 2 and disk[1] > 0 and disk[0] > 0.9 * disk[1]:
            everyone['disk'] = ('sample', f'服务器磁盘占用超过 90%（{disk[0]*100/disk[1]:.1f}%）')
        for svc, ok in (host.get('services') or {}).items():
            if not ok:
                label = 'SR' if svc == '妙妙屋' else svc
                everyone['service:' + svc] = ('sample', f'{label} · 核心服务状态异常')
        if not net or ts - int(net.get('time') or 0) > 600:
            everyone['network-stale'] = ('sample', '线路与出口探测超过 10 分钟未更新')
        elif not net.get('ip'):
            everyone['exit-unknown'] = ('sample', '服务器固定出口检测失败')
        elif net.get('ip') != TARGET_IP:
            everyone['exit-drift'] = ('sample', f"服务器出口异常漂移 · {net.get('ip')}")

        # Per-subscription traffic spike check for ALL connected subscriptions
        for fid, cdata in sample_clients.items():
            fid_s = str(fid)
            fname = _synced_snapshot['fidNames'].get(fid_s) or f'订阅 #{fid_s}'
            today, week, _month = calc_client_totals(cdata, ts)
            started = int(cdata.get('started') or 0)
            if started and ts - started > 7 * 86400 and today > ((week - today) / 6.0) * 3.0 and today > 1.0:
                by_fid.setdefault(fid_s, {})['spike:' + fid_s] = (
                    'sample', f'{fname} · 今日用量 {today:.2f} GiB，超过前六日均值 3 倍'
                )
    except Exception as exc:
        log(f'采样数据不可用: {exc}')
        stale.add('sample')
        if settled:
            everyone['source:sample'] = ('watchdog', '服务器采样数据已停止更新')

    if ts - _cert_cache['ts'] > 3600:
        certs = {}
        for h in CERT_HOSTS:
            try:
                certs[h] = check_cert_expiry(h)
            except Exception:
                certs[h] = 0
        _cert_cache['ts'] = ts
        _cert_cache['certs'] = certs
    for h, exp in _cert_cache['certs'].items():
        if not exp:
            everyone['cert-invalid:' + h] = ('cert', f'{h} · TLS 证书校验失败')
        elif exp - ts < 14 * 86400:
            days = max(0, (exp - ts) // 86400)
            everyone['cert-expiring:' + h] = ('cert', f'{h} · TLS 证书剩余不足 14 天（剩 {days} 天）')

    try:
        found, fresh = vendor_alerts(net, ts)
        everyone.update(found)
        if not fresh:
            stale.add('vendor')
    except (sqlite3.Error, OSError, ValueError, TypeError) as exc:
        log(f'机场告警计算失败: {exc}')
        stale.add('vendor')

    # 设备告警由 smartrealm-overview 的后台线程定时上报（op=monitor_report）。
    with lock:
        reported, devices = _monitor['ts'], list(_monitor['devices'])
    if ts - reported <= SOURCE_STALE:
        for item in devices:
            fid_s = str(item['fid'])
            fname = _synced_snapshot['fidNames'].get(fid_s) or f'订阅 #{fid_s}'
            by_owner.setdefault(str(item.get('owner') or ''), {})[str(item['key'])] = (
                'device', f"{fname} · {item['text']}"
            )
    else:
        stale.add('device')
        if settled:
            everyone['source:device'] = ('watchdog', '设备状态上报已中断（总览服务异常）')

    return Alerts(everyone, by_fid, by_owner, sample_clients, stale)


def dispatch_user_alerts(username, issues, stale=()):
    ts = now_ts()
    with lock:
        entry = STATE['users'].get(username)
        if not entry:
            return
        cfg = dict(entry['config'])
        shared_tok = STATE.get('sharedWxPusherToken', '')
        # 旧版本把 active 存成文本列表，没有来源信息，升级后从空集合重新开始。
        prev_active = entry['active'] if isinstance(entry.get('active'), dict) else {}
        # 来源停更期间无法判断是否恢复：沿用原状态，既不重复推送，也不报恢复。
        held = {k: v for k, v in prev_active.items() if k not in issues and v[0] in stale}
        cur_active = {**held, **{k: list(v) for k, v in issues.items()}}
        cooldown = int(cfg.get('cooldownMinutes', 60)) * 60
        sent = dict(entry.get('sent') or {})
        entry['active'] = cur_active
        entry['sent'] = {k: v for k, v in sent.items() if k in cur_active or ts - int(v) < 7 * 86400}
        if not cfg.get('enabled') or not has_credentials(cfg, shared_tok):
            save_state(STATE)
            return

    if in_quiet_hours(cfg):
        return

    to_fire = [x for x in sorted(issues) if ts - int(sent.get(x, 0)) >= cooldown]
    recovered = sorted(prev_active.keys() - cur_active.keys())
    scope_label = '管理员全局' if entry.get('isAdmin') else f'个人订阅 ({username})'

    if to_fire:
        title = f'SmartRealm 告警 ({len(to_fire)} 项)'
        lines = [f'**范围：{scope_label}**', ''] + [f'- {issues[x][1]}' for x in to_fire] + [
            '',
            f'检测时间：{fmt_cn(ts)}',
            f'控制台：{SITE_ORIGIN}/',
        ]
        try:
            detail = send_via_channel(cfg, title, '\n'.join(lines), shared_tok)
            with lock:
                for x in to_fire:
                    entry['sent'][x] = ts
                save_state(STATE)
            append_user_log(username, cfg['channel'], 'alert', title, True, detail)
        except Exception as e:
            append_user_log(username, cfg['channel'], 'alert', title, False, e)

    if recovered and cfg.get('notifyRecovery', True):
        title = f'SmartRealm 告警已恢复 ({len(recovered)} 项)'
        lines = [f'**范围：{scope_label}**', ''] + [f'- ✅ {prev_active[x][1]}' for x in recovered] + [
            '',
            f'恢复时间：{fmt_cn(ts)}',
        ]
        try:
            detail = send_via_channel(cfg, title, '\n'.join(lines), shared_tok)
            with lock:
                for x in recovered:
                    entry['sent'].pop(x, None)
                save_state(STATE)
            append_user_log(username, cfg['channel'], 'recovery', title, True, detail)
        except Exception as e:
            append_user_log(username, cfg['channel'], 'recovery', title, False, e)



def get_vps_billing():
    b = dict(DEFAULT_VPS_BILLING)
    raw = STATE.get('vpsBilling')
    if isinstance(raw, dict):
        for k in DEFAULT_VPS_BILLING:
            if k in raw and raw[k] is not None:
                b[k] = raw[k]
    return b

def compute_vps_cycle(billing, sample_clients, ts=None):
    import calendar
    ts = int(ts or now_ts())
    tz_off = int(billing.get('tzOffsetHours', -8))
    tz = timezone(timedelta(hours=tz_off))
    dt = datetime.fromtimestamp(ts, tz)
    rday = max(1, min(28, int(billing.get('resetDay', 24))))
    if dt.day >= rday:
        sy, sm = dt.year, dt.month
        ey, em = (dt.year + 1, 1) if dt.month == 12 else (dt.year, dt.month + 1)
    else:
        ey, em = dt.year, dt.month
        sy, sm = (dt.year - 1, 12) if dt.month == 1 else (dt.year, dt.month - 1)
    start_dt = datetime(sy, sm, min(rday, calendar.monthrange(sy, sm)[1]), 0, 0, 0, tzinfo=tz)
    end_dt = datetime(ey, em, min(rday, calendar.monthrange(ey, em)[1]), 0, 0, 0, tzinfo=tz)
    start_ts = int(start_dt.timestamp())
    end_ts = int(end_dt.timestamp())
    start_hour = start_ts // 3600

    sampled_bytes = 0
    per_sub = []
    for fid, cdata in (sample_clients or {}).items():
        b_sum = 0
        for row in (cdata.get('history') or []):
            if len(row) >= 3 and int(row[0]) >= start_hour:
                b_sum += int(row[1]) + int(row[2])
        sampled_bytes += b_sum
        fname = _synced_snapshot['fidNames'].get(str(fid)) or f'订阅 #{fid}'
        per_sub.append((fname, b_sum / GB))

    sampled_gb = sampled_bytes / GB
    base_gb = max(0.0, float(billing.get('baseUsedGb') or 0.0))
    used_gb = sampled_gb + base_gb
    quota_gb = max(1.0, float(billing.get('quotaGb') or 500.0))
    total_days = max(1.0, (end_ts - start_ts) / 86400.0)
    elapsed_days = max(1.0, min(total_days, (ts - start_ts) / 86400.0))
    days_left = max(0.0, (end_ts - ts) / 86400.0)
    earliest_started = min([int(c.get('started') or ts) for c in (sample_clients or {}).values()] or [ts])
    obs_start = max(start_ts, earliest_started)
    obs_days = max(0.5, (ts - obs_start) / 86400.0)
    daily_avg_gb = sampled_gb / obs_days if sampled_gb > 0 else 0.0
    projected_gb = used_gb + daily_avg_gb * days_left
    pct = (used_gb / quota_gb) * 100.0
    proj_pct = (projected_gb / quota_gb) * 100.0

    days_to_renew = None
    rdate = str(billing.get('renewalDate') or '').strip()
    if rdate:
        try:
            rd = datetime.strptime(rdate, '%Y-%m-%d').replace(tzinfo=tz)
            days_to_renew = max(0, int((rd.timestamp() - ts) // 86400))
        except Exception:
            pass

    status = 'danger' if (pct >= 90 or proj_pct >= 105) else ('warn' if (pct >= 75 or proj_pct >= 88) else 'ok')
    per_sub.sort(key=lambda x: x[1], reverse=True)
    return {
        'cycleStart': start_dt.strftime('%Y-%m-%d'),
        'cycleEnd': end_dt.strftime('%Y-%m-%d'),
        'resetDay': rday,
        'quotaGb': round(quota_gb, 2),
        'sampledGb': round(sampled_gb, 2),
        'baseUsedGb': round(base_gb, 2),
        'usedGb': round(used_gb, 2),
        'remainGb': round(max(0.0, quota_gb - used_gb), 2),
        'pct': round(pct, 1),
        'dailyAvgGb': round(daily_avg_gb, 2),
        'projectedGb': round(projected_gb, 1),
        'projectedPct': round(proj_pct, 1),
        'elapsedDays': round(elapsed_days, 1),
        'daysLeft': round(days_left, 1),
        'totalDays': round(total_days, 1),
        'annualCost': float(billing.get('annualCost') or 0.0),
        'currency': str(billing.get('currency') or 'USD'),
        'renewalDate': rdate,
        'daysToRenew': days_to_renew,
        'status': status,
        'topSubs': [{'name': n, 'gb': round(v, 2)} for n, v in per_sub[:5]],
    }

def build_weekly_digest(username, is_admin=False, fids=None):
    ts = now_ts()
    dt_cn = datetime.fromtimestamp(ts, TZ_CN)
    alerts = eval_all_alerts()
    sample_clients = alerts.clients
    allowed = set(str(x) for x in (fids or []))
    target_fids = list(sample_clients.keys()) if is_admin else [k for k in sample_clients.keys() if str(k) in allowed]
    week_total = 0.0
    sub_rows = []
    for fid in target_fids:
        _, w_gb, m_gb = calc_client_totals(sample_clients[fid], ts)
        week_total += w_gb
        fname = _synced_snapshot['fidNames'].get(str(fid)) or f'订阅 #{fid}'
        sub_rows.append((fname, w_gb, m_gb))
    sub_rows.sort(key=lambda x: x[1], reverse=True)

    title = f"SmartRealm 运维周报 ({dt_cn.strftime('%m/%d')})"
    lines = [
        f"**统计周期**：近 7 日（截至 {dt_cn.strftime('%Y-%m-%d %H:%M')} UTC+8）",
        f"**{'全站' if is_admin else '个人'} 7 日总流量**：`{week_total:.2f} GiB`",
    ]
    if sub_rows:
        top_txt = ' · '.join([f"{n} {w:.2f}G" for n, w, _ in sub_rows[:4]])
        lines.append(f"**订阅排行**：{top_txt}")

    if is_admin:
        cycle = compute_vps_cycle(get_vps_billing(), sample_clients, ts)
        risk_txt = '安全' if cycle['status'] == 'ok' else ('偏高，注意增速' if cycle['status'] == 'warn' else '预警，预计超配额')
        lines.extend([
            "",
            f"**落地 VPS 周期预测（{cycle['cycleStart']} ~ {cycle['cycleEnd']}）**",
            f"- 已用 `{cycle['usedGb']:.2f} / {cycle['quotaGb']:g} GB`（`{cycle['pct']:.1f}%`），距重置剩 `{cycle['daysLeft']:.1f}` 天",
            f"- 日均 `{cycle['dailyAvgGb']:.2f} GB/天`，预计本周期总消耗 `{cycle['projectedGb']:.1f} GB`（{risk_txt}）",
        ])

    with lock:
        meta = dict(_monitor['digest'])
    top_routes = meta.get('topRoutes') or []
    if top_routes:
        lines.append("")
        lines.append("**最稳 / 最快 Top 3 中转线路**")
        for r in top_routes[:3]:
            lines.append(f"- {r.get('name')}（综合分 `{r.get('score')}` · 延迟 `{r.get('ms')} ms`）")

    switches = meta.get('switches24h')
    breakers = meta.get('breakers')
    if switches is not None or breakers is not None:
        lines.append(f"\n**智能调度健康**：近 24h 自动优化切线 `{switches or 0}` 次 · 当前熔断观察 `{breakers or 0}` 条")

    active_alerts = len(alerts.everyone) if is_admin else len(user_alerts(username, False, target_fids, alerts))
    lines.append(f"**当前系统异常**：`{active_alerts}` 条")
    lines.append(f"\n控制台：{SITE_ORIGIN}/")
    return title, "\n".join(lines)

def user_alerts(username, is_admin, fids, alerts):
    """该用户可见的告警（不含全局项）：订阅级按订阅，设备级只给设备归属人和管理员。"""
    out = {}
    for fid_s, items in alerts.by_fid.items():
        if is_admin or fid_s in {str(x) for x in fids}:
            out.update(items)
    for owner, items in alerts.by_owner.items():
        if is_admin or (owner and owner == username):
            out.update(items)
    return out


def run_cycle():
    ts = now_ts()
    alerts = eval_all_alerts()
    sample_clients = alerts.clients
    with lock:
        usernames = [u for u in STATE['users'].keys() if u != '__legacy_admin__']

    for uname in usernames:
        with lock:
            entry = STATE['users'].get(uname)
            if not entry:
                continue
            is_admin = bool(entry.get('isAdmin'))
            fids = list(entry.get('fids') or [])
            cfg = dict(entry.get('config') or {})

        my_issues = user_alerts(uname, is_admin, fids, alerts)
        if is_admin or cfg.get('receiveGlobalAlerts', True):
            my_issues.update(alerts.everyone)

        # User-level 30-day budget check (server-side persisted)
        budget = float(cfg.get('budgetGb') or 0)
        if budget > 0:
            check_fids = list(sample_clients.keys()) if (is_admin and not fids) else fids
            for fid_s in check_fids:
                cdata = sample_clients.get(str(fid_s))
                if not cdata:
                    continue
                _, _, month_gb = calc_client_totals(cdata, ts)
                if month_gb >= budget:
                    fname = _synced_snapshot['fidNames'].get(str(fid_s)) or f'订阅 #{fid_s}'
                    my_issues[f'budget:{fid_s}'] = (
                        'sample', f'{fname} · 近 30 天用量 {month_gb:.2f} GiB 已超过 {budget:g} GiB 预算'
                    )

        dispatch_user_alerts(uname, my_issues, alerts.stale)
        dt_cn = datetime.fromtimestamp(ts, TZ_CN)
        iso_week = dt_cn.strftime('%G-W%V')
        if (
            dt_cn.weekday() == 0
            and dt_cn.hour == 9
            and cfg.get('enabled')
            and cfg.get('weeklyDigestEnabled', True)
            and entry.get('lastDigestWeek') != iso_week
            and has_credentials(cfg, STATE.get('sharedWxPusherToken', ''))
        ):
            try:
                d_title, d_body = build_weekly_digest(uname, is_admin=is_admin, fids=fids)
                detail = send_via_channel(cfg, d_title, d_body, STATE.get('sharedWxPusherToken', ''))
                with lock:
                    STATE['users'][uname]['lastDigestWeek'] = iso_week
                    save_state(STATE)
                append_user_log(uname, cfg['channel'], 'digest', d_title, True, detail)
            except Exception as de:
                append_user_log(uname, cfg['channel'], 'digest', 'SmartRealm 运维周报', False, de)


def watchdog_loop():
    time.sleep(10)
    while True:
        try:
            run_cycle()
        except Exception as exc:
            log(f'告警巡检失败: {exc!r}')
        time.sleep(60)



_ops_meta_cache = {'ts': 0, 'data': None}

def _sync_blocked_to_pool(blocked_list):
    import re as _re, sqlite3
    clean = []
    for n in blocked_list:
        ns = str(n or '').strip()
        if ns and len(ns) <= 96 and ns.isprintable() and ns not in clean:
            clean.append(ns)
    clean = clean[:50]
    # 花括号转义成 \\u007d：下面的正则以 } 作为名单结尾。
    js_inner = ','.join(json.dumps(x, ensure_ascii=False).replace('}', '\\u007d') + ':1' for x in clean)
    def _patch_js(src):
        if '/*SR_BLOCKED*/' in src:
            return _re.sub(r'blocked=\{[^}]*/\*SR_BLOCKED\*/[^}]*\}', lambda _: f'blocked={{{js_inner}/*SR_BLOCKED*/}}', src, count=1)
        if 'var paths=[],seen={};' in src:
            src = src.replace('var paths=[],seen={};', f'var paths=[],seen={{}},blocked={{{js_inner}/*SR_BLOCKED*/}};', 1)
            target = "var name=n.name.replace(/^JMS-[^@]*@([^.:]+).*/,'JMS-$1').replace(/[\\r\\n\\t]/g,' ').trim();"
            if target in src and 'if(blocked[name])return;' not in src:
                src = src.replace(target, target + '\n    if(blocked[name])return;', 1)
        return src
    # 写失败直接抛给调用方：否则界面显示“已屏蔽”，实际没有生效。
    if POOL_FILE.exists():
        cur_js = POOL_FILE.read_text(encoding='utf-8')
        new_js = _patch_js(cur_js)
        if new_js != cur_js:
            POOL_FILE.write_text(new_js, encoding='utf-8')
    db_path = '/opt/smartrealm-miaomiaowu/data/traffic.db'
    if os.path.exists(db_path):
        con = sqlite3.connect(db_path, timeout=5)
        try:
            # 先取写锁再读：usage.py 每分钟也会改写同一批脚本（探测参数），否则后写者会覆盖对方的结果。
            con.execute('BEGIN IMMEDIATE')
            for rid, content in con.execute('SELECT id, content FROM override_scripts').fetchall():
                new_c = _patch_js(content)
                if new_c != content:
                    con.execute('UPDATE override_scripts SET content=? WHERE id=?', (new_c, rid))
            con.commit()
        finally:
            con.close()
    return clean

def _collect_ops_meta(force=False):
    import glob, re as _re, sqlite3
    ts = now_ts()
    if not force and _ops_meta_cache['data'] is not None and ts - _ops_meta_cache['ts'] < 20:
        return _ops_meta_cache['data']
    bfiles = []
    for fp in sorted(glob.glob('/var/backups/smartrealm/*.tar.gz.enc'), key=lambda x: os.path.getmtime(x), reverse=True):
        try:
            st = os.stat(fp)
            bfiles.append({'name': os.path.basename(fp), 'bytes': st.st_size, 'mtime': int(st.st_mtime)})
        except OSError:
            pass
    backups = {
        'ok': bool(bfiles and (ts - bfiles[0]['mtime'] < 48 * 3600)),
        'count': len(bfiles),
        'latestFile': bfiles[0]['name'] if bfiles else '',
        'latestTime': bfiles[0]['mtime'] if bfiles else 0,
        'latestBytes': bfiles[0]['bytes'] if bfiles else 0,
        'files': bfiles[:8],
    }
    routing_counts = {}
    global_count = 0
    audit = []
    db_path = '/opt/smartrealm-miaomiaowu/data/traffic.db'
    if os.path.exists(db_path):
        try:
            con = sqlite3.connect(db_path, timeout=3)
            try:
                for owner, rev, raw in con.execute('SELECT owner, revision, rules FROM sr_routing').fetchall():
                    try:
                        arr = json.loads(raw or '[]')
                        cnt = sum(1 for r in arr if isinstance(r, dict) and r.get('enabled', True))
                    except Exception:
                        cnt = 0
                    if owner == '__global__':
                        global_count = cnt
                    else:
                        routing_counts[str(owner).lower()] = cnt
                for owner in list(routing_counts.keys()):
                    routing_counts[owner] += global_count
                if global_count:
                    routing_counts['__global__'] = global_count
                for row in con.execute('SELECT at, ip, kind, path, detail FROM security_events ORDER BY id DESC LIMIT 10').fetchall():
                    audit.append({
                        'time': str(row[0])[:19],
                        'kind': 'security',
                        'username': '',
                        'ip': str(row[1] or ''),
                        'detail': f"{row[2]} {row[3]} {row[4]}".strip(),
                    })
                for row in con.execute('SELECT at, actor, method, path, status, ip FROM operation_logs ORDER BY id DESC LIMIT 10').fetchall():
                    audit.append({
                        'time': str(row[0])[:19],
                        'kind': 'admin',
                        'username': str(row[1] or ''),
                        'ip': str(row[5] or ''),
                        'detail': f"{row[2]} {row[3]} ({row[4]})",
                    })
            finally:
                con.close()
        except Exception:
            pass
    log_path = '/opt/smartrealm-miaomiaowu/data/logs/mmw.log'
    if os.path.exists(log_path):
        try:
            sz = os.path.getsize(log_path)
            with open(log_path, 'rb') as f:
                if sz > 2097152:
                    f.seek(sz - 2097152)
                tail = f.read().decode('utf-8', errors='ignore').splitlines()
            login_cnt = 0
            for line in reversed(tail):
                if '[LOGIN_OK]' in line or '[LOGIN_FAIL]' in line:
                    tm = _re.search(r'time="([^"]+)"', line)
                    um = _re.search(r'username=(\S+)', line)
                    ipm = _re.search(r'client_ip=(\S+)', line)
                    ok = '[LOGIN_OK]' in line
                    audit.append({
                        'time': tm.group(1)[:19] if tm else '',
                        'kind': 'login_ok' if ok else 'login_fail',
                        'username': um.group(1) if um else '',
                        'ip': ipm.group(1) if ipm else '',
                        'detail': '登录成功' if ok else '密码或验证失败',
                    })
                    login_cnt += 1
                    if login_cnt >= 15:
                        break
        except Exception:
            pass
    audit.sort(key=lambda x: x.get('time', ''), reverse=True)
    with lock:
        blocked = list(STATE.get('blockedNodes') or [])
    res = {
        'backups': backups,
        'audit': audit[:28],
        'routingCounts': routing_counts,
        'blockedNodes': blocked,
        'ts': ts,
    }
    _ops_meta_cache['ts'] = ts
    _ops_meta_cache['data'] = res
    return res


MOBILE_SCHEMA = '''
CREATE TABLE IF NOT EXISTS mobile_devices (
    id TEXT PRIMARY KEY,
    fid INTEGER NOT NULL,
    owner TEXT NOT NULL DEFAULT '',
    label TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL DEFAULT 'android',
    client_hint TEXT NOT NULL DEFAULT 'auto',
    client TEXT NOT NULL DEFAULT '',
    user_agent TEXT NOT NULL DEFAULT '',
    last_ip TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL DEFAULT 0,
    last_seen INTEGER NOT NULL DEFAULT 0,
    pull_count INTEGER NOT NULL DEFAULT 0,
    revoked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_mobile_devices_fid ON mobile_devices(fid);
CREATE TABLE IF NOT EXISTS mobile_pair_tokens (
    code TEXT PRIMARY KEY,
    fid INTEGER NOT NULL,
    owner TEXT NOT NULL DEFAULT '',
    sub_name TEXT NOT NULL DEFAULT '',
    short_url TEXT NOT NULL DEFAULT '',
    client_hint TEXT NOT NULL DEFAULT 'auto',
    created_at INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL DEFAULT 0,
    used INTEGER NOT NULL DEFAULT 0
);
'''

def _mobile_geo(ip_s):
    if not ip_s:
        return '', ''
    try:
        import ipaddress
        ip = ipaddress.IPv4Address(str(ip_s).strip())
        if not ip.is_global or ip.is_multicast:
            return '', ''
        dbp = '/usr/local/share/smartrealm-network.db'
        if not os.path.exists(dbp):
            return '', ''
        import sqlite3 as _sq
        n = int(ip)
        c = _sq.connect(f'file:{dbp}?mode=ro', uri=True, timeout=2)
        try:
            row = c.execute('SELECT stop, region, isp FROM geo WHERE start<=? ORDER BY start DESC LIMIT 1', (n,)).fetchone()
            if not row or n > int(row[0]):
                return '', ''
            reg = str(row[1] or '').strip()
            isp = str(row[2] or '').split('/')[0].strip()
            return reg, isp
        finally:
            c.close()
    except Exception:
        return '', ''

def _mobile_db():
    import sqlite3 as _sq
    db_path = '/opt/smartrealm-miaomiaowu/data/traffic.db'
    con = _sq.connect(db_path, timeout=5)
    con.executescript(MOBILE_SCHEMA)
    return con

def _mobile_visible(row, username, is_admin):
    """手机记录同样按归属人隔离；row = (fid, owner, created_at)。"""
    fid, owner, created = row
    return smartrealm_access.directory().allows(username, is_admin, {'fid': fid, 'owner': owner, 'createdAt': created})


def _mobile_list(fids, username, is_admin):
    allowed = {int(x) for x in (fids or []) if str(x).isdigit()}
    con = _mobile_db()
    try:
        rows = con.execute(
            'SELECT id, fid, owner, label, platform, client_hint, client, user_agent, last_ip, created_at, last_seen, pull_count, revoked FROM mobile_devices WHERE revoked=0 ORDER BY last_seen DESC, created_at DESC'
        ).fetchall()
        out = []
        for r in rows:
            if fids is not None and int(r[1]) not in allowed:
                continue
            if not _mobile_visible((r[1], r[2], r[9]), username, is_admin):
                continue
            region, isp = _mobile_geo(r[8])
            out.append({
                'id': r[0],
                'fid': str(r[1]),
                'owner': r[2],
                'label': r[3],
                'platform': r[4] or 'android',
                'clientHint': r[5] or 'auto',
                'client': r[6] or '',
                'userAgent': r[7] or '',
                'lastIp': r[8] or '',
                'region': region,
                'isp': isp,
                'createdAt': int(r[9] or 0),
                'lastSeen': int(r[10] or 0),
                'pullCount': int(r[11] or 0),
            })
        return out
    finally:
        con.close()

def _mobile_create(username, fid, label, platform, client_hint, fids):
    import secrets
    allowed = {int(x) for x in (fids or []) if str(x).isdigit()}
    fid_int = int(fid)
    if fids is not None and fid_int not in allowed:
        raise PermissionError('无权为该订阅添加手机设备')
    label = str(label or '').strip()[:36]
    if not label:
        raise ValueError('请填写手机设备名称')
    platform = str(platform or 'android').lower().strip()
    if platform not in ('android', 'ios'):
        platform = 'android'
    client_hint = str(client_hint or 'auto').lower().strip()[:32]
    dev_id = 'm' + secrets.token_hex(4)
    ts = now_ts()
    con = _mobile_db()
    try:
        cnt = con.execute('SELECT count(*) FROM mobile_devices WHERE fid=? AND revoked=0', (fid_int,)).fetchone()[0]
        if cnt >= 24:
            raise ValueError('该订阅下手机设备数量已达上限')
        con.execute(
            'INSERT INTO mobile_devices(id, fid, owner, label, platform, client_hint, created_at, last_seen, pull_count, revoked) VALUES(?,?,?,?,?,?,?,0,0,0)',
            (dev_id, fid_int, username, label, platform, client_hint, ts),
        )
        con.commit()
    finally:
        con.close()
    return {
        'id': dev_id,
        'fid': str(fid_int),
        'owner': username,
        'label': label,
        'platform': platform,
        'clientHint': client_hint,
        'createdAt': ts,
        'lastSeen': 0,
        'pullCount': 0,
    }

def _mobile_rename(dev_id, label, fids, username, is_admin):
    allowed = {int(x) for x in (fids or []) if str(x).isdigit()}
    label = str(label or '').strip()[:36]
    if not label:
        raise ValueError('设备名称不能为空')
    con = _mobile_db()
    try:
        row = con.execute('SELECT fid,owner,created_at FROM mobile_devices WHERE id=? AND revoked=0', (str(dev_id),)).fetchone()
        if not row:
            raise ValueError('手机设备不存在')
        if (fids is not None and int(row[0]) not in allowed) or not _mobile_visible(row, username, is_admin):
            raise PermissionError('无权修改该手机设备')
        con.execute('UPDATE mobile_devices SET label=? WHERE id=?', (label, str(dev_id)))
        con.commit()
    finally:
        con.close()
    return True

def _mobile_revoke(dev_id, fids, username, is_admin):
    allowed = {int(x) for x in (fids or []) if str(x).isdigit()}
    con = _mobile_db()
    try:
        row = con.execute('SELECT fid,owner,created_at FROM mobile_devices WHERE id=? AND revoked=0', (str(dev_id),)).fetchone()
        if not row:
            raise ValueError('手机设备不存在或已吊销')
        if (fids is not None and int(row[0]) not in allowed) or not _mobile_visible(row, username, is_admin):
            raise PermissionError('无权吊销该手机设备')
        if str(dev_id).startswith('auto-'):
            con.execute('DELETE FROM mobile_devices WHERE id=?', (str(dev_id),))
        else:
            con.execute('UPDATE mobile_devices SET revoked=1 WHERE id=?', (str(dev_id),))
        con.commit()
    finally:
        con.close()
    return True


def _mobile_pair_create(username, fid, sub_name, short_url, client_hint, fids):
    import secrets
    allowed = {int(x) for x in (fids or []) if str(x).isdigit()}
    fid_int = int(fid)
    if fids is not None and fid_int not in allowed:
        raise PermissionError('无权为该订阅签发手机配对码')
    code = 'mp_' + secrets.token_hex(10)
    ts = now_ts()
    exp = ts + 600
    client_hint = str(client_hint or 'auto').lower().strip()[:32]
    con = _mobile_db()
    try:
        con.execute('DELETE FROM mobile_pair_tokens WHERE expires_at < ? OR used = 1', (ts - 3600,))
        con.execute(
            'INSERT INTO mobile_pair_tokens(code, fid, owner, sub_name, short_url, client_hint, created_at, expires_at, used) VALUES(?,?,?,?,?,?,?,?,0)',
            (code, fid_int, str(username or ''), str(sub_name or 'SmartRealm')[:60], str(short_url or '')[:200], client_hint, ts, exp),
        )
        con.commit()
    finally:
        con.close()
    return {'code': code, 'expiresAt': exp, 'fid': str(fid_int)}

def _mobile_pair_claim(code, label, platform, client_hint, ua, ip):
    import secrets
    code = str(code or '').strip()
    if not code:
        raise ValueError('缺少配对码')
    ts = now_ts()
    con = _mobile_db()
    try:
        row = con.execute(
            'SELECT fid, owner, sub_name, short_url, client_hint, expires_at, used FROM mobile_pair_tokens WHERE code=?',
            (code,),
        ).fetchone()
        if not row:
            raise PermissionError('配对二维码无效或已失效，请在电脑端重新生成')
        fid_int, owner, sub_name, short_url, def_hint, exp, used = row
        if used or ts > int(exp or 0):
            raise PermissionError('配对二维码已过期或已使用，请在电脑端重新生成')
        plat = str(platform or 'android').lower().strip()
        if plat not in ('android', 'ios'):
            plat = 'android'
        lbl = str(label or '').strip()[:36]
        if not lbl:
            lbl = 'iPhone' if plat == 'ios' else 'Android 手机'
        ch = str(client_hint or def_hint or ('stash' if plat == 'ios' else 'v2rayng')).lower().strip()[:32]
        if ch == 'auto':
            ch = 'stash' if plat == 'ios' else 'v2rayng'
        dev_id = 'm' + secrets.token_hex(4)
        cur = con.execute('UPDATE mobile_pair_tokens SET used=1 WHERE code=? AND used=0', (code,))
        if cur.rowcount != 1:
            raise PermissionError('配对二维码已被使用')
        con.execute(
            'INSERT INTO mobile_devices(id, fid, owner, label, platform, client_hint, client, user_agent, last_ip, created_at, last_seen, pull_count, revoked) VALUES(?,?,?,?,?,?,?,?,?,?,?,0,0)',
            (dev_id, int(fid_int), owner, lbl, plat, ch, ch, str(ua or '')[:180], str(ip or '')[:64], ts, ts),
        )
        con.commit()
    finally:
        con.close()
    return {
        'device': {
            'id': dev_id,
            'fid': str(fid_int),
            'owner': owner,
            'label': lbl,
            'platform': plat,
            'clientHint': ch,
            'createdAt': ts,
        },
        'subName': sub_name,
        'shortUrl': short_url,
    }

def handle_rpc(req):
    op = req.get('op')
    username = str(req.get('username') or '').strip()
    is_admin = req.get('isAdmin') is True
    fids = req.get('fids')

    if op == 'sync_context':
        with lock:
            if isinstance(req.get('fidNames'), dict):
                _synced_snapshot['fidNames'].update({str(k): str(v) for k, v in req['fidNames'].items()})
            if username:
                ensure_user(username, is_admin=is_admin, fids=fids)
                save_state(STATE)
        return {'ok': True}

    if op == 'monitor_report':
        with lock:
            _monitor.update(ts=now_ts(), devices=req.get('devices') or [], digest=req.get('digest') or {})
        return {'ok': True}

    if op == 'device_list':
        return {'ok': True, 'data': smartrealm_devices.list_devices(fids, username, is_admin)}

    if op == 'device_pair':
        try:
            data = smartrealm_devices.create_pair_token(
                username, req.get('fid'), req.get('label'), fids, is_admin=is_admin, owner=req.get('owner') or '',
            )
            return {'ok': True, 'data': data}
        except Exception as e:
            return {'ok': False, 'detail': str(e)}

    if op == 'device_enroll':
        try:
            data = smartrealm_devices.enroll_device(
                req.get('token'),
                req.get('public'),
                hostname=req.get('hostname') or '',
                os_name=req.get('os') or '',
                arch=req.get('arch') or '',
                label=req.get('label') or '',
                model=req.get('model') or '',
                os_user=req.get('osUser') or '',
                agent_version=req.get('agentVersion') or '',
                machine_id=req.get('machineId') or '',
            )
            return {'ok': True, 'data': data}
        except PermissionError as e:
            return {'ok': False, 'status': 403, 'detail': str(e)}
        except Exception as e:
            return {'ok': False, 'status': 400, 'detail': str(e)}

    if op == 'device_sync':
        try:
            dev_id = req.get('device') or ''
            changed = smartrealm_devices.sync_device_meta(
                dev_id,
                computer=req.get('computer') or '',
                model=req.get('model') or '',
                os_user=req.get('osUser') or '',
                agent_version=req.get('agentVersion') or '',
                machine_id=req.get('machineId') or '',
            )
            res = {'ok': True, 'changed': changed}
            try:
                import sqlite3 as _sq, hashlib as _hl, urllib.parse as _up, json as _js
                devs_p = Path('/var/lib/smartrealm-monitor/devices.json')
                dev_rec = (_js.loads(devs_p.read_text()) if devs_p.exists() else {}).get(dev_id) or {}
                dev_fid = dev_rec.get('fid')
                if dev_fid:
                    tdb = _sq.connect('file:/opt/smartrealm-miaomiaowu/data/traffic.db?mode=ro', uri=True, timeout=2)
                    try:
                        frow = tdb.execute('SELECT selected_tags, updated_at, filename FROM subscribe_files WHERE id=?', (int(dev_fid),)).fetchone()
                        ov_ts = tdb.execute('SELECT COALESCE(MAX(updated_at), "") FROM override_scripts WHERE enabled=1').fetchone()[0]
                        if frow:
                            stags_raw, f_upd, f_name = frow[0] or '[]', str(frow[1] or ''), str(frow[2] or '')
                            if f_name:
                                tok_row = None
                                dev_owner = smartrealm_access.directory().owner(dev_rec)
                                if dev_owner:
                                    tok_row = tdb.execute('SELECT token FROM user_tokens WHERE username=?', (dev_owner,)).fetchone()
                                else:
                                    rows = tdb.execute('SELECT ut.token FROM user_subscriptions us JOIN user_tokens ut ON us.username=ut.username WHERE us.subscription_id=? LIMIT 2', (int(dev_fid),)).fetchall()
                                    if len(rows) == 1:
                                        tok_row = rows[0]
                                sub_owner_row = tdb.execute(
                                    'SELECT u.username FROM user_subscriptions us JOIN users u ON u.username=us.username WHERE us.subscription_id=? ORDER BY (u.role = "admin") ASC LIMIT 1',
                                    (int(dev_fid),),
                                ).fetchone()
                                sub_owner = (sub_owner_row[0] if sub_owner_row and sub_owner_row[0] else dev_owner)
                                signed_url = smartrealm_devices.sign_device_sub_url(dev_id, dev_fid, sub_owner, f_name) if sub_owner else ''
                                if signed_url:
                                    res['subUrl'] = signed_url
                                elif tok_row and tok_row[0]:
                                    res['subUrl'] = CN_ENTRY_ORIGIN + '/api/clash/subscribe?t=clash&filename=' + _up.quote(f_name) + '&token=' + _up.quote(str(tok_row[0]))
                            try:
                                stags = _js.loads(stags_raw)
                            except Exception:
                                stags = []
                            if not isinstance(stags, list):
                                stags = []
                            ext_tags = [t for t in stags if isinstance(t, str) and t and not t.lower().startswith('smartrealm')]
                            ncnt = 0
                            if ext_tags:
                                ph = ','.join('?' * len(ext_tags))
                                ncnt = tdb.execute(f'SELECT COUNT(*) FROM nodes WHERE enabled=1 AND tag IN ({ph})', ext_tags).fetchone()[0]
                            res['subRevision'] = _hl.sha256(f'{dev_fid}|{stags_raw}|{f_upd}|{ncnt}|{ov_ts}'.encode()).hexdigest()[:12]
                            res['subSummary'] = f'订阅已更新（{len(ext_tags)} 个外部机场 · {ncnt} 节点），请在客户端点击「更新订阅」生效'
                    finally:
                        tdb.close()
            except Exception as exc:
                log(f'device_sync 订阅信息生成失败: {exc!r}')
            return res
        except Exception as e:
            return {'ok': False, 'detail': str(e)}

    if op == 'mesh_authkey':
        try:
            import json as _js, re as _re, hashlib as _hl, urllib.request as _ur, datetime as _dt
            dev_id = req.get('device') or ''
            devs_p = Path('/var/lib/smartrealm-monitor/devices.json')
            dev_rec = (_js.loads(devs_p.read_text()) if devs_p.exists() else {}).get(dev_id) or {}
            access = smartrealm_access.directory()
            username = access.owner(dev_rec)
            if not username:
                return {'ok': False, 'detail': '设备缺少所属账号信息，已拒绝加入组网'}

            def _derived(name):
                if _re.fullmatch(r'[a-z0-9][a-z0-9-]{0,30}', name):
                    return name
                slug = _re.sub(r'[^a-z0-9-]+', '-', name.lower()).strip('-')[:18]
                digest = _hl.sha256(name.encode('utf-8')).hexdigest()[:8]
                return f'u-{slug}-{digest}' if slug else f'u-{digest}'

            ov_text = Path('/opt/smartrealm-miaomiaowu/compose.override.yaml').read_text(encoding='utf-8')
            m_url = _re.search(r'SMARTREALM_MESH_URL:\s*"?([^"\s]+)"?', ov_text)
            m_key = _re.search(r'SMARTREALM_MESH_API_KEY:\s*"?([^"\s]+)"?', ov_text)
            if not m_url or not m_key:
                return {'ok': False, 'detail': 'headscale config missing'}
            base_url = m_url.group(1).rstrip('/')
            api_key = m_key.group(1).strip()

            def _hs(method, path, body=None):
                data = _js.dumps(body).encode('utf-8') if body is not None else None
                headers = {'Authorization': 'Bearer ' + api_key}
                if data is not None:
                    headers['Content-Type'] = 'application/json'
                r = _ur.Request(base_url + path, data=data, headers=headers, method=method)
                with _ur.urlopen(r, timeout=10) as resp:
                    return _js.loads(resp.read().decode('utf-8'))

            users_resp = _hs('GET', '/api/v1/user')
            users = users_resp.get('users') or []
            existing_names = sorted({str(u.get('name') or '').strip() for u in users if str(u.get('name') or '').strip()})
            # 成员名以 Go 主服务固定下来的 mesh_identities 为准，不随改名变化。早先本服务给含大写/中文等的用户名
            # 生成过 u- 开头的成员名，已经在用的继续沿用，避免同一个人的设备分到两个互不可见的成员下。
            legacy = [n for n in map(_derived, [username, *access.former_names(username)]) if n.startswith('u-')]
            owner = next((n for n in legacy if n in existing_names), '') or next(
                (n for n, user in access.mesh.items() if user == username), '') or _derived(username)
            if access.mesh.get(owner, username) != username:
                return {'ok': False, 'detail': '组网成员名已属于其他账号，已拒绝加入组网'}
            created_new = False
            if owner not in existing_names:
                _hs('POST', '/api/v1/user', {'name': owner})
                existing_names = sorted(set(existing_names) | {owner})
                created_new = True
            # Enforce strict per-user Layer-3 isolation in Headscale ACL policy:
            # each user's devices can ONLY see and reach devices owned by the SAME user.
            desired_policy = _js.dumps({
                'acls': [
                    {'action': 'accept', 'src': [u], 'dst': [u + ':*']}
                    for u in existing_names
                ]
            }, indent=2)
            try:
                cur_pol = str((_hs('GET', '/api/v1/policy') or {}).get('policy') or '')
            except Exception:
                cur_pol = ''
            if created_new or ('"*"' in cur_pol) or (f'"{owner}"' not in cur_pol):
                _hs('PUT', '/api/v1/policy', {'policy': desired_policy})

            # Auto-prune stale offline duplicate Headscale nodes for this same device/hostname under the same owner
            try:
                _norm = lambda s: _re.sub(r'[^a-z0-9]+', '', str(s or '').lower())
                want_keys = set()
                for cand in (dev_rec.get('label'), dev_rec.get('computer')):
                    nk = _norm(cand)
                    if nk:
                        want_keys.add(nk)
                if want_keys:
                    nodes_resp = _hs('GET', '/api/v1/node?user=' + owner) or {}
                    for nd in (nodes_resp.get('nodes') or []):
                        if nd.get('online'):
                            continue
                        n_id = str(nd.get('id') or '').strip()
                        n_keys = {_norm(nd.get('name')), _norm(nd.get('givenName'))}
                        if n_id and (want_keys & n_keys):
                            try:
                                _hs('DELETE', '/api/v1/node/' + n_id)
                            except Exception:
                                pass
            except Exception:
                pass

            exp = (_dt.datetime.now(_dt.timezone.utc) + _dt.timedelta(hours=24)).strftime('%Y-%m-%dT%H:%M:%SZ')
            payload = {'user': owner, 'reusable': False, 'ephemeral': False, 'expiration': exp}
            pk = _hs('POST', '/api/v1/preauthkey', payload)
            key_str = (pk.get('preAuthKey') or {}).get('key') or pk.get('key') or ''
            if not key_str:
                return {'ok': False, 'detail': 'empty preauthkey from headscale'}
            return {'ok': True, 'serverUrl': base_url, 'authKey': key_str, 'user': owner}
        except Exception as e:
            return {'ok': False, 'detail': str(e)}

    if op == 'device_revoke':
        try:
            data = smartrealm_devices.revoke_device(req.get('device'), fids, username, is_admin)
            return {'ok': True, 'data': data}
        except Exception as e:
            return {'ok': False, 'detail': str(e)}

    if op == 'sites_status':
        if not username:
            return {'ok': False, 'detail': 'missing username'}
        return {'ok': True, 'data': smartrealm_sites.get_payload(username)}

    if op == 'sites_save':
        if not username:
            return {'ok': False, 'detail': 'missing username'}
        try:
            data = smartrealm_sites.save_sites(username, req.get('sites'))
            return {'ok': True, 'data': data}
        except Exception as e:
            return {'ok': False, 'detail': str(e)}

    if op == 'sites_probe':
        if not username:
            return {'ok': False, 'detail': 'missing username'}
        try:
            data = smartrealm_sites.run_probe(username)
            return {'ok': True, 'data': data}
        except Exception as e:
            return {'ok': False, 'detail': str(e)}

    if op == 'mobile_list':
        try:
            return {'ok': True, 'data': _mobile_list(fids, username, is_admin)}
        except Exception as e:
            return {'ok': False, 'detail': str(e)}

    if op == 'mobile_create':
        try:
            item = _mobile_create(username, req.get('fid'), req.get('label'), req.get('platform'), req.get('clientHint'), fids)
            return {'ok': True, 'data': item}
        except PermissionError as e:
            return {'ok': False, 'status': 403, 'detail': str(e)}
        except Exception as e:
            return {'ok': False, 'status': 400, 'detail': str(e)}

    if op == 'mobile_rename':
        try:
            _mobile_rename(req.get('id'), req.get('label'), fids, username, is_admin)
            return {'ok': True}
        except PermissionError as e:
            return {'ok': False, 'status': 403, 'detail': str(e)}
        except Exception as e:
            return {'ok': False, 'status': 400, 'detail': str(e)}

    if op == 'mobile_pair_create':
        try:
            data = _mobile_pair_create(username, req.get('fid'), req.get('subName'), req.get('shortUrl'), req.get('clientHint'), fids)
            return {'ok': True, 'data': data}
        except PermissionError as e:
            return {'ok': False, 'status': 403, 'detail': str(e)}
        except Exception as e:
            return {'ok': False, 'status': 400, 'detail': str(e)}

    if op == 'mobile_pair_claim':
        try:
            data = _mobile_pair_claim(req.get('code'), req.get('label'), req.get('platform'), req.get('clientHint'), req.get('ua'), req.get('ip'))
            return {'ok': True, 'data': data}
        except PermissionError as e:
            return {'ok': False, 'status': 403, 'detail': str(e)}
        except Exception as e:
            return {'ok': False, 'status': 400, 'detail': str(e)}

    if op == 'mobile_revoke':
        try:
            _mobile_revoke(req.get('id'), fids, username, is_admin)
            return {'ok': True}
        except PermissionError as e:
            return {'ok': False, 'status': 403, 'detail': str(e)}
        except Exception as e:
            return {'ok': False, 'status': 400, 'detail': str(e)}

    if op == 'ops_meta':
        return {'ok': True, 'data': _collect_ops_meta(force=bool(req.get('force')))}

    if op == 'run_backup':
        if not is_admin:
            return {'ok': False, 'detail': '仅管理员可手动触发备份'}
        import subprocess
        try:
            # 交给独立的备份单元执行：notifier 自身的沙箱读不全也写不了备份所需目录。
            proc = subprocess.run(['systemctl', 'start', 'smartrealm-backup.service'], capture_output=True, text=True, timeout=30)
            if proc.returncode != 0:
                return {'ok': False, 'detail': '备份失败，请查看 journalctl -u smartrealm-backup'}
            meta = _collect_ops_meta(force=True)
            return {'ok': True, 'data': meta['backups']}
        except subprocess.TimeoutExpired:
            return {'ok': False, 'detail': '备份仍在后台运行，请稍后刷新查看'}
        except Exception as e:
            return {'ok': False, 'detail': str(e)}

    if op == 'set_blocked_nodes':
        if not is_admin:
            return {'ok': False, 'detail': '仅管理员可屏蔽全局节点'}
        nodes_in = req.get('nodes')
        if not isinstance(nodes_in, list):
            return {'ok': False, 'detail': 'invalid nodes list'}
        try:
            clean = _sync_blocked_to_pool(nodes_in)
            with lock:
                STATE['blockedNodes'] = clean
                save_state(STATE)
            _collect_ops_meta(force=True)
            return {'ok': True, 'data': {'blockedNodes': clean}}
        except Exception as e:
            return {'ok': False, 'detail': str(e)}

    if op == 'vps_billing_get':
        sample_clients = eval_all_alerts().clients
        with lock:
            b = get_vps_billing()
        return {'ok': True, 'data': {'config': b, 'cycle': compute_vps_cycle(b, sample_clients)}}

    if op == 'vps_billing_save':
        if not is_admin:
            return {'ok': False, 'detail': '仅管理员可修改 VPS 账单配置'}
        patch = req.get('billing') or {}
        with lock:
            b = get_vps_billing()
            for fk, lo, hi in (('quotaGb', 1, 100000), ('annualCost', 0, 100000), ('baseUsedGb', 0, 100000)):
                if fk in patch:
                    try: b[fk] = max(lo, min(hi, float(patch[fk])))
                    except Exception: pass
            if 'resetDay' in patch:
                try: b['resetDay'] = max(1, min(28, int(patch['resetDay'])))
                except Exception: pass
            if 'tzOffsetHours' in patch:
                try: b['tzOffsetHours'] = max(-12, min(14, int(patch['tzOffsetHours'])))
                except Exception: pass
            if isinstance(patch.get('currency'), str) and patch['currency'] in ('USD', 'CNY', 'EUR'):
                b['currency'] = patch['currency']
            if isinstance(patch.get('renewalDate'), str):
                b['renewalDate'] = patch['renewalDate'].strip()[:16]
            STATE['vpsBilling'] = b
            save_state(STATE)
        sample_clients = eval_all_alerts().clients
        return {'ok': True, 'data': {'config': b, 'cycle': compute_vps_cycle(b, sample_clients)}}

    if op == 'digest_preview':
        if not username:
            return {'ok': False, 'detail': 'missing username'}
        d_title, d_body = build_weekly_digest(username, is_admin=is_admin, fids=fids)
        return {'ok': True, 'data': {'title': d_title, 'body': d_body}}

    if op == 'digest_send':
        if not username:
            return {'ok': False, 'detail': 'missing username'}
        with lock:
            entry = ensure_user(username, is_admin=is_admin, fids=fids)
            cfg = merge_config(entry['config'], req.get('config') or {})
            shared_tok = STATE.get('sharedWxPusherToken', '')
        d_title, d_body = build_weekly_digest(username, is_admin=is_admin, fids=fids)
        try:
            detail = send_via_channel(cfg, d_title, d_body, shared_tok)
            append_user_log(username, cfg['channel'], 'digest', d_title, True, detail)
            return {'ok': True, 'detail': detail, 'data': {'title': d_title, 'body': d_body}}
        except Exception as e:
            append_user_log(username, cfg['channel'], 'digest', d_title, False, e)
            return {'ok': False, 'detail': str(e)}

    if op == 'status':
        if not username:
            return {'ok': False, 'detail': 'missing username'}
        return {'ok': True, 'data': public_status(username, is_admin=is_admin, fids=fids)}

    if op == 'save':
        if not username:
            return {'ok': False, 'detail': 'missing username'}
        patch = req.get('config') or {}
        webhook = patch.get('webhookUrl')
        if isinstance(webhook, str) and webhook.strip() and webhook.strip() != '__CLEAR__':
            try:
                smartrealm_sites.validate_public_https(webhook)
            except ValueError as e:
                return {'ok': False, 'detail': f'Webhook 地址无效: {e}'}
        with lock:
            entry = ensure_user(username, is_admin=is_admin, fids=fids)
            entry['config'] = merge_config(entry['config'], patch)
            # Admin's WxPusher AppToken also powers shared free personal WeChat push for all users
            if is_admin and isinstance(patch.get('wxpusherAppToken'), str):
                tok = patch['wxpusherAppToken'].strip()
                if tok == '__CLEAR__':
                    STATE['sharedWxPusherToken'] = ''
                elif tok:
                    STATE['sharedWxPusherToken'] = tok[:500]
            save_state(STATE)
        return {'ok': True, 'data': public_status(username, is_admin=is_admin, fids=fids)}

    if op == 'test':
        if not username:
            return {'ok': False, 'detail': 'missing username'}
        with lock:
            entry = ensure_user(username, is_admin=is_admin, fids=fids)
            cfg = merge_config(entry['config'], req.get('config')) if req.get('config') else dict(entry['config'])
            shared_tok = STATE.get('sharedWxPusherToken', '')
            if is_admin and isinstance((req.get('config') or {}).get('wxpusherAppToken'), str):
                maybe = req['config']['wxpusherAppToken'].strip()
                if maybe and maybe != '__CLEAR__':
                    shared_tok = maybe
        scope_label = '管理员（监控全部订阅）' if is_admin else f'个人账户（{username}）'
        title = 'SmartRealm 个人微信测试通知'
        body = '\n'.join([
            f'✅ 你好 **{username}**！SmartRealm 个人微信通知已打通。',
            f'- 订阅范围：{scope_label}',
            f'- 推送通道：{cfg.get("channel")}',
            f'- 发送时间：{fmt_cn()}',
            '- 后续线路异常、出口漂移、预算超额或维护公告将直接推送到你的个人微信。',
        ])
        try:
            detail = send_via_channel(cfg, title, body, shared_tok)
            rec = append_user_log(username, cfg.get('channel'), 'test', title, True, detail)
            return {'ok': True, 'detail': detail, 'record': rec, 'data': public_status(username, is_admin=is_admin, fids=fids)}
        except Exception as e:
            rec = append_user_log(username, cfg.get('channel'), 'test', title, False, str(e))
            return {'ok': False, 'detail': str(e), 'record': rec, 'data': public_status(username, is_admin=is_admin, fids=fids)}

    if op == 'broadcast':
        if not is_admin:
            return {'ok': False, 'detail': '仅管理员可群发通知'}
        title = str(req.get('title') or 'SmartRealm 系统通知').strip()[:60]
        message = str(req.get('message') or '').strip()[:1500]
        if not message:
            return {'ok': False, 'detail': '请输入通知内容'}
        with lock:
            shared_tok = STATE.get('sharedWxPusherToken', '')
            targets = []
            for uname, uentry in STATE['users'].items():
                if uname == '__legacy_admin__':
                    continue
                ucfg = dict(uentry.get('config') or {})
                if not ucfg.get('enabled') or not has_credentials(ucfg, shared_tok):
                    continue
                if not uentry.get('isAdmin') and not ucfg.get('receiveGlobalAlerts', True):
                    continue
                targets.append((uname, ucfg))
        if not targets:
            return {'ok': False, 'detail': '当前没有已启用个人微信推送的订阅成员'}
        sent_ok = 0
        failed = 0
        details = []
        body_md = f'{message}\n\n发送者：管理员 ({username})\n时间：{fmt_cn()}'
        for uname, ucfg in targets:
            try:
                d = send_via_channel(ucfg, title, body_md, shared_tok)
                append_user_log(uname, ucfg['channel'], 'broadcast', title, True, d)
                sent_ok += 1
                details.append(f'{uname}: 成功')
            except Exception as e:
                append_user_log(uname, ucfg['channel'], 'broadcast', title, False, str(e))
                failed += 1
                details.append(f'{uname}: 失败 ({e})')
        return {
            'ok': sent_ok > 0,
            'detail': f'群发完成：成功 {sent_ok} 人，失败 {failed} 人',
            'results': details,
            'data': public_status(username, is_admin=is_admin, fids=fids),
        }

    return {'ok': False, 'detail': 'unknown op'}


def serve_client(conn):
    try:
        conn.settimeout(20)
        chunks = []
        while True:
            b = conn.recv(65536)
            if not b:
                break
            chunks.append(b)
            if sum(len(c) for c in chunks) > 131072:
                break
        raw = b''.join(chunks)
        req = json.loads(raw.decode('utf-8')) if raw else {}
        resp = handle_rpc(req)
    except Exception as e:
        resp = {'ok': False, 'detail': str(e)}
    try:
        conn.sendall(json.dumps(resp, ensure_ascii=False).encode('utf-8'))
    except Exception:
        pass
    finally:
        conn.close()


def main():
    if SOCK_PATH.exists():
        SOCK_PATH.unlink()
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(str(SOCK_PATH))
    import grp
    gid = grp.getgrnam('smartrealm-monitor').gr_gid
    os.chown(SOCK_PATH, 0, gid)
    os.chmod(SOCK_PATH, 0o660)
    srv.listen(32)
    threading.Thread(target=watchdog_loop, daemon=True).start()
    while True:
        conn, _ = srv.accept()
        threading.Thread(target=serve_client, args=(conn,), daemon=True).start()


if __name__ == '__main__':
    main()
