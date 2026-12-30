"""备份/恢复与内核清单签名脚本，全部在临时目录里跑。"""
import gzip
import hashlib
import io
import json
import os
import shutil
import sqlite3
import subprocess
import tempfile
import time
import zipfile
from contextlib import closing
from pathlib import Path
from unittest import TestCase, main, skipUnless

HERE = Path(__file__).resolve().parent


class Script(TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix='sr-script-')).resolve()
        self.addCleanup(shutil.rmtree, self.root, True)
        self.env = dict(os.environ, SR_BACKUP_ROOT=str(self.root / 'old'), HOME=str(self.root), TMPDIR=str(self.root))

    def run_script(self, name, *args, code=0, **env):
        done = subprocess.run(['bash', str(name), *map(str, args)], env=dict(self.env, **env), text=True,
                              capture_output=True, timeout=60)
        self.assertEqual(done.returncode, code, done.stdout + done.stderr)
        return done.stdout + done.stderr


@skipUnless(shutil.which('openssl'), '需要 openssl')
class BackupRestore(Script):
    FILES = {
        'etc/smartrealm-notifier.key': 'notifier-key', 'etc/smartrealm-device-sub.secret': 'sub-secret',
        'etc/smartrealm-ingress-countries.json': '{}', 'etc/systemd/system/smartrealm-overview.service': '[Unit]',
        'var/lib/smartrealm-scores/web_remote_sign.key': 'remote-key', 'var/lib/smartrealm-notifier/devices.json': '{"a":1}',
        'var/lib/smartrealm-notifier/notifier.key': 'legacy-key',
        'opt/smartrealm-miaomiaowu/compose.override.yaml': 'mesh', 'opt/smartrealm-miaomiaowu/.env': 'A=1',
        'opt/smartrealm-miaomiaowu/pool.js': 'pool', 'opt/smartrealm-miaomiaowu/subscribes/a b.yaml': 'proxies',
        'srv/headscale/config.yaml': 'extra',
    }
    DATABASES = ('opt/smartrealm-miaomiaowu/data/traffic.db', 'data/smartrealm-proxy/3x-ui/db/x-ui.db',
                 'var/lib/smartrealm-notifier/notifications.sqlite', 'var/lib/smartrealm-scores/history.sqlite')

    def setUp(self):
        super().setUp()
        self.old, self.new = self.root / 'old', self.root / 'new'
        for name, text in self.FILES.items():
            path = self.old / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
            path.chmod(0o600)
        self.held = []
        for name in self.DATABASES:
            path = self.old / name
            path.parent.mkdir(parents=True, exist_ok=True)
            db = sqlite3.connect(path)
            self.addCleanup(db.close)
            db.execute('PRAGMA journal_mode=WAL')
            db.execute('CREATE TABLE t(v)')
            db.execute('INSERT INTO t VALUES(?)', (name,))
            db.commit()  # 连接保持打开：数据还在 -wal 里，直接复制主文件会丢
        (self.old / 'etc/smartrealm-backup.env').write_text('SR_BACKUP_EXTRA=/srv/headscale\n')

    def backup(self, **kw):
        out = self.run_script(HERE / 'smartrealm-backup.sh', **kw)
        return max((self.old / 'var/backups/smartrealm').glob('smartrealm-*.tar.gz.enc')), out

    def check(self, base):
        for name, text in self.FILES.items():
            self.assertEqual((base / name).read_text(), text, name)
            self.assertEqual((base / name).stat().st_mode & 0o777, 0o600)
        for name in self.DATABASES:
            with closing(sqlite3.connect(base / name)) as db:
                self.assertEqual(db.execute('SELECT v FROM t').fetchall(), [(name,)])

    def keypair(self):
        private = self.root / 'offline.pem'
        subprocess.run(['openssl', 'genrsa', '-out', str(private), '2048'], check=True, capture_output=True)
        subprocess.run(['openssl', 'rsa', '-in', str(private), '-pubout', '-out',
                        str(self.old / 'etc/smartrealm-backup.pub.pem')], check=True, capture_output=True)
        return private

    def test_public_key_round_trip(self):
        private = self.keypair()
        archive, out = self.backup()
        self.assertFalse((self.old / 'etc/smartrealm-backup.key').exists())
        self.assertNotIn('警告', out)
        self.assertEqual(archive.stat().st_mode & 0o777, 0o600)
        self.assertNotIn(b'notifier-key', archive.read_bytes())
        self.run_script(HERE / 'smartrealm-restore.sh', '--key', private, archive, self.root / 'look')
        self.check(self.root / 'look/root')
        # 恢复到另一台机器：旧库残留的 -wal 必须移走，否则会污染恢复出来的数据。
        stale = self.new / (self.DATABASES[0] + '-wal')
        stale.parent.mkdir(parents=True)
        stale.write_text('stale')
        self.run_script(HERE / 'smartrealm-restore.sh', '--key', private, '--apply', archive, SR_BACKUP_ROOT=str(self.new))
        self.assertFalse(stale.exists())
        self.check(self.new)
        kept, = (self.new / 'var/backups/smartrealm').glob('pre-restore-*')
        self.assertEqual((kept / (self.DATABASES[0] + '-wal')).read_text(), 'stale')

    def test_symmetric_round_trip_warns_about_the_key(self):
        archive, out = self.backup()
        key = self.old / 'etc/smartrealm-backup.key'
        self.assertIn('警告', out)
        self.assertNotIn(key.read_text().strip(), out)
        self.assertEqual(key.stat().st_mode & 0o777, 0o600)
        shutil.copy(key, self.root / 'exported')
        self.run_script(HERE / 'smartrealm-restore.sh', '--key', self.root / 'exported', archive, self.root / 'look')
        self.check(self.root / 'look/root')
        self.assertFalse((self.root / 'look/root/etc/smartrealm-backup.key').exists())
        self.assertNotIn('警告', self.backup(SR_BACKUP_KEY_EXPORTED='1')[1])

    def test_wrong_key_changes_nothing(self):
        archive, _ = self.backup()
        (self.root / 'wrong').write_text('wrong')
        done = subprocess.run(['bash', str(HERE / 'smartrealm-restore.sh'), '--key', str(self.root / 'wrong'), '--apply', str(archive)],
                              env=dict(self.env, SR_BACKUP_ROOT=str(self.new)), capture_output=True)
        self.assertNotEqual(done.returncode, 0)
        self.assertFalse(self.new.exists())

    def test_retention_is_in_days(self):
        folder = self.old / 'var/backups/smartrealm'
        folder.mkdir(parents=True)
        for age in (1, 2, 4, 9):
            for n in range(3):  # 每天多份也不能提前挤掉
                path = folder / f'smartrealm-day{age}-{n}.tar.gz.enc'
                path.touch()
                os.utime(path, (time.time() - age * 86400,) * 2)
        self.backup(KEEP_DAYS='3')
        self.assertEqual({p.name.split('-')[1] for p in folder.glob('*day*')}, {'day1', 'day2'})

    def test_one_bad_source_does_not_lose_the_rest(self):
        private = self.keypair()
        (self.old / 'var/lib/smartrealm-monitor').mkdir()
        (self.old / 'var/lib/smartrealm-monitor/bad.db').write_bytes(b'SQLite format 3\0' + b'x' * 5000)
        shim = self.root / 'bin'
        shim.mkdir()
        (shim / 'rclone').write_text('#!/bin/sh\nexit 1\n')
        (shim / 'rclone').chmod(0o755)
        out = self.run_script(HERE / 'smartrealm-backup.sh', code=1, RCLONE_REMOTE='x:', PATH=f'{shim}:{os.environ["PATH"]}')
        self.assertIn('bad.db', out)
        self.assertIn('异地上传失败', out)
        archive, = (self.old / 'var/backups/smartrealm').glob('*.enc')
        self.run_script(HERE / 'smartrealm-restore.sh', '--key', private, archive, self.root / 'look')
        self.check(self.root / 'look/root')


