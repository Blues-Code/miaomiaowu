import sys
sys.path.insert(0, "/usr/local/lib")
import smartrealm_sites
import smartrealm_devices
import json
import os
import socket
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone, timedelta
from pathlib import Path

SOCK_PATH = Path('/var/lib/smartrealm-monitor/notify.sock')
SAMPLE_PATH = Path('/var/lib/smartrealm-monitor/sample.json')
STATE_DIR = Path('/var/lib/smartrealm-notifier')
STATE_FILE = STATE_DIR / 'state.json'
TARGET_IP = os.environ.get('SR_TARGET_IP', '203.0.113.10')
CERT_HOSTS = ('sub.example.com', 'www.example.com')
TZ_CN = timezone(timedelta(hours=8))
GB = 2 ** 30

SECRET_FIELDS = (
    'wxpusherAppToken',
    'pushplusToken',
    'serverchanKey',
    'webhookUrl',
    'telegramToken',
)

DEFAULT_USER_CONFIG = {
    'enabled': False,
    'channel': 'wxpusher',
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
_synced_snapshot = {'ts': 0, 'deviceAlerts': {}, 'vendorAlerts': [], 'fidNames': {}}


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
                    migrated['channel'] = 'wxpusher'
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
    ch = cfg.get('channel') or 'wxpusher'
    if ch == 'wxpusher':
        return bool((cfg.get('wxpusherAppToken') or shared_token).strip() and (cfg.get('wxpusherUid') or '').strip())
    if ch == 'pushplus':
        return bool((cfg.get('pushplusToken') or '').strip())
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
                        'channel': ucfg.get('channel') or 'wxpusher',
                        'enabled': bool(ucfg.get('enabled')),
                        'receiveGlobalAlerts': bool(ucfg.get('receiveGlobalAlerts', True)),
                    })
            res['boundUsers'] = bound
        return res


def merge_config(base, patch):
    merged = dict(base)
    if not isinstance(patch, dict):
        return merged
    allowed_channels = {'wxpusher', 'pushplus', 'serverchan', 'webhook', 'telegram'}
    if patch.get('channel') in allowed_channels:
        merged['channel'] = patch['channel']
    for bk in ('enabled', 'notifyRecovery', 'quietEnabled', 'receiveGlobalAlerts'):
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
    ch = cfg.get('channel') or 'wxpusher'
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
        if not url or not url.startswith(('https://', 'http://')):
            raise ValueError('请输入有效的 Webhook URL（https://...）')
        lower = url.lower()
        if 'open.feishu.cn' in lower or 'open.larksuite.com' in lower:
            payload = {'msg_type': 'text', 'content': {'text': f'{title}\n\n{body_md}'}}
        elif 'oapi.dingtalk.com' in lower:
            payload = {'msgtype': 'markdown', 'markdown': {'title': title, 'text': f'### {title}\n\n{body_md}'}}
        elif 'api.day.app' in lower:
            payload = {'title': title, 'body': body_md, 'group': 'SmartRealm'}
        else:
            payload = {'title': title, 'content': body_md, 'source': 'SmartRealm', 'timestamp': now_ts()}
        status, raw = http_json(url, payload)
        if status >= 400:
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


