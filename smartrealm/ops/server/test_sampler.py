"""手机凭证改动后的 3X-UI 重载：失败要重试到成功为止，进程重启也不能忘。"""
import subprocess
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


if __name__ == '__main__':
    main()
