"""告警服务：设备配对归属、告警来源计时、状态持久化、Webhook 出站限制、节点屏蔽、组网成员名。"""
import base64
import io
import json
import sqlite3
import ssl
import time
from contextlib import closing
from unittest import main
from unittest.mock import MagicMock, patch

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from testkit import HERE, Sandbox


def public_key():
    return base64.b64encode(Ed25519PrivateKey.generate().public_key().public_bytes(
        serialization.Encoding.Raw, serialization.PublicFormat.Raw)).decode()


class Notifier(Sandbox):
    def setUp(self):
        super().setUp()
        self.pool = self.root / 'opt/smartrealm-miaomiaowu/pool.js'
        self.pool.write_text((HERE / 'pool.js').read_text(encoding='utf-8'), encoding='utf-8')
        self.nt = self.service('notifier')
        self.nt._cert_cache['ts'] = time.time()

    def rpc(self, op, user='alice', admin=False, **kw):
        kw.setdefault('fids', ['1'])
        return self.nt.handle_rpc(dict(kw, op=op, username=user, isAdmin=admin))

    def enroll(self, user='alice', machine='m1', fid='1', **kw):
        pair = self.rpc('device_pair', user, fid=fid, fids=[fid], **kw)
        self.assertTrue(pair['ok'], pair)
        return self.rpc('device_enroll', '', token=pair['data']['token'], public=public_key(), machineId=machine,
                        hostname='pc-' + machine, os='linux', osUser='u')


class Pairing(Notifier):
    def registry(self):
        return json.loads((self.root / 'var/lib/smartrealm-monitor/devices.json').read_text())

    def test_console_registry_tracks_key_rotation_and_revocation(self):
        path = self.root / 'run/smartrealm-follow/devices.json'
        ident = self.enroll()['data']['device']
        entry = json.loads(path.read_text())[ident]
        self.assertEqual(entry['owner'], 'alice')
        self.assertEqual(entry['public'], self.registry()[ident]['public'])
        self.assertNotIn('machineId', entry)
        self.assertEqual(self.enroll()['data']['device'], ident)
        rotated = json.loads(path.read_text())[ident]['public']
        self.assertNotEqual(rotated, entry['public'])
        self.assertEqual(rotated, self.registry()[ident]['public'])
        self.assertTrue(self.rpc('device_revoke', device=ident[:8])['ok'])
        self.assertNotIn(ident, json.loads(path.read_text()))

    def test_binding_notices_target_owner_not_admin(self):
        ident = self.enroll(user='boss', admin=True, owner='alice')['data']['device']
        self.assertTrue(self.rpc('device_revoke', user='boss', admin=True, device=ident)['ok'])
        with closing(sqlite3.connect(self.traffic)) as db:
            rows = db.execute("SELECT username,title FROM notifications WHERE category='security' ORDER BY id").fetchall()
        self.assertEqual(rows, [('alice', '设备已配对'), ('alice', '设备已解绑')])

    def test_reenrol_reuses_only_own_slot(self):
        first = self.enroll('alice')['data']['device']
        key = self.registry()[first]['public']
        # 同订阅的另一位成员冒用同一 machineId，不得顶掉 alice 的设备密钥。
        other = self.enroll('Bob')['data']['device']
        self.assertNotEqual(first, other)
        self.assertEqual(self.registry()[first]['public'], key)
        self.assertEqual(self.enroll('alice')['data']['device'], first)
        self.assertEqual({e['owner'] for e in self.registry().values()}, {'alice', 'Bob'})

    def test_rename_between_pairing_and_enrolment(self):
        token = self.rpc('device_pair', fid='1')['data']['token']
        self.sql("INSERT INTO username_renames VALUES('alice','carol',5)")
        self.nt.smartrealm_access.reset_cache()
        ident = self.rpc('device_enroll', '', token=token, public=public_key())['data']['device']
        self.assertEqual(self.registry()[ident]['owner'], 'carol')

    def test_list_and_revoke_are_limited_to_the_owner(self):
        ident = self.enroll('alice')['data']['device']
        self.assertEqual(self.rpc('device_list', 'Bob')['data']['devices'], [])
        self.assertFalse(self.rpc('device_revoke', 'Bob', device=ident[:8])['ok'])
        self.assertEqual(len(self.rpc('device_list', 'alice')['data']['devices']), 1)
        self.assertEqual(len(self.rpc('device_list', 'boss', True)['data']['devices']), 1)
        self.assertTrue(self.rpc('device_revoke', 'alice', device=ident[:8])['ok'])

    def test_admin_pairs_on_behalf_of_a_member(self):
        self.assertFalse(self.rpc('device_pair', 'alice', fid='1', owner='Bob')['ok'])
        self.assertFalse(self.rpc('device_pair', 'boss', True, fid='2', fids=['2'], owner='Bob')['ok'])
        ident = self.enroll('boss', admin=True, owner='alice')['data']['device']
        self.assertEqual(self.registry()[ident]['owner'], 'alice')

    def test_device_quota(self):
        self.sql("UPDATE users SET max_devices=2 WHERE username='alice'")
        for n in range(2):
            self.assertTrue(self.enroll('alice', f'm{n}')['ok'])
        self.assertIn('上限', self.rpc('device_pair', fid='1')['detail'])
        self.assertTrue(self.rpc('device_pair', 'Bob', fid='1')['ok'])

    def test_metadata_sync_works(self):
        ident = self.enroll()['data']['device']
        self.assertTrue(self.rpc('device_sync', '', device=ident, model='X1')['ok'])
        self.assertEqual(self.registry()[ident]['model'], 'X1')

    def test_set_owner(self):
        ident = self.enroll('boss', admin=True)['data']['device']
        self.assertEqual(self.rpc('device_list', 'alice')['data']['devices'], [])
        self.assertEqual(self.nt.smartrealm_devices.main(['', 'set-owner', ident, 'alice']), 0)
        self.assertEqual(len(self.rpc('device_list', 'alice')['data']['devices']), 1)


