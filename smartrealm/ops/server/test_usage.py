"""探测参数写入订阅脚本：用 node 真正执行渲染结果，并与 notifier 的屏蔽名单改写交错。"""
import json
import shutil
import sqlite3
import subprocess
from contextlib import closing
from pathlib import Path
from unittest import TestCase, main, skipUnless
from unittest.mock import patch

import usage
from testkit import HERE, Sandbox

POOL = HERE / 'pool.js'
CHECK = """
const out = main({proxies: [
  {name: 'SmartRealm-x-' + USER, type: 'vless', network: 'ws', port: 443, server: '192.0.2.10', tls: true, uuid: 'sample', 'ws-opts': {}},
  {name: 'JMS-a', type: 'ss', server: 'a.test', port: 80}, {name: 'JMS-b', type: 'ss', server: 'b.test', port: 80}]});
const g = out['proxy-groups'][0];
console.log(JSON.stringify({timing: [g.interval, g.timeout, g.tolerance], names: out.proxies.map(p => p.name)}));
"""


def run(script, user):
    done = subprocess.run(['node'], input=f'const USER={json.dumps(user)};\n{script}\n{CHECK}', text=True,
                          capture_output=True, check=True, timeout=20)
    return json.loads(done.stdout)


def database(content):
    db = sqlite3.connect(':memory:')
    db.execute('CREATE TABLE override_scripts(id,username,content,enabled,hook,updated_at)')
    db.executemany("INSERT INTO override_scripts VALUES(?,?,?,1,'post_fetch',NULL)", [(i, u, content) for i, u in usage.OWNERS])
    return db


def stored(db):
    (text,), = db.execute('SELECT DISTINCT content FROM override_scripts').fetchall()
    return text


class Render(TestCase):
    def test_missing_anchor_is_an_error(self):
        base = POOL.read_text(encoding='utf-8')
        for broken in (base.replace('var paths=', 'let paths='), base.replace('tolerance:200', 'tolerance:201')):
            with self.assertRaises(ValueError):
                usage.render(broken, {'a': [90, 6, 50]})

    def test_default_policy(self):
        self.assertEqual(usage.policy('Mihomo · 固定出口 192.0.2.10 · 动态全量择快 · 60 秒探测 / 5 秒超时'), usage.DEFAULT)
        self.assertEqual(usage.policy('Mihomo · 固定出口 192.0.2.10 · 动态全量择快 · 90 秒探测 / 6 秒超时 · 容差 50 ms\nnote'), [90, 6, 50])
        self.assertFalse(usage.policy('Mihomo · 固定出口 192.0.2.10 · 动态全量择快 · 1 秒探测 / 6 秒超时'))

    def test_edited_script_is_left_alone(self):
        text = POOL.read_text(encoding='utf-8') + '\n// edited'
        db = database(text)
        with patch.object(usage, 'BASE', POOL):
            self.assertFalse(usage.update_policy(db, {'a': [90, 6, 50]}))
        self.assertEqual(stored(db), text)


@skipUnless(shutil.which('node'), '需要 node')
class Execute(Sandbox):
    def setUp(self):
        super().setUp()
        self.pool = self.root / 'opt/smartrealm-miaomiaowu/pool.js'
        self.pool.write_text(POOL.read_text(encoding='utf-8'), encoding='utf-8')
        self.nt = self.service('notifier')
        p = patch.object(usage, 'BASE', Path(self.pool))
        p.start()
        self.addCleanup(p.stop)

    def block(self, content, *names):
        """notifier 改写一行脚本，返回改写后的内容。"""
        self.sql('DELETE FROM override_scripts')
        db = sqlite3.connect(self.traffic)
        with db:
            db.execute('INSERT INTO override_scripts VALUES(1,?)', (content,))
        self.nt._sync_blocked_to_pool(list(names))
        text, = db.execute('SELECT content FROM override_scripts').fetchone()
        db.close()
        return text

    def assert_result(self, script, blocked):
        alice, other = run(script, 'alice'), run(script, 'dave')
        self.assertEqual(alice['timing'], [90, 6000, 50])
        self.assertEqual(other['timing'], [60, 5000, 200])
        self.assertEqual(any('JMS-a' in n for n in alice['names']), not blocked)
        self.assertTrue(any('JMS-b' in n for n in alice['names']))

    def test_policy_then_blocklist_and_back(self):
        db = database(self.pool.read_text(encoding='utf-8'))
        self.assertTrue(usage.update_policy(db, {'alice': [90, 6, 50]}))
        self.assert_result(stored(db), blocked=False)
        db = database(self.block(stored(db), 'JMS-a'))
        self.assert_result(stored(db), blocked=True)
        # 下一分钟的同步仍认得出脚本，且不丢屏蔽名单。
        self.assertTrue(usage.update_policy(db, {'alice': [90, 6, 50]}))
        self.assert_result(stored(db), blocked=True)
        db = database(self.block(stored(db)))
        self.assert_result(stored(db), blocked=False)

    def test_blocklist_then_policy(self):
        db = database(self.block(self.pool.read_text(encoding='utf-8'), 'JMS-a', 'odd}name'))
        self.assertTrue(usage.update_policy(db, {'alice': [90, 6, 50]}))
        self.assert_result(stored(db), blocked=True)

    def test_heals_scripts_broken_by_the_old_version(self):
        broken = self.pool.read_text(encoding='utf-8')
        for a, b in usage.FIELDS:
            broken = broken.replace(a, b)
        with self.assertRaises(subprocess.CalledProcessError):
            run(broken, 'alice')
        db = database(broken)
        self.assertTrue(usage.update_policy(db, {'alice': [90, 6, 50]}))
        self.assert_result(stored(db), blocked=False)


class Bindings(Sandbox):
    def test_found_by_file_name(self):
        source, dest = self.root / 'xui.db', self.root / 'panel.db'
        with closing(sqlite3.connect(dest)) as db, db:
            db.execute('CREATE TABLE subscribe_files(id INTEGER, filename TEXT)')
            db.executemany('INSERT INTO subscribe_files VALUES(?,?)', [(1, 'smartrealm-alice.yaml'), (6, 'smartrealm-gu.yaml'), (7, 'other.yaml')])
        with closing(sqlite3.connect(source)) as db, db:
            db.execute('CREATE TABLE clients(id INTEGER, email TEXT)')
            db.execute('CREATE TABLE client_traffics(inbound_id INTEGER, email TEXT)')
            for cid, email in ((3, 'Alice'), (7, 'gu'), (8, 'nofile'), (9, 'mob-1')):
                db.execute('INSERT INTO clients VALUES(?,?)', (cid, email))
                db.execute('INSERT INTO client_traffics VALUES(1,?)', (email,))
        self.assertEqual(usage.discover_bindings(str(source), str(dest)), [(1, 3, 'Alice'), (6, 7, 'gu')])


if __name__ == '__main__':
    main()
