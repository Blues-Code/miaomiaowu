"""手机凭证改动后的 3X-UI 重载：失败要重试到成功为止，进程重启也不能忘。"""
import json
import sqlite3
import subprocess
from contextlib import closing
from types import SimpleNamespace
from unittest import main
from unittest.mock import patch

from testkit import Sandbox


class Reload(Sandbox):
    def setUp(self):
        super().setUp()
        self.sampler = self.service('sampler')

    def attempt(self, error=None):
        self.sampler._last_reload = None
        with patch.object(self.sampler.subprocess, 'run', side_effect=error) as run:
            self.sampler.reload_xui()
        return run.call_count

    def test_retries_until_the_restart_succeeds(self):
        self.assertEqual(self.attempt(), 0)
        self.sampler.RELOAD_PENDING.touch()
        self.assertEqual(self.attempt(subprocess.TimeoutExpired('docker', 40)), 1)
        self.assertEqual(self.attempt(subprocess.CalledProcessError(1, 'docker')), 1)
        self.sampler = self.service('sampler')  # 本进程重启
        self.assertEqual(self.attempt(), 1)
        self.assertEqual(self.attempt(), 0)

    def test_attempts_are_spaced(self):
        self.sampler.RELOAD_PENDING.touch()
        with patch.object(self.sampler.subprocess, 'run', side_effect=OSError('no docker')) as run:
            self.sampler.reload_xui()
            self.sampler.reload_xui()
        self.assertEqual(run.call_count, 1)


class HotAdd(Sandbox):
    """新增手机不重启；吊销、在线添加失败或已有待重启的改动时仍走重启。"""

    def setUp(self):
        super().setUp()
        self.sampler = self.service('sampler')
        for col in ("label TEXT", "xui_uuid TEXT DEFAULT ''", "xui_email TEXT DEFAULT ''", "xui_last_online INTEGER",
                    "xui_up INTEGER", "xui_down INTEGER"):
            self.sql(f'ALTER TABLE mobile_devices ADD COLUMN {col}')
        source = self.sampler.Path(self.sampler.SOURCE)
        source.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(source)) as db, db:
            db.executescript("""CREATE TABLE inbounds(id INTEGER PRIMARY KEY, settings TEXT, tag TEXT, protocol TEXT);
                CREATE TABLE client_traffics(inbound_id, enable, email, up, down, expiry_time, total, reset, last_online);
                INSERT INTO inbounds VALUES(1,'{"clients":[]}','inbound-443','vless');""")
        self.calls, self.reply = [], 'Added {n} user(s) in total.'

    def docker(self, args, **kw):
        self.calls.append(args)
        if 'cat' in args:
            config = dict(api=dict(tag='api'), inbounds=[dict(tag='api', port=62789), dict(tag='inbound-443', port=443)])
            return SimpleNamespace(stdout=json.dumps(config).encode())
        self.sent = json.loads(kw['input'])['inbounds'][0]
        return SimpleNamespace(stdout=self.reply.format(n=len(self.sent['settings']['clients'])).encode())

    def sync(self):
        with patch.object(self.sampler.subprocess, 'run', side_effect=self.docker):
            self.sampler.sync_mobile_xui(1_800_000_000)
        return self.sampler.RELOAD_PENDING.exists()

    def phone(self, ident):
        self.sql(f"INSERT INTO mobile_devices(id,owner,status,revoked,label) VALUES('{ident}','alice','active',0,'x')")

    def test_new_phone_does_not_restart(self):
        self.phone('m-1')
        self.phone('m-2')
        self.assertFalse(self.sync())
        self.assertEqual(self.sent['tag'], 'inbound-443')
        self.assertEqual({c['email'] for c in self.sent['settings']['clients']}, {'mob-1', 'mob-2'})
        self.assertEqual(self.calls[-1][-1], '62789')
        self.calls.clear()
        self.assertFalse(self.sync())
        self.assertEqual(self.calls, [])

    def test_failure_falls_back_to_restart(self):
        self.reply = 'rpc error: handler not found\nAdded 0 user(s) in total.'
        self.phone('m-1')
        self.assertTrue(self.sync())

    def test_revocation_and_earlier_changes_still_restart(self):
        self.phone('m-1')
        self.sync()
        self.calls.clear()
        self.sql("UPDATE mobile_devices SET revoked=1")
        self.phone('m-2')
        self.assertTrue(self.sync())
        self.phone('m-3')
        self.assertTrue(self.sync())
        self.assertEqual(self.calls, [])


if __name__ == '__main__':
    main()
