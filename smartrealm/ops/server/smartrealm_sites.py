import concurrent.futures
import http.client
import ipaddress
import json
import os
import socket
import ssl
import threading
import time
import urllib.parse
from pathlib import Path

STATE_DIR = Path('/var/lib/smartrealm-notifier')
SITES_FILE = STATE_DIR / 'custom_sites.json'
MAX_SITES = 24

DEFAULT_SITES = [
    {'id': 'chatgpt', 'name': 'ChatGPT', 'url': 'https://chatgpt.com/cdn-cgi/trace', 'cat': 'global_ai', 'enabled': True},
    {'id': 'claude', 'name': 'Claude', 'url': 'https://claude.ai/cdn-cgi/trace', 'cat': 'global_ai', 'enabled': True},
    {'id': 'gemini', 'name': 'Gemini', 'url': 'https://gemini.google.com/', 'cat': 'global_ai', 'enabled': True},
    {'id': 'grok', 'name': 'Grok', 'url': 'https://grok.com/cdn-cgi/trace', 'cat': 'global_ai', 'enabled': True},
    {'id': 'copilot', 'name': 'Copilot', 'url': 'https://copilot.microsoft.com/', 'cat': 'global_ai', 'enabled': True},
    {'id': 'perplexity', 'name': 'Perplexity', 'url': 'https://www.perplexity.ai/cdn-cgi/trace', 'cat': 'global_ai', 'enabled': True},
    {'id': 'mistral', 'name': 'Mistral', 'url': 'https://mistral.ai/cdn-cgi/trace', 'cat': 'global_ai', 'enabled': True},
    {'id': 'deepseek', 'name': 'DeepSeek', 'url': 'https://www.deepseek.com/favicon.ico', 'cat': 'cn_ai', 'enabled': True},
    {'id': 'qwen', 'name': 'Qwen', 'url': 'https://chat.qwen.ai/', 'cat': 'cn_ai', 'enabled': True},
    {'id': 'kimi', 'name': 'Kimi', 'url': 'https://www.kimi.com/', 'cat': 'cn_ai', 'enabled': True},
    {'id': 'doubao', 'name': '豆包', 'url': 'https://www.doubao.com/', 'cat': 'cn_ai', 'enabled': True},
    {'id': 'yiyan', 'name': '文心一言', 'url': 'https://yiyan.baidu.com/', 'cat': 'cn_ai', 'enabled': True},
    {'id': 'chatglm', 'name': '智谱清言', 'url': 'https://chatglm.cn/', 'cat': 'cn_ai', 'enabled': True},
    {'id': 'github', 'name': 'GitHub', 'url': 'https://github.com/', 'cat': 'core', 'enabled': True},
    {'id': 'google', 'name': 'Google', 'url': 'https://www.google.com/generate_204', 'cat': 'core', 'enabled': True},
    {'id': 'smartrealm', 'name': 'SmartRealm', 'url': os.environ.get('SR_SITE_ORIGIN','https://sub.example.com').rstrip('/') + '/', 'cat': 'core', 'enabled': True},
]

ALLOWED_CATS = {'global_ai', 'cn_ai', 'core', 'custom'}
_lock = threading.RLock()


def _load():
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    if SITES_FILE.exists():
        try:
            raw = json.loads(SITES_FILE.read_text(encoding='utf-8'))
            if isinstance(raw, dict) and isinstance(raw.get('users'), dict):
                return raw
        except Exception:
            pass
    return {'users': {}}


def _save(data):
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    tmp = SITES_FILE.with_suffix('.tmp')
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf-8')
    os.chmod(tmp, 0o600)
    tmp.replace(SITES_FILE)


DATA = _load()


CF_TRACE_MIGRATIONS = {
    'https://claude.ai/': 'https://claude.ai/cdn-cgi/trace',
    'https://www.perplexity.ai/': 'https://www.perplexity.ai/cdn-cgi/trace',
    'https://chatgpt.com/': 'https://chatgpt.com/cdn-cgi/trace',
    'https://grok.com/': 'https://grok.com/cdn-cgi/trace',
    'https://chat.mistral.ai/': 'https://mistral.ai/cdn-cgi/trace',
    'https://chat.deepseek.com/': 'https://www.deepseek.com/favicon.ico',
    'https://www.netflix.com/': 'https://assets.nflxext.com/us/ffe/siteui/common/icons/nficon2016.ico',
    'https://www.cursor.com/': 'https://cursor.com/favicon.ico',
}
CLAUDE_RESTRICTED_CC = {'CN', 'HK', 'MO', 'RU', 'BY', 'KP', 'IR', 'SY', 'CU'}

