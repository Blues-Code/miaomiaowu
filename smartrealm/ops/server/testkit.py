"""测试沙箱：把真实的服务源码里的系统路径改到临时目录后导入，不碰本机也不需要 root。"""
import importlib.util
import re
import shutil
import sqlite3
import sys
import tempfile
from pathlib import Path
from unittest import TestCase

HERE = Path(__file__).resolve().parent
PATHS = re.compile(r'''(?<=['":])/(?=(?:var/lib|var/backups|etc|opt|srv|run|usr/local|data)/)''')
MODULES = ('smartrealm_access', 'smartrealm_devices', 'smartrealm_sites', 'alert_store', 'agent_releases',
           'security_telemetry', 'operations', 'computer_hw', 'release_publish')
SERVICES = {'overview': 'smartrealm-overview.py', 'notifier': 'smartrealm-notifier.py', 'sampler': 'sampler.py'}

SCHEMA = '''
CREATE TABLE users(username TEXT PRIMARY KEY, role TEXT NOT NULL, max_devices INTEGER);
CREATE TABLE user_subscriptions(username TEXT, subscription_id INTEGER);
CREATE TABLE username_renames(old_username TEXT PRIMARY KEY, new_username TEXT NOT NULL, renamed_at INTEGER NOT NULL);
CREATE TABLE mesh_identities(namespace TEXT PRIMARY KEY, username TEXT, created_at INTEGER NOT NULL);
CREATE TABLE subscribe_files(id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE external_subscriptions(username TEXT, name TEXT, upload INTEGER, download INTEGER, total INTEGER, traffic_mode TEXT);
CREATE TABLE override_scripts(id INTEGER PRIMARY KEY, content TEXT);
CREATE TABLE mobile_devices(id TEXT PRIMARY KEY, owner TEXT, status TEXT, revoked INTEGER, expires_at INTEGER);
INSERT INTO users VALUES('boss','admin',5),('alice','user',5),('Bob','user',5),('bob','user',5);
INSERT INTO user_subscriptions VALUES('alice',1),('Bob',1),('bob',1),('alice',2);
INSERT INTO subscribe_files VALUES(1,'shared'),(2,'solo');
'''


class Sandbox(TestCase):
    def setUp(self):
        # unix 套接字路径有约 100 字符的上限，不能用 macOS 默认的长临时目录。
        self.root = Path(tempfile.mkdtemp(prefix='sr', dir='/tmp')).resolve()
        self.addCleanup(shutil.rmtree, self.root, True)
        for d in ('var/lib/smartrealm-monitor', 'var/lib/smartrealm-notifier', 'var/lib/smartrealm-scores',
                  'opt/smartrealm-miaomiaowu/data', 'etc', 'srv/smartrealm-channel', 'srv/smartrealm-core',
                  'run/smartrealm-follow', 'usr/local/share'):
            (self.root / d).mkdir(parents=True)
        self.lib = self.root / 'lib'
        self.lib.mkdir()
        for name in MODULES:
            self._copy(name + '.py')
        self.traffic = self.root / 'opt/smartrealm-miaomiaowu/data/traffic.db'
        self.sql(SCHEMA)
        saved = {name: sys.modules.pop(name, None) for name in MODULES}
        sys.path.insert(0, str(self.lib))

        def restore():
            sys.path.remove(str(self.lib))
            for name, module in saved.items():
                sys.modules.pop(name, None)
                if module:
                    sys.modules[name] = module
        self.addCleanup(restore)

    def _copy(self, filename):
        text = (HERE / filename).read_text(encoding='utf-8')
        (self.lib / filename).write_text(PATHS.sub(f'{self.root}/', text), encoding='utf-8')
        return self.lib / filename

    def service(self, name):
        path = self._copy(SERVICES[name])
        spec = importlib.util.spec_from_file_location('sandbox_' + name, path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def sql(self, script):
        db = sqlite3.connect(self.traffic)
        db.executescript(script)
        db.close()
