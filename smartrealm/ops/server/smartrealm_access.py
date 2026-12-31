"""设备归属判定：控制、远程、查看设备明细都以这里的结论为准。

规则（用户名逐字比较，不做大小写折叠）：
  - 管理员可访问全部设备；
  - 有归属记录的设备只允许归属人访问；归属人改名后经 traffic.db 的 username_renames 换算成现用名
    （该表由 Go 主服务维护：右列总是现用名，用过的旧名不会再分配给别人）；
  - 没有归属记录的旧设备/静态设备默认拒绝，仅当订阅恰好只分配给一个普通用户时视为该用户的设备
    （管理员本来就能访问全部设备，不计入人数；与 Go 端 desktopDevicesByUser 一致）。
同一个订阅可以分配给多人，所以“能看到订阅”不等于“能控制挂在该订阅下的设备”。
"""
import sqlite3
import sys
import threading
import time
from contextlib import closing
from pathlib import Path

TRAFFIC_DB = Path('/opt/smartrealm-miaomiaowu/data/traffic.db')
CACHE_SECONDS = 2

_lock = threading.Lock()
_cache = {'at': 0.0, 'value': None}


class Directory:
    """某一时刻的改名表、订阅分配与组网成员名快照。"""

    def __init__(self, renames=None, members=None, mesh=None, readable=True, admins=()):
        self.renames = renames or {}
        self.members = members or {}
        self.mesh = mesh or {}
        self.readable = readable
        self.admins = frozenset(admins)

    def owner(self, entry):
        """返回设备归属人的现用名；无法确定时返回空串（调用方按拒绝处理）。"""
        if not self.readable:
            return ''
        raw = str(entry.get('owner') or '').strip()
        if raw:
            return self.renames.get(raw, raw)
        users = self.members.get(str(entry.get('fid') or ''), ())
        users = [u for u in users if u not in self.admins] or users
        return users[0] if len(users) == 1 else ''

    def allows(self, username, is_admin, entry):
        if is_admin is True:
            return True
        username = str(username or '')
        return bool(username) and self.owner(entry) == username

    def former_names(self, username):
        return [old for old, new in self.renames.items() if new == username and old != username]


def _rows(db, query):
    try:
        return db.execute(query).fetchall()
    except sqlite3.OperationalError as exc:
        if 'no such table' in str(exc):
            return []
        raise


def _load():
    if not TRAFFIC_DB.exists():
        return Directory()
    with closing(sqlite3.connect(f'file:{TRAFFIC_DB}?mode=ro', uri=True, timeout=2)) as db:
        renames = {
            str(old): str(new)
            for old, new in _rows(db, 'SELECT old_username,new_username FROM username_renames')
        }
        members = {}
        for fid, user in _rows(db, 'SELECT DISTINCT subscription_id,username FROM user_subscriptions'):
            members.setdefault(str(fid), []).append(str(user))
        mesh = {
            str(namespace): str(user or '')
            for namespace, user in _rows(db, 'SELECT namespace,username FROM mesh_identities')
        }
        admins = [str(user) for user, in _rows(db, "SELECT username FROM users WHERE role='admin'")]
    return Directory(renames, members, mesh, admins=admins)


def directory():
    """读取归属快照（2 秒缓存）。数据库暂时不可读时沿用上一份；从未读到过则一律拒绝普通用户。"""
    with _lock:
        if _cache['value'] is not None and time.monotonic() - _cache['at'] < CACHE_SECONDS:
            return _cache['value']
        try:
            value = _load()
        except (sqlite3.Error, OSError, ValueError) as exc:
            print(f'traffic.db 不可读，无法核对设备归属: {exc}', file=sys.stderr, flush=True)
            value = _cache['value'] or Directory(readable=False)
        _cache.update(at=time.monotonic(), value=value)
        return value


def reset_cache():
    with _lock:
        _cache.update(at=0.0, value=None)


def remote_owners(registry):
    """远控不继承管理权、单人订阅推断或缓存；每次复核当前有效的账号和订阅分配。"""
    with closing(sqlite3.connect(f'file:{TRAFFIC_DB}?mode=ro', uri=True, timeout=2)) as db:
        db.execute('BEGIN')
        renames = dict(_rows(db, 'SELECT old_username,new_username FROM username_renames'))
        grants = {(user, str(fid)) for user, fid in db.execute("""
            SELECT u.username, f.id FROM users u
            JOIN user_subscriptions s ON s.username=u.username
            JOIN subscribe_files f ON f.id=s.subscription_id
            WHERE u.is_active=1
        """)}
        # 与 Go UserHasAccessToSubscribeFile 一致：管理员有订阅权限，但不能替代设备归属。
        admins = {row[0] for row in db.execute("SELECT username FROM users WHERE role='admin' AND is_active=1")}
        files = {str(row[0]) for row in db.execute("SELECT id FROM subscribe_files")}
    owners = {}
    for ident, entry in registry.items():
        raw = entry.get('owner')
        if not raw or not entry.get('public'):
            continue
        user = renames.get(raw, raw)
        fid = str(entry.get('fid'))
        if (user, fid) in grants or (user in admins and fid in files):
            owners[ident] = user
    return owners