# Stale-while-revalidate: whenever the overview reads a user's site board and the last probe is
# older than AUTO_REFRESH_SEC, kick one background re-probe so cached results (e.g. an old 403)
# never linger for days without a manual click.
AUTO_REFRESH_SEC = 900
_refreshing = set()


def _maybe_auto_refresh(username):
    with _lock:
        entry = DATA['users'].get(username)
        if not entry or username in _refreshing:
            return
        if int(time.time()) - int(entry.get('lastTime') or 0) < AUTO_REFRESH_SEC:
            return
        _refreshing.add(username)

    def work():
        try:
            run_probe(username)
        except Exception:
            pass
        finally:
            with _lock:
                _refreshing.discard(username)

    threading.Thread(target=work, name=f'sites-refresh-{username}', daemon=True).start()


def _ensure_user(username):
    users = DATA['users']
    if username not in users:
        users[username] = {
            'sites': [dict(s) for s in DEFAULT_SITES],
            'results': {},
            'history': {},
            'lastTime': 0,
        }
    else:
        changed = False
        for s in users[username].get('sites') or []:
            next_url = CF_TRACE_MIGRATIONS.get(s.get('url'))
            if next_url:
                s['url'] = next_url
                changed = True
        if changed:
            _save(DATA)
    return users[username]


def is_public_ip(value):
    """是否为可以主动外连的公网地址。v4 映射、6to4、NAT64 等包裹形式能绕回内网，一律按内网处理。"""
    ip = ipaddress.ip_address(value)
    if ip.version == 6 and (
        ip.ipv4_mapped or ip.sixtofour or ip.teredo or ip in ipaddress.ip_network('64:ff9b::/96')
    ):
        return False
    return ip.is_global and not ip.is_multicast


def validate_public_https(raw_url):
    u = urllib.parse.urlparse(raw_url.strip())
    if u.scheme != 'https' or not u.hostname:
        raise ValueError('仅支持 https:// 开头的有效域名地址')
    host = u.hostname.strip().lower()
    if host in ('localhost',) or host.endswith(('.local', '.internal', '.lan')):
        raise ValueError(f'禁止探测本地/内网域名: {host}')
    port = u.port or 443
    if port != 443:
        raise ValueError('仅支持标准 HTTPS 443 端口')
    # Reject raw private/non-global IP literals immediately
    try:
        if not is_public_ip(host):
            raise ValueError('禁止探测内网或保留 IP')
    except ValueError as e:
        if '禁止' in str(e):
            raise
    path = u.path or '/'
    if u.query:
        path = f'{path}?{u.query}'
    return f'https://{host}{path}', host, path


def _resolve_global_ip(host):
    infos = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    for family, socktype, proto, _, sockaddr in infos:
        if is_public_ip(sockaddr[0]):
            return family, socktype, proto, sockaddr
    raise ValueError('目标域名未解析到公网 IP')


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    """连接到事先解析并核验过的公网 IP；证书仍按域名校验。不再二次解析，避免 DNS 重绑定。"""

    def __init__(self, host, target, timeout):
        super().__init__(host, 443, timeout=timeout, context=ssl.create_default_context())
        self._target = target

    def connect(self):
        family, socktype, proto, sockaddr = self._target
        raw = socket.socket(family, socktype, proto)
        try:
            raw.settimeout(self.timeout)
            raw.connect(sockaddr)
            self.sock = self._context.wrap_socket(raw, server_hostname=self.host)
        except BaseException:
            raw.close()
            raise


def post_public_https(url, body, headers, timeout=12):
    """向用户自填的地址发 POST：仅 HTTPS 443、仅公网 IP、不跟随跳转。返回 (状态码, 截断后的正文)。"""
    _, host, path = validate_public_https(url)
    conn = _PinnedHTTPSConnection(host, _resolve_global_ip(host), timeout)
    try:
        conn.request('POST', path, body=body, headers=headers)
        resp = conn.getresponse()
        return resp.status, resp.read(4096).decode('utf-8', errors='replace')
    finally:
        conn.close()