def eval_all_alerts():
    global_issues = []
    per_fid_issues = {}
    ts = now_ts()
    sample_clients = {}
    try:
        data = json.loads(SAMPLE_PATH.read_text(encoding='utf-8'))
        sample_clients = data.get('clients') or {}
        host = data.get('host') or {}
        disk = host.get('disk')
        if isinstance(disk, list) and len(disk) >= 2 and disk[1] > 0 and disk[0] > 0.9 * disk[1]:
            global_issues.append(f'服务器磁盘占用超过 90%（{disk[0]*100/disk[1]:.1f}%）')
        for svc, ok in (host.get('services') or {}).items():
            if not ok:
                label = 'SR' if svc == '妙妙屋' else svc
                global_issues.append(f'{label} · 核心服务状态异常')
        net = data.get('network') or {}
        if not net or ts - int(net.get('time') or 0) > 600:
            global_issues.append('线路与出口探测超过 10 分钟未更新')
        elif not net.get('ip'):
            global_issues.append('服务器固定出口检测失败')
        elif net.get('ip') != TARGET_IP:
            global_issues.append(f"服务器出口异常漂移 · {net.get('ip')}")

        # Per-subscription traffic spike check for ALL connected subscriptions
        for fid, cdata in sample_clients.items():
            fid_s = str(fid)
            fname = _synced_snapshot['fidNames'].get(fid_s) or f'订阅 #{fid_s}'
            today, week, _month = calc_client_totals(cdata, ts)
            started = int(cdata.get('started') or 0)
            if started and ts - started > 7 * 86400 and today > ((week - today) / 6.0) * 3.0 and today > 1.0:
                per_fid_issues.setdefault(fid_s, []).append(
                    f'{fname} · 今日用量 {today:.2f} GiB，超过前六日均值 3 倍'
                )
    except Exception:
        pass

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
            global_issues.append(f'{h} · TLS 证书校验失败')
        elif exp - ts < 14 * 86400:
            days = max(0, (exp - ts) // 86400)
            global_issues.append(f'{h} · TLS 证书剩余不足 14 天（剩 {days} 天）')

    # Merge fresh device & vendor alerts synced from smartrealm-overview.py
    if ts - _synced_snapshot['ts'] <= 900:
        for fid_s, items in (_synced_snapshot.get('deviceAlerts') or {}).items():
            per_fid_issues.setdefault(str(fid_s), []).extend(items)
        global_issues.extend(_synced_snapshot.get('vendorAlerts') or [])

    return list(dict.fromkeys(global_issues)), per_fid_issues, sample_clients


def dispatch_user_alerts(username, issues):
    ts = now_ts()
    with lock:
        entry = STATE['users'].get(username)
        if not entry:
            return
        cfg = dict(entry['config'])
        shared_tok = STATE.get('sharedWxPusherToken', '')
        prev_active = set(entry.get('active') or [])
        cur_active = set(issues)
        cooldown = int(cfg.get('cooldownMinutes', 60)) * 60
        sent = dict(entry.get('sent') or {})
        entry['active'] = sorted(cur_active)
        if not cfg.get('enabled') or not has_credentials(cfg, shared_tok):
            save_state(STATE)
            return

    if in_quiet_hours(cfg):
        return

    to_fire = [x for x in sorted(cur_active) if ts - int(sent.get(x, 0)) >= cooldown]
    recovered = sorted(prev_active - cur_active)
    scope_label = '管理员全局' if entry.get('isAdmin') else f'个人订阅 ({username})'

    if to_fire:
        title = f'SmartRealm 告警 ({len(to_fire)} 项)'
        lines = [f'**范围：{scope_label}**', ''] + [f'- {x}' for x in to_fire] + [
            '',
            f'检测时间：{fmt_cn(ts)}',
            '控制台：https://sub.example.com/',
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
        lines = [f'**范围：{scope_label}**', ''] + [f'- ✅ {x}' for x in recovered] + [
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


def run_cycle():
    ts = now_ts()
    global_issues, per_fid_issues, sample_clients = eval_all_alerts()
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

        my_issues = []
        if is_admin:
            my_issues.extend(global_issues)
            for items in per_fid_issues.values():
                my_issues.extend(items)
        else:
            for fid_s in fids:
                my_issues.extend(per_fid_issues.get(fid_s, []))
            if cfg.get('receiveGlobalAlerts', True):
                my_issues.extend(global_issues)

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
                    my_issues.append(f'{fname} · 近 30 天用量 {month_gb:.2f} GiB 已超过 {budget:g} GiB 预算')

        dispatch_user_alerts(uname, list(dict.fromkeys(my_issues)))


def watchdog_loop():
    time.sleep(10)
    while True:
        try:
            run_cycle()
        except Exception:
            pass
        time.sleep(60)


def handle_rpc(req):
    op = req.get('op')
    username = str(req.get('username') or '').strip()
    is_admin = bool(req.get('isAdmin'))
    fids = req.get('fids')

    if op == 'sync_context':
        with lock:
            _synced_snapshot['ts'] = now_ts()
            if isinstance(req.get('deviceAlerts'), dict):
                _synced_snapshot['deviceAlerts'] = req['deviceAlerts']
            if isinstance(req.get('vendorAlerts'), list):
                _synced_snapshot['vendorAlerts'] = req['vendorAlerts']
            if isinstance(req.get('fidNames'), dict):
                _synced_snapshot['fidNames'].update({str(k): str(v) for k, v in req['fidNames'].items()})
            if username:
                ensure_user(username, is_admin=is_admin, fids=fids)
                save_state(STATE)
        return {'ok': True}

    if op == 'device_list':
        return {'ok': True, 'data': smartrealm_devices.list_devices(fids)}

    if op == 'device_pair':
        try:
            data = smartrealm_devices.create_pair_token(username, req.get('fid'), req.get('label'), fids)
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
            )
            return {'ok': True, 'data': data}
        except PermissionError as e:
            return {'ok': False, 'status': 403, 'detail': str(e)}
        except Exception as e:
            return {'ok': False, 'status': 400, 'detail': str(e)}

    if op == 'device_revoke':
        try:
            data = smartrealm_devices.revoke_device(req.get('device'), fids)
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

    if op == 'status':
        if not username:
            return {'ok': False, 'detail': 'missing username'}
        return {'ok': True, 'data': public_status(username, is_admin=is_admin, fids=fids)}

    if op == 'save':
        if not username:
            return {'ok': False, 'detail': 'missing username'}
        patch = req.get('config') or {}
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