class MeshName(Notifier):
    def join(self, owner, existing=()):
        """返回 Headscale 收到的成员名；被拒绝时返回错误说明。"""
        (self.root / 'opt/smartrealm-miaomiaowu/compose.override.yaml').write_text(
            'SMARTREALM_MESH_URL: "http://mesh"\nSMARTREALM_MESH_API_KEY: "k"\n')
        (self.root / 'var/lib/smartrealm-monitor/devices.json').write_text(json.dumps({'d1': dict(fid='1', owner=owner)}))
        self.nt.smartrealm_access.reset_cache()
        users = [dict(id=str(i), name=n) for i, n in enumerate(existing)]

        def urlopen(req, timeout=0):
            if req.get_method() == 'GET':
                reply = dict(users=users)
            else:
                body = json.loads(req.data)
                if body.get('name'):
                    users.append(dict(id=str(len(users)), name=body['name']))
                    reply = dict(user=users[-1])
                elif 'policy' in body:
                    reply = {}
                else:
                    used.append(next(u['name'] for u in users if str(body['user']) in (u['id'], u['name'])))
                    reply = dict(preAuthKey=dict(key='secret'))
            return io.BytesIO(json.dumps(reply).encode())
        used = []
        with patch('urllib.request.urlopen', urlopen):
            res = self.nt.handle_rpc(dict(op='mesh_authkey', device='d1'))
        return used[0] if res['ok'] else res['detail']

    def test_follows_the_name_fixed_by_the_go_server(self):
        self.sql("INSERT INTO mesh_identities VALUES('alice','carol',1); INSERT INTO username_renames VALUES('alice','carol',1)")
        self.assertEqual(self.join('alice'), 'alice')
        self.assertEqual(self.join('carol'), 'alice')

    def test_keeps_the_member_already_in_use(self):
        self.sql("INSERT INTO mesh_identities VALUES('bob-1','Bob',1)")
        legacy = 'u-bob-cd9fb1e1'
        self.assertEqual(self.join('Bob', [legacy]), legacy)
        self.assertEqual(self.join('Bob'), 'bob-1')

    def test_never_joins_somebody_elses_name(self):
        self.sql("INSERT INTO mesh_identities VALUES('alice','carol',1),('dave',NULL,1)")
        self.assertIn('其他账号', self.join('alice'))
        self.assertIn('其他账号', self.join('dave'))

    def test_works_without_the_table(self):
        self.sql('DROP TABLE mesh_identities')
        self.assertEqual(self.join('alice'), 'alice')