def probe_one(site):
    url = site['url']
    try:
        _, host, path = validate_public_https(url)
        family, socktype, proto, sockaddr = _resolve_global_ip(host)
        t0 = time.monotonic()
        raw_sock = socket.socket(family, socktype, proto)
        raw_sock.settimeout(6.0)
        try:
            raw_sock.connect(sockaddr)
            t_conn = time.monotonic()
            ctx = ssl.create_default_context()
            tls_sock = ctx.wrap_socket(raw_sock, server_hostname=host)
            try:
                t_tls = time.monotonic()
                is_trace = path == '/cdn-cgi/trace'
                use_get = is_trace or path.endswith('.ico') or path.endswith('.png') or path.endswith('.svg')
                method = 'GET' if use_get else 'HEAD'
                req = (
                    f'{method} {path} HTTP/1.1\r\n'
                    f'Host: {host}\r\n'
                    f'User-Agent: Mozilla/5.0 SmartRealm-Probe/1.0\r\n'
                    f'Accept: */*\r\n'
                    f'Connection: close\r\n\r\n'
                ).encode('ascii', errors='ignore')
                tls_sock.sendall(req)
                first = tls_sock.recv(4096 if is_trace else 1024)
                t_ttfb = time.monotonic()
                raw = first
                if is_trace and first and b'loc=' not in first:
                    try:
                        more = tls_sock.recv(4096)
                        if more:
                            raw = first + more
                    except Exception:
                        pass
                code = 0
                if raw:
                    line = raw.split(b'\r\n', 1)[0].decode('latin-1', errors='replace')
                    parts = line.split()
                    if len(parts) >= 2 and parts[1].isdigit():
                        code = int(parts[1])
                if is_trace and code == 200 and host == 'claude.ai':
                    for ln in raw.decode('latin-1', errors='replace').splitlines():
                        if ln.startswith('loc='):
                            if ln[4:].strip().upper() in CLAUDE_RESTRICTED_CC:
                                code = 451
                            break
                t_total = time.monotonic()
                return [
                    'VPS 固定出口',
                    code,
                    int(round((t_conn - t0) * 1000)),
                    int(round((t_tls - t0) * 1000)),
                    int(round((t_ttfb - t0) * 1000)),
                    int(round((t_total - t0) * 1000)),
                ]
            finally:
                try:
                    tls_sock.close()
                except Exception:
                    pass
        finally:
            try:
                raw_sock.close()
            except Exception:
                pass
    except Exception:
        return ['VPS 固定出口', 0, 0, 0, 0, 0]


def get_payload(username):
    _maybe_auto_refresh(username)
    with _lock:
        entry = _ensure_user(username)
        out_results = []
        for s in entry['sites']:
            if not s.get('enabled', True):
                continue
            r = entry['results'].get(s['name'])
            if not r:
                continue
            hist = entry['history'].get(s['name']) or []
            count, ok_cnt = entry.get('totals', {}).get(s['name'], (len(hist), sum(1 for x in hist if x[1])))
            out_results.append({
                'site': s['name'],
                'url': s['url'],
                'cat': s.get('cat', 'custom'),
                'time': r['time'],
                'data': r['data'],
                'ok': ok_cnt,
                'count': count,
            })
        return {
            'sites': entry['sites'],
            'results': out_results,
            'lastTime': entry.get('lastTime', 0),
        }


def save_sites(username, raw_sites):
    if not isinstance(raw_sites, list) or len(raw_sites) == 0 or len(raw_sites) > MAX_SITES:
        raise ValueError(f'站点数量需在 1 ~ {MAX_SITES} 个之间')
    cleaned = []
    seen = set()
    for idx, item in enumerate(raw_sites):
        if not isinstance(item, dict):
            raise ValueError('站点格式错误')
        name = str(item.get('name') or '').strip()[:32]
        if not name:
            raise ValueError('站点名称不能为空')
        if name.lower() in seen:
            raise ValueError(f'站点名称重复: {name}')
        seen.add(name.lower())
        norm_url, _, _ = validate_public_https(str(item.get('url') or ''))
        cat = str(item.get('cat') or 'custom')
        if cat not in ALLOWED_CATS:
            cat = 'custom'
        sid = str(item.get('id') or f'site-{idx}-{int(time.time())}')[:40]
        cleaned.append({
            'id': sid,
            'name': name,
            'url': norm_url,
            'cat': cat,
            'enabled': bool(item.get('enabled', True)),
        })
    with _lock:
        entry = _ensure_user(username)
        entry['sites'] = cleaned
        _save(DATA)
    return get_payload(username)


def run_probe(username):
    with _lock:
        entry = _ensure_user(username)
        targets = [dict(s) for s in entry['sites'] if s.get('enabled', True)]
    if not targets:
        raise ValueError('请至少启用 1 个探测站点')
    ts = int(time.time())
    results_map = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        futs = {pool.submit(probe_one, s): s for s in targets}
        for fut in concurrent.futures.as_completed(futs):
            s = futs[fut]
            try:
                vec = fut.result()
            except Exception:
                vec = ['VPS 固定出口', 0, 0, 0, 0, 0]
            results_map[s['name']] = vec

    with _lock:
        entry = _ensure_user(username)
        for name, vec in results_map.items():
            entry['results'][name] = {'time': ts, 'data': vec}
            hist = entry['history'].get(name) or []
            total = entry.setdefault('totals', {}).setdefault(name, [len(hist), sum(1 for x in hist if x[1])])
            total[0] += 1
            total[1] += int(200 <= vec[1] < 400)
        entry['lastTime'] = ts
        _save(DATA)
    return get_payload(username)
