"""Offline channel tests. No deploy, credentials, or running agent required."""
from pathlib import Path
from unittest import TestCase, main
from unittest.mock import patch
import tempfile
import hashlib
import agent_releases as releases
from testkit import RELEASE_PUB, sign_release


class ChannelTest(TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        paths = patch.multiple(releases, CHANNEL=root/'channel', STORE=root/'packages',
                               DATABASE=root/'state.sqlite', RELEASE_PUB=RELEASE_PUB)
        paths.start()
        self.addCleanup(paths.stop)
        releases.CHANNEL.mkdir()
        for version in ['v0.2.3', 'v0.3.0']:
            folder = releases.STORE/version
            folder.mkdir(parents=True)
            sums = []
            for name in releases.FILES:
                content = (name + version).encode()
                (folder/name).write_bytes(content)
                sums.append(hashlib.sha256(content).hexdigest()+'  '+name)
            (folder/'SHA256SUMS.txt').write_text('\n'.join(sums))
            (folder/'SHA256SUMS.txt.sig').write_bytes(sign_release('\n'.join(sums).encode()))
        self.admin = dict(username='test', is_admin=True)

    def apply(self, action, **kw):
        kw.setdefault('revision', releases.state()['revision'])
        return releases.manage(self.admin, dict(action='agent_'+action, **kw))

    def test_switch_and_restore(self):
        self.apply('publish', version='v0.2.3')
        config = dict(interval=120, proxy=10808, controller=10814)
        self.apply('settings', settings=config)
        current = releases.CHANNEL/'current/files'
        self.apply('publish', version='v0.3.0')
        self.assertEqual(current.resolve().name, 'v0.3.0')
        self.apply('rollback', version='v0.2.3')
        self.assertEqual(current.resolve().name, 'v0.2.3')
        self.assertEqual(releases.state()['settings'], config)
        self.assertEqual(len(releases.state()['events']), 4)

    def test_refusals_do_not_activate(self):
        with self.assertRaises(PermissionError):
            releases.manage({'is_admin': False}, dict(action='agent_publish',version='v0.2.3',revision=''))
        self.apply('publish',version='v0.2.3')
        before = releases.state()
        with self.assertRaises(ValueError):
            self.apply('publish',version='v0.3.0',revision='')
        with self.assertRaises(ValueError):
            self.apply('settings',settings=dict(interval=0,proxy=1,controller=1))
        with self.assertRaises(ValueError):
            self.apply('publish',version='../v0.3.0')
        (releases.STORE/'v0.3.0/install.sh').write_text('broken')
        with self.assertRaises(ValueError):
            self.apply('publish',version='v0.3.0')
        (releases.STORE/'v0.3.0/install.sh').write_text('install.shv0.3.0')
        (releases.STORE/'v0.3.0/SHA256SUMS.txt.sig').unlink()
        with self.assertRaises(ValueError):
            self.apply('publish',version='v0.3.0')
        with patch.object(Path, 'replace', side_effect=OSError('interrupted')):
            with self.assertRaises(OSError):
                self.apply('settings',settings=dict(releases.DEFAULT))
        self.assertEqual(releases.state(),before)

if __name__ == '__main__':
    main()