class AlertRules(Notifier):
    def setUp(self):
        super().setUp()
        self.nt.STARTED = 0
        self.sent = []
        self.enter(patch.object(self.nt, 'send_via_channel',
                                                  lambda cfg, title, body, tok='': self.sent.append((title, body))))
        for user, admin in (('boss', True), ('alice', False), ('Bob', False)):
            entry = self.nt.ensure_user(user, admin, ['1'])
            entry['config'].update(enabled=True, channel='serverchan', serverchanKey='k', cooldownMinutes=60,
                                   receiveGlobalAlerts=admin)
        self.sample()

    def enter(self, cm):  # 等价于 3.11 才有的 enterContext
        cm.__enter__()
        self.addCleanup(cm.__exit__, None, None, None)

    def sample(self, age=0, **kw):
        t = int(time.time()) - age
        net = dict(dict(time=t, ip=self.nt.TARGET_IP, lines=[]), **kw)
        (self.root / 'var/lib/smartrealm-monitor/sample.json').write_text(
            json.dumps(dict(time=t, host=dict(disk=[1, 10], services={}), clients={}, network=net)))

    def report(self, *devices):
        self.rpc('monitor_report', '', devices=list(devices))

    BREAK = dict(fid='1', owner='alice', key='device-exit:1', text='pc · 出口漂移')

    def cycle(self):
        self.sent.clear()
        self.nt.run_cycle()
        return [f'{title}\n{body}' for title, body in self.sent]

    def test_device_alert_reaches_owner_and_admin_only(self):
        self.report(self.BREAK)
        out = self.cycle()
        self.assertEqual(len(out), 2)
        self.assertTrue(all('出口漂移' in x for x in out))
        self.assertFalse(any('Bob' in x for x in out))
        self.assertEqual(self.cycle(), [])

    def test_stale_source_holds_alerts_instead_of_recovering(self):
        self.report(self.BREAK)
        self.cycle()
        self.nt._monitor['ts'] -= self.nt.SOURCE_STALE + 1
        out = self.cycle()
        self.assertEqual(len(out), 1)  # 管理员收到“上报中断”，没有人收到“已恢复”
        self.assertIn('设备状态上报已中断', out[0])
        self.assertNotIn('恢复', out[0].split('\n')[0])
        self.report()
        self.assertEqual(sum('已恢复' in x for x in self.cycle()), 2)

    def test_dead_sampler_is_reported(self):
        self.report()
        self.sample(age=1000)
        self.assertTrue(any('采样数据已停止更新' in x for x in self.cycle()))

    def test_vendor_quota_needs_no_panel(self):
        self.report()
        self.sql("INSERT INTO external_subscriptions VALUES('boss','AirA',95,0,100,'both'),('alice','AirB',95,0,100,'both')")
        out = self.cycle()
        self.assertEqual(len(out), 1)
        self.assertIn('AirA', out[0])
        self.assertNotIn('AirB', out[0])

    def test_changing_numbers_do_not_repeat_the_alert(self):
        self.report(self.BREAK)
        self.cycle()
        self.report(dict(self.BREAK, text='pc · 出口漂移 2'))
        self.assertEqual(self.cycle(), [])