@skipUnless(shutil.which('sha256sum'), '需要 sha256sum')
class CoreServers(Script):
    """ssh 与 go 换成替身：ssh 在本机目录里执行远端命令，go 只产生可辨认的签名。"""

    def setUp(self):
        super().setUp()
        shim = self.root / 'bin'
        shim.mkdir()
        (shim / 'ssh').write_text('#!/bin/bash\n[ "$1" = -T ] && shift\nexec bash -c "${2//\\/srv\\//$SHIM_ROOT/$1/srv/}"\n')
        (shim / 'go').write_text('#!/bin/bash\nwhile [ $# -gt 0 ]; do case "$1" in -sign) s=1;; -in) i=$2;; -out) o=$2;; esac; shift; done\n'
                                 '[ -z "$s" ] || echo "signed $(sha256sum < "$i")" > "$o"\n')
        for p in shim.iterdir():
            p.chmod(0o755)
        (self.root / 'key').write_text('k')
        self.env.update(PATH=f'{shim}:{os.environ["PATH"]}', SHIM_ROOT=str(self.root), SR_SSH_HOST='main',
                        SR_SIGNING_KEY=str(self.root / 'key'), SR_CORE_APPROVED_FILE=str(self.root / 'approved'))
        self.assets('main', b'v1')

    def assets(self, host, data):
        core = self.root / host / 'srv/smartrealm-core'
        core.mkdir(parents=True, exist_ok=True)
        (core / 'mihomo.gz').write_bytes(data)
        subprocess.run('sha256sum mihomo.gz > SHA256SUMS.txt', shell=True, cwd=core, check=True)
        return core

    def sign(self, code=0, **env):
        return self.run_script(HERE.parent / 'sign-core.sh', code=code, **env)

    def approval(self):
        return self.sign(3).split('SR_CORE_APPROVE=')[1].split()[0]


