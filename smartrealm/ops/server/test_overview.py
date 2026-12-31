"""总览服务：设备归属隔离、networkBest、组网密钥限流、实时连接请求、入站连接上限。"""
import base64
import json
from http.client import HTTPConnection
import socket
import threading
import time
from unittest import main
from unittest.mock import patch

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from testkit import Sandbox

FILES = [{'id': 1, 'filename': 'shared'}]


def ident(n):
    return f'{n:08d}-0000-4000-8000-000000000000'


class Overview(Sandbox):
    def setUp(self):
        super().setUp()
        self.ov = self.service('overview')
        self.keys = {}
        self.registry = {}
        self.add(1, 'alice')
        self.add(2, 'Bob')
        self.add(3, 'bob')
        self.add(4, '')

    def add(self, n, owner, fid='1'):
        key = Ed25519PrivateKey.generate()
        pub = key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
        self.keys[ident(n)] = key
        self.registry[ident(n)] = dict(fid=fid, owner=owner, public=base64.b64encode(pub).decode(), label=f'pc{n}')
        (self.root / 'var/lib/smartrealm-monitor/devices.json').write_text(json.dumps(self.registry))

    def online(self, n, **kw):
        self.ov.reports[ident(n)] = dict(dict(device=ident(n)[:8], time=int(time.time()), received=int(time.time()),
                                              ip='198.51.100.1', node='A', routes=['A', 'B'], delay=50), **kw)

    def send(self, n, source='', **msg):
        raw = json.dumps(dict(msg, device=ident(n), time=int(time.time()))).encode()
        return json.loads(self.ov.control(raw, base64.b64encode(self.keys[ident(n)].sign(raw)), source))

    def who(self, name, admin=False):
        return dict(username=name, is_admin=admin)

    def test_exit_ip_only_from_self_hosted(self):
        # 官方部署没有 SR_EXIT_IP，回执里不能多出这一项；自建留空时要明确下发空串，客户端才会改用自己记的。
        for value in (None, '', '198.51.100.7'):
            with patch.object(self.ov, 'SELF_HOSTED_EXIT', value):
                ack = json.loads(self.ov.access_ack(ident(1), {}))
            self.assertEqual(ack.get('exitIp'), value)
            self.assertEqual('exitIp' in ack, value is not None)

    def test_panel_token_only_from_own_pages(self):
        cookie = {'Cookie': 'a=1; __Host-mmw_session=tok; mmw_session=other'}
        same = dict(cookie, Host='sub.example.com')
        for headers, want in (
            ({'MM-Authorization': 'hdr', 'Sec-Fetch-Site': 'cross-site'}, 'hdr'),
            (dict(cookie, **{'Sec-Fetch-Site': 'same-origin'}), 'tok'),
            (dict(cookie, **{'Sec-Fetch-Site': 'same-site'}), ''),
            (dict(cookie, **{'Sec-Fetch-Site': 'cross-site'}), ''),
            (dict(same, Origin='https://sub.example.com'), 'tok'),
            (dict(same, Origin='https://evil.example.com'), ''),
            (dict(same, Origin='null'), ''),
            ({'Cookie': 'mmw_session=plain'}, 'plain'),
            ({}, ''),
        ):
            with self.subTest(headers=headers):
                self.assertEqual(self.ov.panel_token(headers), want)

    # ---- 归属 ----
    def test_member_only_reaches_own_devices(self):
        for n in (1, 2, 3, 4):
            self.online(n)
        for action in ('startRemote', 'stopRemote'):
            for who in (self.who('alice'), self.who('boss', True)):
                with self.assertRaises(PermissionError):
                    self.ov.enqueue(dict(action=action, device=ident(1)), FILES, who)
        self.assertFalse(self.ov.jobs)
        for n in (2, 3, 4):
            for action in ('startRemote', 'select', 'upgrade', 'refreshSub', 'addGuardDomain'):
                with self.assertRaises(PermissionError):
                    self.ov.enqueue(dict(action=action, device=ident(n), node='A'), FILES, self.who('alice'))
            with self.assertRaises(PermissionError):
                self.ov.save_alias(self.who('alice'), FILES, dict(device=ident(n), alias='x'))
            with self.assertRaises(PermissionError):
                self.ov.issue_web_remote_ticket(self.who('alice'), FILES, dict(device=ident(n)))
        with self.assertRaises(PermissionError):
            self.ov.issue_web_remote_ticket(self.who('boss', True), FILES, dict(device=ident(2)))
        self.assertEqual(self.ov.enqueue(dict(action='migrateCore', device=ident(2)), FILES, self.who('boss', True)), 202)

    def test_web_ticket_is_bound_to_the_browser_key(self):
        self.online(1)
        key = base64.b64encode(bytes(range(32))).decode()
        req = dict(device=ident(1), viewerKey=key)
        with self.assertRaises(self.ov.Reject) as disabled:
            self.ov.issue_web_remote_ticket(self.who('alice'), FILES, req)
        self.assertEqual(disabled.exception.code, 409)
        self.assertFalse(self.ov.jobs)
        msg = dict(computer='my pc', time=self.ov.now(), remoteRunning=True)
        for mode, status in (('trusted', 412), ('unattended', 412), ('off', 409), ('', 409)):
            self.ov.access_info(ident(1), dict(msg, remoteApproval=bool(mode), remoteMode=mode), '')
            with self.assertRaises(self.ov.Reject) as denied:
                self.ov.issue_web_remote_ticket(self.who('alice'), FILES, req)
            self.assertEqual(denied.exception.code, status)
        self.ov.access_info(ident(1), dict(msg, remoteApproval=True, remoteMode='assist'), '')
        self.ov.access_info(ident(1), dict(computer='my pc', time=self.ov.now()+1), '')
        data = self.ov.issue_web_remote_ticket(self.who('alice'), FILES, req)
        with patch.object(self.ov, 'now', return_value=msg['time'] + 181):
            self.assertFalse(self.ov.web_remote_ready(self.ov.load_access_link(ident(1))))
        msg['time'] += 2
        self.ov.access_info(ident(1), msg, '')
        with self.assertRaises(self.ov.Reject):
            self.ov.issue_web_remote_ticket(self.who('alice'), FILES, req)
        t = data['ticket']
        msg = f"sr-web-remote-v2:{ident(1)}:alice:{t['exp']}:{t['nonce']}:{key}".encode()
        self.ov._web_remote_key().public_key().verify(base64.b64decode(t['sig']), msg)
        self.assertEqual((t['viewerKey'], data['hostKey']), (key, self.registry[ident(1)]['public']))
        for bad in (None, '', 'AAAA', 5, key + '\n', key[:-2] + '!='):
            with self.assertRaises(ValueError):
                self.ov.issue_web_remote_ticket(self.who('alice'), FILES, dict(device=ident(1), viewerKey=bad))

    def test_usernames_differing_in_case_are_different_people(self):
        self.assertEqual(set(self.ov.owned_devices(self.who('Bob'), FILES)), {ident(2)})
        self.assertEqual(set(self.ov.owned_devices(self.who('bob'), FILES)), {ident(3)})

    def test_rename_keeps_access(self):
        self.sql("""UPDATE users SET username='carol' WHERE username='alice';
                    UPDATE user_subscriptions SET username='carol' WHERE username='alice';
                    INSERT INTO username_renames VALUES('alice','carol',5)""")
        self.assertEqual(set(self.ov.owned_devices(self.who('carol'), FILES)), {ident(1)})
        self.assertEqual(self.ov.owned_devices(self.who('alice'), FILES), {})

    def test_ownerless_device(self):
        # 订阅 1 有多人：没有归属记录的设备只有管理员能碰；订阅 2 只有 alice 一人，沿用旧行为。
        self.add(5, '', fid='2')
        files = FILES + [{'id': 2, 'filename': 'solo'}]
        self.assertEqual(set(self.ov.owned_devices(self.who('alice'), files)), {ident(1), ident(5)})
        self.assertEqual(len(self.ov.owned_devices(self.who('boss', True), files)), 5)

    def test_admin_does_not_count_as_another_member(self):
        self.add(5, '', fid='2')
        self.sql("INSERT INTO user_subscriptions VALUES('boss',2)")
        files = FILES + [{'id': 2, 'filename': 'solo'}]
        self.assertEqual(set(self.ov.owned_devices(self.who('alice'), files)), {ident(1), ident(5)})

    def test_unreadable_database_denies_members(self):
        self.traffic.write_bytes(b'not a database' * 100)
        self.assertEqual(self.ov.owned_devices(self.who('alice'), FILES), {})
        self.assertEqual(len(self.ov.owned_devices(self.who('boss', True), FILES)), 4)

    def test_panel_hides_other_members_devices(self):
        data = dict(clients={'1': dict(devices=[])}, time=1, network={}, host=dict(services={}), samples=[])
        with patch.object(self.ov, 'cert_info', return_value={}):
            seen = self.ov.visible(data, self.who('alice'), FILES)
        self.assertEqual([d['device'] for d in seen['clients']['1']['devices']], [ident(1)[:8]])

    def test_admin_panel_hides_remote_access_to_other_devices(self):
        self.online(1)
        self.ov.access_info(ident(1), dict(computer='my pc', time=self.ov.now(), remoteRunning=True,
                            remoteApproval=True, remoteMode='assist', remoteUrl='http://localhost:3333'), '')
        for user, admin in [('alice', False), ('boss', True)]:
            data = dict(clients={'1': dict(devices=[])}, time=1, network={}, host=dict(services={}), samples=[])
            with patch.object(self.ov, 'cert_info', return_value={}):
                seen = self.ov.visible(data, self.who(user, admin), FILES)
            row = next(d for d in seen['clients']['1']['devices'] if d['device']==ident(1)[:8])
            self.assertEqual(row['remoteEligible'], not admin)
            self.assertEqual(row['webRemoteReady'], not admin)
            self.assertEqual('remoteUrl' in row['access'], not admin)

    def test_peers_need_the_exact_same_owner(self):
        self.add(6, 'Bob')
        peers = lambda n: {p['deviceId'] for p in self.send(n, kind='peersRemote')['peers']}
        self.assertEqual(peers(2), {ident(2), ident(6)})
        self.assertEqual(peers(3), {ident(3)})
        with self.assertRaises(PermissionError):
            peers(4)
        with self.assertRaises(PermissionError):
            self.send(2, kind='peerStartRemote', targetDevice=ident(6))
        self.assertFalse(self.ov.jobs)
        with self.assertRaises(PermissionError):
            self.send(3, kind='peerStartRemote', targetDevice=ident(2))
        self.assertNotIn(ident(2), self.ov.jobs)

    def test_remote_lease_rechecks_both_ends_without_cached_grants(self):
        self.add(5, '', fid='2')
        self.add(6, 'alice', fid='2')
        lease = lambda n: self.send(1, kind='remoteLease', viewerDevice=ident(n) if n else '')
        self.assertEqual(lease(6), dict(ok=True, allowed=True, viewerKey=self.registry[ident(6)]['public']))
        self.assertTrue(lease(None)['allowed'])
        for n in (2, 5, 7):
            with self.assertRaises(PermissionError):
                lease(n)
        self.sql("DELETE FROM user_subscriptions WHERE subscription_id=2")
        with self.assertRaises(PermissionError):
            lease(6)
        self.assertTrue(lease(None)['allowed'])
        self.sql("UPDATE users SET is_active=0 WHERE username='alice'")
        with self.assertRaises(PermissionError):
            lease(None)
        with self.assertRaises(PermissionError):
            self.send(1, kind='peersRemote')

    def test_admin_only_has_own_devices(self):
        self.add(8, 'boss')
        self.assertTrue(self.send(8, kind='remoteLease', viewerDevice='')['allowed'])
        with self.assertRaises(PermissionError):
            self.send(8, kind='remoteLease', viewerDevice=ident(1))
        self.sql("DELETE FROM subscribe_files WHERE id=1")
        with self.assertRaises(PermissionError):
            self.send(8, kind='remoteLease', viewerDevice='')

    def test_notices_follow_explicit_active_owner_only(self):
        self.sql("""
            ALTER TABLE subscribe_files ADD COLUMN selected_tags TEXT DEFAULT '[]';
            ALTER TABLE subscribe_files ADD COLUMN updated_at TEXT DEFAULT '';
            ALTER TABLE subscribe_files ADD COLUMN filename TEXT DEFAULT '';
            ALTER TABLE override_scripts ADD COLUMN enabled INTEGER DEFAULT 1;
            ALTER TABLE override_scripts ADD COLUMN updated_at TEXT DEFAULT '';
            INSERT INTO notifications(username,category,title,created_at) VALUES
            ('alice','security','alice',100),('boss','security','boss',110),('','announcement','all',90);
        """)
        self.add(8, 'boss', fid='2')
        self.add(9, '', fid='2')
        def titles(n):
            with patch.object(self.ov, 'notify_rpc', return_value={}):
                return [x['title'] for x in json.loads(self.ov.access_ack(ident(n), {}))['notices']]
        self.assertEqual(titles(8), ['boss', 'all'])
        self.assertEqual(titles(9), ['all'])
        self.sql("UPDATE users SET is_active=0 WHERE username='boss'")
        self.assertEqual(titles(8), ['all'])

    def test_remote_lease_revocation_and_failure(self):
        self.add(6, 'alice')
        lease = lambda: self.send(1, kind='remoteLease', viewerDevice=ident(6))
        first = lease()['viewerKey']
        self.add(6, 'alice')
        self.assertNotEqual(first, lease()['viewerKey'])
        (self.root / 'etc/smartrealm-devices.json').write_text(json.dumps(self.registry))
        del self.registry[ident(6)]
        self.add(7, 'alice')
        with self.assertRaises(PermissionError):
            lease()
        self.ov.smartrealm_devices.RUNTIME_REGISTRY.unlink()
        with self.assertRaises(self.ov.Reject) as failure:
            lease()
        self.assertEqual(failure.exception.code, 503)

    # ---- networkBest ----
    def test_network_best_round_trip(self):
        self.online(1, strategy='native')
        self.assertEqual(self.send(1, source='10.0.0.1, 198.51.100.7', kind='networkBest', node='A', ms=42.5), {})
        best = self.ov.network_best('1', '198.51.100.7', self.registry)
        self.assertEqual((best['node'], best['ms']), ('A', 42))
        self.assertEqual(self.ov.network_best('1', '198.51.100.8', self.registry), {})

    def test_network_best_falls_back_to_reported_entry(self):
        self.online(1, strategy='scored')
        with patch.object(self.ov, 'load_access_link', return_value={'source': '198.51.100.7'}):
            self.assertEqual(self.ov.network_best('1', '198.51.100.7', self.registry)['node'], 'A')

    def test_trusted_source(self):
        self.assertTrue(self.ov._is_trusted_source(self.ov.ops.TARGET))
        self.assertFalse(self.ov._is_trusted_source(self.ov.ops.TARGET + ', 198.51.100.7'))

    # ---- 组网密钥 ----
    def test_slow_mesh_key_does_not_block_others(self):
        entered, release = threading.Event(), threading.Event()

        def slow(payload, timeout=0):
            entered.set()
            release.wait(5)
            return dict(ok=True, serverUrl='https://mesh', authKey='k')
        with patch.object(self.ov, 'notify_rpc', slow):
            t = threading.Thread(target=self.send, args=(1,), kwargs=dict(kind='meshKey'))
            t.start()
            self.assertTrue(entered.wait(2))
            began = time.monotonic()
            self.send(2, kind='peersRemote')
            self.assertLess(time.monotonic() - began, 1)
            with self.assertRaises(self.ov.Reject) as second:
                self.send(1, kind='meshKey')
            self.assertEqual(second.exception.code, 429)
            release.set()
            t.join()

    def test_mesh_key_rate_limit(self):
        with patch.object(self.ov, 'notify_rpc', return_value=dict(ok=True, serverUrl='u', authKey='k')) as rpc:
            for _ in range(self.ov.MESH_KEY_LIMIT):
                self.send(1, kind='meshKey')
            with self.assertRaises(self.ov.Reject):
                self.send(1, kind='meshKey')
            self.send(2, kind='meshKey')
        self.assertEqual(rpc.call_count, self.ov.MESH_KEY_LIMIT + 1)

    # ---- 实时连接 ----
    def test_unrequested_connection_reports_are_dropped(self):
        for i in range(5):
            self.send(1, kind='connections', id=f'fake{i}', data={'x': 'y'})
        self.assertEqual(self.ov.conn_waits, {})
        self.online(1)
        got = []
        t = threading.Thread(target=lambda: got.append(self.ov.live_connections(ident(1))))
        t.start()
        job = self.send(1, kind='wait')
        self.assertEqual(job['action'], 'connections')
        self.send(2, kind='connections', id=job['id'], data={'from': 'someone else'})
        self.send(1, kind='connections', id=job['id'], data={'from': 'me'})
        t.join(5)
        self.assertEqual(got, [{'from': 'me'}])
        self.assertEqual(self.ov.conn_waits, {})

    # ---- 定时上报 ----
    def test_monitor_snapshot_names_the_owner(self):
        self.online(1, ip='198.51.100.99')
        report = self.ov.monitor_snapshot()
        self.assertEqual([(a['owner'], a['key']) for a in report['devices']], [('alice', 'device-exit:' + ident(1))])