class Persistence(Notifier):
    def test_blocklist_and_billing_survive_restart(self):
        self.assertTrue(self.rpc('set_blocked_nodes', 'boss', True, nodes=['JMS-a', 'odd}name'])['ok'])
        self.assertTrue(self.rpc('vps_billing_save', 'boss', True, billing=dict(quotaGb=777))['ok'])
        again = self.service('notifier')
        self.assertEqual(again.STATE['blockedNodes'], ['JMS-a', 'odd}name'])
        self.assertEqual(again.get_vps_billing()['quotaGb'], 777)

    def test_first_start_recovers_blocklist_from_pool(self):
        self.nt._sync_blocked_to_pool(['JMS-a'])
        with closing(sqlite3.connect(self.root / 'var/lib/smartrealm-notifier/notifications.sqlite')) as db, db:
            db.execute('DROP TABLE extra_state')  # 旧版本留下的库
        self.assertEqual(self.service('notifier').STATE['blockedNodes'], ['JMS-a'])

    def test_blocklist_failure_is_reported(self):
        self.sql("INSERT INTO override_scripts VALUES(1,'var paths=[],seen={};')")
        with patch.object(self.nt, 'POOL_FILE') as pool:
            pool.exists.return_value = True
            pool.read_text.return_value = 'var paths=[],seen={};'
            pool.write_text.side_effect = OSError(30, 'Read-only file system')
            res = self.rpc('set_blocked_nodes', 'boss', True, nodes=['JMS-a'])
        self.assertFalse(res['ok'])
        self.assertNotIn('JMS-a', self.nt.STATE.get('blockedNodes') or [])


class Webhook(Notifier):
    def post(self, url, address='93.184.216.34', reply=b'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'):
        """替换 DNS、TCP 与 TLS，返回 (真正连接的地址, 状态码)。"""
        sites = self.nt.smartrealm_sites
        raw = MagicMock()
        tls = MagicMock()
        tls.makefile.return_value = io.BytesIO(reply)
        lookups = [[(2, 1, 6, '', (address, 443))], [(2, 1, 6, '', ('127.0.0.1', 443))]]
        with patch.object(sites.socket, 'getaddrinfo', side_effect=lambda *a, **k: lookups.pop(0)), \
                patch.object(sites.socket, 'socket', return_value=raw), \
                patch.object(ssl.SSLContext, 'wrap_socket', return_value=tls) as wrap:
            status, _ = sites.post_public_https(url, b'{}', {'Content-Type': 'application/json'})
        self.assertEqual(wrap.call_args.kwargs['server_hostname'], 'hook.example')
        self.assertEqual(raw.connect.call_count, 1)
        return raw.connect.call_args[0][0], status

    def test_connects_to_the_checked_address_only(self):
        # 第二次解析会得到 127.0.0.1（DNS 重绑定）；必须沿用第一次核验过的地址。
        self.assertEqual(self.post('https://hook.example/x'), (('93.184.216.34', 443), 200))

    def test_private_targets_are_refused(self):
        for address in ('127.0.0.1', '10.0.0.5', '169.254.169.254', '100.64.0.1', '::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1'):
            with self.subTest(address), self.assertRaises(ValueError):
                self.post('https://hook.example/', address)
        for url in ('http://hook.example/', 'https://hook.example:8443/', 'https://127.0.0.1/', 'file:///etc/passwd'):
            with self.subTest(url), self.assertRaises(ValueError):
                self.post(url)

    def test_redirects_are_not_followed(self):
        reply = b'HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1/\r\nContent-Length: 0\r\n\r\n'
        self.assertEqual(self.post('https://hook.example/', reply=reply), (('93.184.216.34', 443), 302))

    def test_channel_uses_the_guard(self):
        with self.assertRaises(ValueError):
            self.nt.send_via_channel(dict(channel='webhook', webhookUrl='http://127.0.0.1:18881/'), 't', 'b')
        res = self.rpc('save', config=dict(channel='webhook', webhookUrl='http://127.0.0.1/'))
        self.assertFalse(res['ok'])


if __name__ == '__main__':
    main()