class SignCore(CoreServers):
    def test_unknown_manifest_needs_approval_once(self):
        sig = self.root / 'main/srv/smartrealm-core/core-release.txt.sig'
        value = self.approval()
        self.assertFalse(sig.exists())
        self.sign(SR_CORE_APPROVE=value)
        self.assertIn('signed', sig.read_text())
        self.sign()
        self.assets('main', b'v2')
        self.assertIn('mihomo.gz', self.sign(3, SR_CORE_APPROVE=value))

    def serial(self):
        text = (self.root / 'main/srv/smartrealm-core/core-release.txt').read_text()
        sums = hashlib.sha256((self.root / 'main/srv/smartrealm-core/SHA256SUMS.txt').read_bytes()).hexdigest()
        prefix, _, value = text.strip().partition(' serial=')
        number, _, manifest = value.partition(' manifest=')
        self.assertEqual((prefix, manifest), ('cloudrealm-core-v1', sums))
        return int(number)

    def test_serial_grows_with_every_change_even_back_to_old_assets(self):
        seen = []
        for data in (b'v1', b'v2', b'v1'):
            self.assets('main', data)
            self.sign(SR_CORE_APPROVE=self.approval())
            seen.append(self.serial())
            self.sign()
            self.assertEqual(self.serial(), seen[-1])
        self.assertEqual(seen, sorted(set(seen)))

    def test_asset_not_matching_its_manifest(self):
        value = self.approval()
        (self.root / 'main/srv/smartrealm-core/mihomo.gz').write_bytes(b'tampered')
        self.sign(1, SR_CORE_APPROVE=value)
        self.assertFalse((self.root / 'main/srv/smartrealm-core/core-release.txt').exists())

    def test_mirror_must_carry_the_same_assets(self):
        value = self.approval()
        core = self.assets('cn', b'older')
        self.sign(1, SR_CORE_APPROVE=value, SR_CN_SSH_HOST='cn')
        self.assertEqual({p.name for p in core.iterdir()}, {'mihomo.gz', 'SHA256SUMS.txt'})
        self.assets('cn', b'v1')
        self.sign(SR_CORE_APPROVE=value, SR_CN_SSH_HOST='cn')
        self.assertTrue((core / 'core-release.txt.sig').exists())

    def release(self, version, data):
        folder = self.root / 'main/srv/smartrealm-releases' / version
        folder.mkdir(parents=True)
        (folder / 'agent').write_bytes(data)
        subprocess.run('sha256sum agent > SHA256SUMS.txt; echo sig > SHA256SUMS.txt.sig', shell=True, cwd=folder, check=True)
        return folder

    def test_mirror_follows_a_rollback_on_the_primary(self):
        script = HERE.parent / 'sync-mirror.sh'
        old, new = self.release('v1.0.0', b'old'), self.release('v1.1.0', b'new')
        files = self.root / 'main/srv/smartrealm-channel/current/files'
        files.parent.mkdir(parents=True)
        live = self.root / 'cn/srv/smartrealm-agent'
        live.parent.mkdir(parents=True)
        for folder, data in ((new, b'new'), (old, b'old')):
            files.unlink(missing_ok=True)
            files.symlink_to(folder)
            self.run_script(script, SR_CN_SSH_HOST='cn')
            self.assertEqual((live / 'agent').read_bytes(), data)
        self.assertEqual((live.parent / 'smartrealm-agent.prev/agent').read_bytes(), b'new')
        (old / 'agent').write_bytes(b'tampered')
        self.run_script(script, code=1, SR_CN_SSH_HOST='cn')
        self.assertEqual((live / 'agent').read_bytes(), b'old')


