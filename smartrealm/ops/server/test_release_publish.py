"""发布助手：校验先于切换，任何一步失败都恢复原有版本。"""
import hashlib
import io
import subprocess
import sys
import tarfile
from unittest import main
from unittest.mock import patch

from testkit import HERE, Sandbox, sign_release


class Publish(Sandbox):
    def setUp(self):
        super().setUp()
        import agent_releases
        import release_publish
        self.releases, self.pub = agent_releases, release_publish
        self.store = self.root / 'srv/smartrealm-releases'
        self.link = self.root / 'srv/smartrealm-agent'
        self.current = self.root / 'srv/smartrealm-channel/current/files'

    def bundle(self, mark, corrupt=False, signed=True):
        files = {name: (name + mark).encode() for name in self.releases.FILES}
        sums = ''.join(f'{hashlib.sha256(d).hexdigest()}  {n}\n' for n, d in files.items())
        if corrupt:
            files['install.sh'] = b'truncated'
        out = io.BytesIO()
        with tarfile.open(fileobj=out, mode='w:gz') as tar:
            files['SHA256SUMS.txt'] = sums.encode()
            if signed:
                files['SHA256SUMS.txt.sig'] = sign_release(files['SHA256SUMS.txt'])
            for name, data in files.items():
                info = tarfile.TarInfo(name)
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
        path = self.root / 'bundle.tgz'
        path.write_bytes(out.getvalue())
        return path

    def publish(self, version, mark, *args, corrupt=False, signed=True):
        with self.bundle(mark, corrupt, signed).open('rb') as fp, patch.object(sys, 'stdin') as stdin:
            stdin.buffer = fp
            self.pub.main([version, *args])

    def live(self):
        served = (self.current / 'install.sh').read_text()
        self.assertEqual((self.link / 'install.sh').read_text(), served)
        return served

    def leftovers(self):
        return [p.name for p in self.store.iterdir() if p.name.startswith('.cand-')]

    def test_publish_and_replace_same_version(self):
        self.publish('v1.0.0', 'a')
        self.assertEqual(self.live(), 'install.sha')
        self.publish('v1.0.0', 'b')
        self.assertEqual(self.live(), 'install.shb')
        self.assertEqual((self.store / '.prev-v1.0.0/install.sh').read_text(), 'install.sha')

    def test_bad_upload_leaves_live_version_alone(self):
        self.publish('v1.0.0', 'a')
        with self.assertRaises(ValueError):
            self.publish('v1.0.0', 'b', corrupt=True)
        self.assertEqual(self.live(), 'install.sha')
        (self.root / 'bundle.tgz').write_bytes(b'broken pipe')
        with (self.root / 'bundle.tgz').open('rb') as fp, self.assertRaises(subprocess.CalledProcessError):
            self.pub.unpack('v1.0.0', fp)
        self.assertEqual(self.live(), 'install.sha')
        self.assertEqual(self.leftovers(), [])

    def test_unsigned_bundle_never_goes_live(self):
        self.publish('v1.0.0', 'a')
        for version in ('v1.0.0', 'v1.1.0'):
            with self.assertRaisesRegex(ValueError, '签名'):
                self.publish(version, 'b', signed=False)
        self.assertEqual(self.live(), 'install.sha')
        self.publish('v1.1.0', 'b', '--stage-only', signed=False)
        with self.assertRaisesRegex(ValueError, '签名'):
            self.releases.manage(dict(username='boss', is_admin=True), dict(
                action='agent_publish', version='v1.1.0', revision=self.releases.state()['revision']))

    def test_failed_activation_restores_old_files(self):
        self.publish('v1.0.0', 'a')
        with patch.object(self.releases, 'inspect', side_effect=ValueError('rejected')), self.assertRaises(ValueError):
            self.publish('v1.0.0', 'b')
        self.assertEqual(self.live(), 'install.sha')
        with patch.object(self.releases, 'manage', side_effect=OSError('disk full')), self.assertRaises(OSError):
            self.publish('v1.1.0', 'b')
        self.assertEqual(self.live(), 'install.sha')
        self.assertFalse((self.store / 'v1.1.0').exists())
        self.assertEqual(self.leftovers(), [])

    def test_live_path_may_be_a_real_directory(self):
        self.link.mkdir()
        (self.link / 'old').write_text('x')
        self.publish('v1.0.0', 'a')
        self.assertTrue(self.link.is_symlink())
        self.assertEqual((self.root / 'srv/smartrealm-agent.prev/old').read_text(), 'x')

    def test_prune_keeps_active_and_previous(self):
        for n in range(4):
            self.publish(f'v1.{n}.0', str(n), '--keep', '1')
        self.assertEqual(sorted(p.name for p in self.store.iterdir()), ['v1.2.0', 'v1.3.0'])

    def test_stage_never_overwrites_or_activates(self):
        self.publish('v1.0.0', 'a')
        self.publish('v1.1.0', 'b', '--stage-only')
        self.assertEqual(self.live(), 'install.sha')
        with self.assertRaises(SystemExit):
            self.publish('v1.1.0', 'c', '--stage-only')
        self.assertEqual((self.store / 'v1.1.0/install.sh').read_text(), 'install.shb')

    def test_rollback_is_what_agents_are_told(self):
        """探针拒绝未经宣布的降级；宣布途径是 latestVersion 与 upgrade 任务的 target，都取自当前发布版本。"""
        self.publish('v1.0.0', 'a')
        self.publish('v1.1.0', 'b')
        self.releases.manage(dict(username='boss', is_admin=True), dict(
            action='agent_rollback', version='v1.0.0', revision=self.releases.state()['revision']))
        ov = self.service('overview')
        with patch.object(ov, 'notify_rpc', return_value={}):
            self.assertIn(b'"latestVersion": "v1.0.0"', ov.access_ack('x', {}))
        ident = 'a' * 36
        ov.reports[ident] = dict(received=ov.now(), routes=['A'])
        with patch.object(ov, 'pick_device', return_value=(ident, {})):
            self.assertEqual(ov.enqueue(dict(action='upgrade', device=ident), [], {}), 202)
        self.assertEqual(ov.jobs[ident]['target'], 'v1.0.0')

    def test_runs_the_way_the_scripts_send_it(self):
        """release-all.sh 用 python3 -c 执行 base64 后的源码，包从标准输入读取。"""
        source = (self.lib / 'release_publish.py').read_text()
        self.assertLess(len((HERE / 'release_publish.py').read_bytes()) * 4 // 3, 100_000)  # 单个命令行参数上限 128 KiB
        with self.bundle('a').open('rb') as fp:
            subprocess.run([sys.executable, '-c', source.replace("(0, '", f"(0, '{self.lib}');sys.path.insert(1, '"), 'v1.0.0',
                            '--actor', 'boss', '--keep', '5'], stdin=fp, check=True, capture_output=True, timeout=30)
        self.assertEqual(self.live(), 'install.sha')


if __name__ == '__main__':
    main()
