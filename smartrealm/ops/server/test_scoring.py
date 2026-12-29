"""线路评分、熔断与恢复、切换记录、整条链路探测。"""
import json
import socket
import tempfile
import threading
from pathlib import Path
from unittest import main
from unittest.mock import patch

from testkit import Sandbox


class Clock(Sandbox):
    T = 1800000000

    def setUp(self):
        super().setUp()
        self.ov = self.service('overview')
        self.t = self.T
        p = patch.object(self.ov, 'now', lambda: self.t)
        p.start()
        self.addCleanup(p.stop)

    def series(self, ms):
        """每分钟一次，最后一次是现在。"""
        return [[self.t - 60 * (len(ms) - 1 - i), v] for i, v in enumerate(ms)]


class Ranking(Clock):
    def test_scores(self):
        history = {'fast': self.series([800, 1400] * 5), 'steady': self.series([900] * 10),
                   'down': self.series([400] * 8 + [0, 0]), 'new': self.series([50] * 4)}
        history['fast'][1][1] = 800

        def save():
            return self.ov.ranking('A', list(history), history)
        r = save()
        self.assertGreater(r['fast']['speed'], r['steady']['speed'])
        self.assertGreater(r['steady']['stable'], r['fast']['stable'])
        self.assertGreater(r['steady']['combined'], r['fast']['combined'])
        for name in ('down', 'new'):
            self.assertTrue(r[name]['reason'])
            self.assertNotIn('combined', r[name])
        self.assertFalse(self.ov.ranking('B', list(history), {}))
        history['steady'] = [[self.t + 1, 1]]  # 同一分钟只认第一次，重复测速刷不高分数
        self.assertEqual(save(), r)
        self.t += 86400
        self.assertFalse(self.ov.ranking('A', list(history), {}))

    def test_pause_after_failures_and_recovery(self):
        def rank(ms, dev='A'):
            return self.ov.ranking(dev, ['JMS-A'], {'JMS-A': self.series(ms)})['JMS-A']
        self.assertEqual(rank([500, 0, 0, 0])['until'], self.t + 900)
        self.assertNotIn('until', rank([500] * 5, 'B'))
        self.t += 840
        self.assertIn('until', rank([500, 500]))
        self.t += 60
        self.assertIn('until', rank([501]))
        self.t += 60
        self.assertNotIn('until', rank([501]))  # 暂停结束后连续两次成功才恢复
        with self.ov.ops.session(self.ov.SCORES) as db:
            self.assertEqual([e['kind'] for e in self.ov.ops.view(db, 'A', self.t)['events']], ['recovered', 'open'])
            self.assertFalse(self.ov.ops.view(db, 'B', self.t)['events'])

    def test_switch_history_and_profile(self):
        ops = self.ov.ops
        with ops.session(self.ov.SCORES) as db:
            result = dict(node='JMS-A', ip='1.1.1.1', delay=980)
            ops.record(db, 'A', result, {}, self.t, '')
            ops.record(db, 'A', dict(result, ip=ops.TARGET, node='JMS-B', delay=802), {}, self.t + 1, '')
            seen = ops.view(db, 'A', self.t)
            self.assertEqual(seen['changes'], 1)
            self.assertLessEqual({'verified', 'exit', 'changed'}, {e['kind'] for e in seen['events']})
            ops.update_policy(db, 'A', dict(ops.DEFAULTS, profile='home'), ['JMS-A'], self.t)
        # 换到另一个使用场景后重新累计
        self.assertEqual(self.ov.ranking('A', ['JMS-A'], {'JMS-A': self.series([500])})['JMS-A']['count'], 1)

    def test_vendor_renewal_days(self):
        with self.ov.ops.session(self.ov.SCORES) as db:
            sub = dict(name='JMS', total=1000, download=100, upload=0, traffic_mode='both', url='secret',
                       last_sync_at='2026-12-17T01:00:00Z')
            self.assertNotIn('url', self.ov.ops.vendors(db, [sub])[0])
            later = dict(sub, download=200, last_sync_at='2026-12-18T01:00:00Z')
            self.assertEqual(self.ov.ops.vendors(db, [later])[0]['days'], 8)


