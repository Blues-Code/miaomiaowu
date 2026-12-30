"""线上配置的渲染、核对、安装与还原，以及 CLOSE-WAIT 检查。全部在临时目录里跑，不连服务器。"""
import contextlib
import importlib.util
import io
import json
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from unittest import TestCase, main

OPS = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('live_config', OPS / 'live_config.py')
lc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lc)
TEXT = {src: (OPS / src).read_text(encoding='utf-8') for group in lc.FILES.values() for src, _ in group}


def sample_values():
    """给模板里出现的每个占位值编一个假的真实值。"""
    found = set(re.findall(r'__[A-Z0-9_]+__|\b[\w.-]*example\.com\b|\b192\.0\.2\.\d+\b', '\n'.join(TEXT.values())))
    return {k: 'real%d.test' % i for i, k in enumerate(sorted(found))}


class Render(TestCase):
    def test_longest_key_wins_and_result_is_not_replaced_again(self):
        values = {'example.com': 'a.test', 'sub.example.com': 'example-sub.test', '__K__': 'x__Y'}
        self.assertEqual(lc.render('sub.example.com example.com __K__', values), 'example-sub.test a.test x__Y')

    def test_unfilled_placeholder_is_refused(self):
        for text in ('__TOKEN__', 'llm.example.com', '192.0.2.10'):
            with self.assertRaises(ValueError):
                lc.render(text, {'__OTHER__': 'x'})

    def test_repo_templates_hold_no_secret(self):
        for name, text in TEXT.items():
            self.assertNotRegex(text, r'\$2[aby]\$\d\d\$', name)
            for value in re.findall(r'(?m)^(?:auth\.token|password) = "([^"]*)"', text):
                self.assertRegex(value, r'^__[A-Z_]+__$', name)


class Remote(TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root, self.calls, self.fail = Path(tmp.name), [], None
        self.values = sample_values()
        self.write(lc.VALUES, json.dumps(self.values))
        for group in lc.FILES.values():
            for src, dst in group:
                self.write(dst, lc.render(TEXT[src], self.values))

    def path(self, name):
        return self.root / name.lstrip('/')

    def write(self, name, text):
        self.path(name).parent.mkdir(parents=True, exist_ok=True)
        self.path(name).write_text(text, encoding='utf-8')
        self.path(name).chmod(0o640)

    def run_cmd(self, *cmd):
        self.calls.append(cmd[:2])
        if self.fail == cmd[:2]:
            self.fail = None  # 只坏一次：还原后的那次应当成功
            raise RuntimeError('执行失败')

    def go(self, mode, arg=''):
        groups = [arg] if mode == 'install' else lc.FILES
        files = [(s, d, TEXT[s]) for g in groups for s, d in lc.FILES[g]] if mode != 'rollback' else []
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = lc.remote({'mode': mode, 'arg': arg, 'files': files}, self.root, self.run_cmd)
        return code, out.getvalue()

    def test_check_reports_without_leaking_or_writing(self):
        self.assertEqual(self.go('check')[0], 0)
        self.write(lc.CADDY_MAIN, 'old')
        self.path('/etc/frp/frps.toml').unlink()
        code, out = self.go('check')
        self.assertEqual((code, out.count('不同'), out.count('缺失')), (1, 1, 1))
        self.assertFalse(any(v in out for v in self.values.values()))
        self.assertEqual((self.path(lc.CADDY_MAIN).read_text(), self.calls), ('old', []))

    def test_install_then_rollback(self):
        self.write(lc.CADDY_MAIN, 'old')
        code, out = self.go('install', 'caddy')
        self.assertEqual((code, self.go('check')[0]), (0, 0))
        self.assertEqual(self.calls, [('caddy', 'validate'), ('systemctl', 'reload'), ('systemctl', 'is-active')])
        self.assertEqual(self.path(lc.CADDY_MAIN).stat().st_mode & 0o777, 0o640)
        self.assertEqual(self.path(lc.BACKUPS).stat().st_mode & 0o777, 0o700)
        self.go('rollback', out.split()[-1])
        self.assertEqual(self.path(lc.CADDY_MAIN).read_text(), 'old')

    def test_failed_validate_or_reload_restores_old_files(self):
        for bad in (('caddy', 'validate'), ('systemctl', 'reload')):
            shutil.rmtree(self.path(lc.BACKUPS), True)  # 备份编号精确到秒，连续安装会重名
            self.write(lc.CADDY_MAIN, 'old')
            self.fail = bad
            self.assertEqual(self.go('install', 'caddy')[0], 1)
            self.assertEqual(self.path(lc.CADDY_MAIN).read_text(), 'old')

    def test_nothing_to_do_does_not_reload(self):
        self.assertEqual((self.go('install', 'caddy')[0], self.calls), (0, []))

    def test_missing_file_and_bad_rollback_are_refused(self):
        self.path(lc.CADDY_MAIN).unlink()
        for args in (('install', 'caddy'), ('rollback', '../../etc'), ('rollback', '20260101-000000-caddy')):
            with self.assertRaises(SystemExit):
                self.go(*args)

    def test_pool_blocklist_is_runtime_data(self):
        dst = lc.FILES['pool'][0][1]
        blocked = 'blocked={"坏线路":1/*SR_BLOCKED*/}'
        self.write(dst, self.path(dst).read_text().replace('blocked={/*SR_BLOCKED*/}', blocked))
        self.assertEqual(self.go('check')[0], 0)
        self.write(dst, self.path(dst).read_text() + '\n// 人工改动')
        self.assertEqual(self.go('install', 'pool')[0], 0)
        self.assertIn(blocked, self.path(dst).read_text())
        self.assertNotIn('人工改动', self.path(dst).read_text())


class CloseWait(TestCase):
    def check(self, caddy, other=0, **env):
        row = '0 0 127.0.0.1:5%04d 127.0.0.1:18444 users:(("%s",pid=1,fd=9))\n'
        text = ''.join(row % (i, 'caddy') for i in range(caddy)) + ''.join(row % (i, 'x-ui') for i in range(other))
        return subprocess.run([str(OPS / 'check-close-wait.sh')], input=text, text=True, capture_output=True,
                              env={'PATH': '/usr/bin:/bin', **env}).returncode

    def test_threshold(self):
        for lang in ('C', 'en_US.UTF-8'):  # 两种环境下 bash 对中文的切分不同
            self.assertEqual([self.check(n, LC_ALL=lang) for n in (0, 61, 300, 301)], [0, 0, 0, 1])
        self.assertEqual(self.check(10, other=500), 0)  # 只算 Caddy 的
        self.assertEqual(self.check(11, SR_CLOSE_WAIT_MAX='10'), 1)


if __name__ == '__main__':
    main()