class CoreFetch(CoreServers):
    """gh 从本地目录提供发布内容，go version -m 读假内核里写好的构建信息。不联网。"""

    TAG = 'v9.8.7'

    def setUp(self):
        super().setUp()
        self.up = self.root / 'upstream'
        self.up.mkdir()
        shim = self.root / 'bin'
        (shim / 'gh').write_text(f"""#!/bin/bash
cd '{self.up}'
if [ "$1" = api ]; then case "$2" in *commits*) cat commit;; *mihomo*latest) echo {self.TAG};; *mihomo*) cat mihomo.json;; *) cat geo.json;; esac; exit; fi
while [ $# -gt 0 ]; do case "$1" in -p) p=$2;; -D) d=$2;; esac; shift; done
cp "$p" "$d/"
""")
        go = (shim / 'go').read_text().replace('#!/bin/bash\n', """#!/bin/bash
[ "$1" != version ] || { sed -n 's/^#info//p' "$3"; exit; }
[ "$1" != env ] || { case "$2" in GOHOSTOS) echo linux;; *) echo amd64;; esac; exit; }
""", 1)
        (shim / 'go').write_text(go)
        for p in shim.iterdir():
            p.chmod(0o755)
        self.out = self.root / 'prepared'
        self.env['SR_CORE_OUT'] = str(self.out)
        (self.up / 'commit').write_text('c0ffee')
        self.upstream()

    def engine(self, system, arch, version=TAG, commit='c0ffee', level='v1'):
        return (f'#!/bin/sh\n[ "$1" = -v ] && echo "Mihomo Meta {version} {system} {arch} with go1"\n[ "$1" != -t ] || grep -q geosite "$3/GeoSite.dat"\nexit $?\n'
                f'#info\tpath\tgithub.com/metacubex/mihomo\n#info\tbuild\tGOOS={system}\n#info\tbuild\tGOARCH={arch}\n'
                f'#info\tbuild\tvcs.revision={commit}\n#info\tbuild\tGOAMD64={level}\n').encode()

    def upstream(self, days=10, geosite=b'geosite', **engine):
        files = {'geosite.dat': geosite, 'country.mmdb': b'mmdb'}
        for system, arch, name in (('darwin', 'arm64', ''), ('darwin', 'amd64', '-compatible'), ('linux', 'amd64', '-compatible'),
                                   ('linux', 'arm64', ''), ('windows', 'amd64', '-compatible')):
            raw, base = self.engine(system, arch, **engine), f'mihomo-{system}-{arch}{name}'
            if system == 'windows':
                box = io.BytesIO()
                with zipfile.ZipFile(box, 'w') as z:
                    z.writestr(base + '.exe', raw)
                files[f'{base}-{self.TAG}.zip'] = box.getvalue()
            else:
                files[f'{base}-{self.TAG}.gz'] = gzip.compress(raw)
        when = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(time.time() - days * 86400))
        assets = []
        for name, data in files.items():
            (self.up / name).write_bytes(data)
            assets.append({'name': name, 'digest': 'sha256:' + hashlib.sha256(data).hexdigest(), 'updated_at': when})
        for name in ('mihomo.json', 'geo.json'):
            (self.up / name).write_text(json.dumps({'tag_name': self.TAG if name == 'mihomo.json' else 'latest', 'draft': False,
                                                    'prerelease': False, 'published_at': when, 'assets': assets}))

    def fetch(self, *args, code=0, **env):
        return self.run_script(HERE.parent / 'fetch-core.sh', *args, code=code, **env)

    def refused(self, reason, **env):
        self.assertIn(reason, self.fetch(code=1, **env))
        self.assertFalse(self.out.exists())

    def test_prepares_all_files(self):
        self.fetch()
        self.assertEqual(len(list(self.out.iterdir())), 8)
        subprocess.run('sha256sum --check --strict --quiet SHA256SUMS.txt', shell=True, cwd=self.out, check=True)
        self.assertIn(b'GOOS=windows', gzip.decompress((self.out / 'mihomo-windows-amd64.gz').read_bytes()))

    def test_file_not_matching_the_published_checksum(self):
        (self.up / f'mihomo-linux-arm64-{self.TAG}.gz').write_bytes(gzip.compress(b'evil'))
        self.refused('does not match its published checksum')

    def test_unexpected_builds(self):
        for reason, engine in (('vcs', {'commit': 'other'}), ('GOAMD64', {'level': 'v3'}), ('report version', {'version': 'v1.0.0'})):
            self.upstream(**engine)
            self.refused(reason)
        self.upstream(geosite=b'broken')
        self.refused('data files')

    def test_fresh_release_has_to_wait(self):
        self.upstream(days=1)
        self.refused('days old')
        self.fetch(SR_CORE_MIN_AGE_DAYS='0')

    def test_only_stable_versions(self):
        for tag in ('Prerelease-Alpha', 'v1.2', '../x'):
            self.assertIn('not a stable release', self.fetch(tag, code=1))

    def test_upload_then_sign(self):
        self.fetch()
        core, cn = self.root / 'main/srv/smartrealm-core', self.assets('cn', b'v1')
        (core / 'mihomo-linux-arm64.gz').write_bytes(b'previous')
        said = self.fetch('--upload', self.out, SR_CN_SSH_HOST='cn')
        for host in (core, cn):
            self.assertEqual((host / 'mihomo-linux-arm64.gz').read_bytes(), (self.out / 'mihomo-linux-arm64.gz').read_bytes())
            self.assertIn('  mihomo.gz\n', (host / 'SHA256SUMS.txt').read_text())  # 脚本不认识的文件保留
            self.assertEqual([p.name for p in host.iterdir() if p.name.startswith('.')], [])
            self.assertFalse((host / 'core-release.txt').exists())
        self.assertEqual((self.root / 'main/srv/smartrealm-core.prev/mihomo-linux-arm64.gz').read_bytes(), b'previous')
        self.sign(SR_CORE_APPROVE=said.split('SR_CORE_APPROVE=')[1].split()[0], SR_CN_SSH_HOST='cn')
        self.assertTrue((cn / 'core-release.txt.sig').exists())

    def test_upload_refuses_changed_files(self):
        self.fetch()
        (self.out / 'GeoSite.dat.gz').write_bytes(b'changed')
        before = (self.root / 'main/srv/smartrealm-core/SHA256SUMS.txt').read_bytes()
        self.assertIn('GeoSite.dat.gz', self.fetch('--upload', self.out, code=1))
        self.assertEqual((self.root / 'main/srv/smartrealm-core/SHA256SUMS.txt').read_bytes(), before)


class ReleaseOrder(TestCase):
    def test_mirror_is_ready_before_the_primary_announces(self):
        """客户端优先从国内镜像下载，主站先公布会让它们拿到旧包。"""
        text = (HERE.parent / 'release-all.sh').read_text(encoding='utf-8')
        mirror = text.index('ssh_tar_retry "$DIST_DIR"')
        primary = text.index('python3 -c \\"import base64;exec')
        self.assertLess(mirror, primary)
        self.assertLess(primary, text.index('Live HTTPS verification'))


if __name__ == '__main__':
    main()