class FullPath(Clock):
    def setUp(self):
        super().setUp()
        self.quality = self.service('quality')
        self.target = self.ov.ops.TARGET
        self.source = next(iter(self.ov.TRUSTED_PROXY_IPS), '127.0.0.1')
        self.ov.reports['mac'] = dict(node='JMS-a', routes=['JMS-a'], ip=self.target, received=self.t)

    def step(self, i, job, source=None):
        return json.loads(self.ov.path_control('mac', dict(id=job['id'], kind='pathStep', index=i), source or self.source))

    def finish(self, job):
        self.ov.path_control('mac', dict(id=job['id'], kind='pathFinish', ip=self.target, node='JMS-a', times=[600] * 16), self.source)

    def refused(self, f, *args):
        with self.assertRaises((ValueError, PermissionError)):
            f(*args)

    def test_probe(self):
        ov = self.ov
        self.assertEqual(ov.path_start('mac'), 202)
        self.assertEqual(ov.path_start('mac'), 409)
        job = ov.jobs['mac']
        job['state'] = 'working'
        self.refused(self.step, 0, job, '1.1.1.1')
        for bad in (-1, 16, 'https://bad.invalid'):
            self.refused(self.step, bad, job)
        self.refused(self.finish, job)  # 一步都没测

        address = str(Path(tempfile.mkdtemp(dir=self.root)) / 's')
        with socket.socket(socket.AF_UNIX) as server:
            server.bind(address)
            server.listen()

            def serve():
                for _ in range(16):
                    conn, _ = server.accept()
                    self.quality.path_step(conn, int(conn.recv(16)[5:]))
            worker = threading.Thread(target=serve, daemon=True)
            connect = socket.socket.connect
            with patch.object(socket.socket, 'connect', lambda s, _: connect(s, address)), \
                    patch.object(self.quality, 'fetch', return_value=(b'', [204, 2, 4, 30, 31])) as fetch:
                worker.start()
                self.assertEqual([self.step(i, job)['index'] for i in range(16)], list(range(16)))
                worker.join(5)
            self.assertEqual([c.args[0] for c in fetch.call_args_list], [r[0] for r in self.quality.SITES.values()])
        self.refused(self.step, 0, job)
        self.finish(job)
        self.assertEqual(len(ov.path_runs['mac']['rows']), 16)
        self.refused(self.finish, job)

        log = ov.probe_log('mac')
        self.assertEqual((log['total'], log['automatic']), (1, 0))
        self.assertEqual((log['recent'][0]['state'], log['recent'][0]['targets']), ('done', 16))
        self.assertEqual(ov.probe_log('other')['total'], 0)
        self.assertFalse(ov.path_ready('mac'))
        self.t += 21600
        self.assertTrue(ov.path_ready('mac'))
        ov.reports['mac']['received'] = self.t
        self.assertEqual(ov.path_start('mac', automatic=True), 202)
        self.t += 50
        ov.path_due.clear()
        self.assertFalse(ov.path_ready('mac'))
        self.assertEqual(ov.probe_log('mac')['recent'][0]['state'], 'expired')

    def test_history_keeps_a_week_and_survives_a_restart(self):
        for at, ms, code in ((self.T, 600, 204), (self.T + 21600, 900, 403), (self.T + 8 * 86400, 1200, 0)):
            data = self.ov.path_history('mac', dict(time=at, rows={'Claude': dict(code=code, total=ms)}))
        self.assertEqual(data['rows']['Claude']['week'], dict(count=3, responses=2, ok=1, median=750, p95=900))
        self.ov.path_runs.clear()
        self.assertEqual(self.ov.last_path('mac'), data)


if __name__ == '__main__':
    main()