class Connections(Sandbox):
    def setUp(self):
        super().setUp()
        self.ov = self.service('overview')

    def serve(self):
        srv = self.ov.OverviewServer(('127.0.0.1', 0), self.ov.Handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        return srv.server_address

    def open(self, address, sent=b''):
        s = socket.create_connection(address, timeout=5)
        self.addCleanup(s.close)
        s.sendall(sent)
        return s

    BODY = b'POST /api/smartrealm/overview HTTP/1.1\r\nHost: x\r\nX-SR-Signature: x\r\nContent-Length: 100\r\n%b\r\nabc'

    def test_signed_lease_http_rechecks_after_unpair(self):
        address = self.serve()
        devices = self.ov.smartrealm_devices

        def pair():
            key = Ed25519PrivateKey.generate()
            public = key.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
            token = devices.create_pair_token('alice', 1, '', ['1'])['token']
            device = devices.enroll_device(token, base64.b64encode(public).decode())['device']
            return device, key

        host, key = pair()
        viewer, _ = pair()
        raw = json.dumps(dict(kind='remoteLease', device=host, time=self.ov.now(), viewerDevice=viewer)).encode()

        def lease():
            conn = HTTPConnection(*address, timeout=3)
            try:
                conn.request('POST', '/api/smartrealm/overview', raw,
                             {'X-SR-Control':'1', 'X-SR-Signature':base64.b64encode(key.sign(raw)).decode()})
                res = conn.getresponse()
                return res.status, res.read()
            finally:
                conn.close()

        status, body = lease()
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(body)['allowed'])
        devices.revoke_device(viewer, ['1'], 'alice')
        self.assertEqual(lease()[0], 403)
        devices.RUNTIME_REGISTRY.unlink()
        self.assertEqual(lease()[0], 503)

    def test_stalled_and_dripping_bodies_are_cut_off(self):
        self.ov.BODY_SECONDS = 1
        address = self.serve()
        s = self.open(address, self.BODY % b'')
        began = time.monotonic()
        for _ in range(3):  # 每次都有新数据，单次读取不会超时，只能靠总时限
            time.sleep(0.3)
            s.sendall(b'x')
        self.assertIn(b' 408 ', s.recv(200))
        self.assertLess(time.monotonic() - began, 3)
        self.assertEqual(self.ov.bodies, {})

    def test_idle_connection_times_out(self):
        self.ov.Handler.timeout = 0.5
        self.assertEqual(self.open(self.serve(), b'POST /api').recv(100), b'')

    def test_one_client_cannot_take_every_slot(self):
        self.ov.BODY_PER_CLIENT = 2
        address = self.serve()
        held = [self.open(address, self.BODY % b'X-Forwarded-For: 198.51.100.7\r\n') for _ in range(2)]
        time.sleep(0.3)
        self.assertIn(b' 429 ', self.open(address, self.BODY % b'X-Forwarded-For: 198.51.100.7\r\n').recv(100))
        other = self.open(address, b'POST /nope HTTP/1.1\r\nX-Forwarded-For: 198.51.100.8\r\n\r\n')
        self.assertIn(b' 404 ', other.recv(100))
        self.assertEqual(len(held), 2)

    def test_connection_cap(self):
        self.ov.MAX_CONNECTIONS = 3
        address = self.serve()
        held = [self.open(address) for _ in range(3)]
        time.sleep(0.3)
        self.assertIn(b' 503 ', self.open(address).recv(100))
        held[0].close()
        time.sleep(0.3)
        self.assertIn(b' 404 ', self.open(address, b'POST /nope HTTP/1.1\r\n\r\n').recv(100))

    def test_core_signature_is_served(self):
        core = self.root / 'srv/smartrealm-core'
        (core / 'core-release.txt.sig').write_text('sig\n')
        (core / 'secret').write_text('no')
        address = self.serve()
        self.assertIn(b' 200 ', self.open(address, b'GET /agent/core/core-release.txt.sig HTTP/1.1\r\n\r\n').recv(100))
        self.assertIn(b' 404 ', self.open(address, b'GET /agent/core/secret HTTP/1.1\r\n\r\n').recv(100))


if __name__ == '__main__':
    main()
