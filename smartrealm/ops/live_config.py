#!/usr/bin/env python3
"""核对、安装带有线上真实值的配置（Caddy、frps、ssfp、跨境桥、pool.js）。

仓库里只放占位模板；域名、IP、口令等真实值只存在服务器的 VALUES 文件（root 可读）。
渲染和比较都在服务器上完成，本机只收到「一致 / 不同」，因此密钥不会经过终端或日志。

    SR_SSH_HOST=<主机> ./live_config.py check              只读核对，有差异时退出码为 1
    SR_SSH_HOST=<主机> ./live_config.py install caddy      备份 → 写入 → 校验 → reload，失败自动还原
    SR_SSH_HOST=<主机> ./live_config.py rollback <时间戳>   还原某次安装前的文件
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

VALUES = '/etc/smartrealm-render.json'  # 名字符合 /etc/smartrealm*，会随加密备份一起保存
BACKUPS = '/var/backups/smartrealm-config'
CADDY_MAIN = '/etc/caddy/Caddyfile'

# 分组 → [(仓库文件, 线上路径)]。install 只接受分组名，避免一次误改全部服务。
FILES = {
    'caddy': [
        ('caddy/Caddyfile', CADDY_MAIN),
        ('caddy/miaomiaowu.caddy', '/etc/caddy/miaomiaowu.caddy'),
        ('caddy/legacy-smartrealm-downloads.caddy', '/etc/caddy/legacy-smartrealm-downloads.caddy'),
    ],
    'proxy': [
        ('proxy/frps.toml', '/etc/frp/frps.toml'),
        ('proxy/frps.service', '/etc/systemd/system/frps.service'),
        ('proxy/ssfp.toml', '/etc/ssfp/config.toml'),
        ('proxy/ssfp.service', '/etc/systemd/system/ssfp.service'),
    ],
    'bridge': [
        ('bridge/smartrealm-cn-bridge.service', '/etc/systemd/system/smartrealm-cn-bridge.service'),
        ('bridge/smartrealm-cn-bridge-watchdog.service', '/etc/systemd/system/smartrealm-cn-bridge-watchdog.service'),
        ('bridge/smartrealm-cn-bridge-watchdog.timer', '/etc/systemd/system/smartrealm-cn-bridge-watchdog.timer'),
        ('bridge/smartrealm-cn-bridge-watchdog.sh', '/usr/local/bin/smartrealm-cn-bridge-watchdog.sh'),
    ],
    'pool': [('server/pool.js', '/opt/smartrealm-miaomiaowu/pool.js')],
}
# 屏蔽名单由 smartrealm-notifier 在线上改写，属于运行数据，不算配置差异。
BLOCKED = re.compile(r'blocked=\{[^}\n]*/\*SR_BLOCKED\*/[^}\n]*\}')


def render(text, values):
    """一次扫描完成替换：长键优先，且替换结果不会被再次替换（example.com 是 sub.example.com 的一部分）。"""
    keys = sorted(values, key=len, reverse=True)
    out = re.sub('|'.join(map(re.escape, keys)), lambda m: values[m[0]], text) if keys else text
    # 占位符或示例值没被替换干净就上线，等于把服务指向不存在的地址，必须在写文件前拦下。
    left = sorted(set(re.findall(r'__[A-Z0-9_]+__|\b[\w.-]*example\.(?:com|net|org)\b|\b192\.0\.2\.\d+\b', out)))
    if left:
        raise ValueError('这些占位值在 %s 里没有对应的真实值: %s' % (VALUES, ', '.join(left)))
    return out


def same(live, want):
    return BLOCKED.sub('blocked={}', live) == BLOCKED.sub('blocked={}', want)


def keep_blocked(live, want):
    """安装 pool.js 时沿用线上已有的屏蔽名单，否则会悄悄解除用户的屏蔽。"""
    now = BLOCKED.search(live)
    return BLOCKED.sub(lambda _: now[0], want) if now else want


def put(path, data, like):
    """同目录写临时文件再改名，属主和权限照抄原文件：中断时不会留下半个配置。"""
    info = like.stat()
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix='.' + path.name + '.')
    try:
        with os.fdopen(fd, 'wb') as fp:
            fp.write(data)
            fp.flush()
            os.fsync(fp.fileno())
        os.chown(tmp, info.st_uid, info.st_gid)
        os.chmod(tmp, info.st_mode & 0o7777)
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def shell(*cmd):
    """失败时只报命令名：caddy 的报错可能带出配置原文。"""
    if subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60).returncode:
        raise RuntimeError('执行失败: ' + ' '.join(cmd))


def activate(group, run):
    """只有 Caddy 支持不断服重载；其余分组写入后由人决定何时重启，避免顺手切断代理。"""
    if group == 'caddy':
        run('caddy', 'validate', '--config', CADDY_MAIN)
        run('systemctl', 'reload', 'caddy')
        run('systemctl', 'is-active', 'caddy')
    elif group != 'pool':
        run('systemctl', 'daemon-reload')
        print('已写入，服务未重启，请自行安排重启时间')


def restore(saved, root):
    for copy in sorted(p for p in saved.rglob('*') if p.is_file()):
        put(root / copy.relative_to(saved), copy.read_bytes(), copy)


def remote(job, root='/', run=shell):
    """在服务器上执行；root 与 run 仅供测试替换。返回退出码。"""
    root = Path(root)
    at = lambda p: root / p.lstrip('/')
    if job['mode'] == 'rollback':
        if not re.fullmatch(r'\d{8}-\d{6}-(%s)' % '|'.join(FILES), job['arg']):
            raise SystemExit('时间戳格式不对')
        saved = at(BACKUPS) / job['arg']
        if not saved.is_dir():
            raise SystemExit('没有这份备份')
        restore(saved, root)
        activate(job['arg'].rsplit('-', 1)[1], run)
        print('已还原', job['arg'])
        return 0

    values = json.loads(at(VALUES).read_text(encoding='utf-8'))
    changed = []
    for _, path, text in job['files']:
        want, live = render(text, values), at(path)
        have = live.read_text(encoding='utf-8') if live.exists() else None
        ok = have is not None and same(have, want)
        print('%-62s %s' % (path, '一致' if ok else '缺失' if have is None else '不同'))
        if not ok:
            changed.append((path, live, have, want))
    if job['mode'] == 'check':
        return int(bool(changed))
    if not changed:
        print('没有变化，未做任何操作')
        return 0
    missing = [p for p, _, have, _ in changed if have is None]
    if missing:  # 新文件没有可照抄的属主和权限，猜错可能泄露密钥或让服务读不到
        raise SystemExit('线上没有这些文件，请先手动创建: ' + ', '.join(missing))

    stamp = time.strftime('%Y%m%d-%H%M%S-') + job['arg']
    saved = at(BACKUPS) / stamp
    saved.mkdir(parents=True, mode=0o700)
    at(BACKUPS).chmod(0o700)
    for path, live, _, _ in changed:
        copy = saved / path.lstrip('/')
        copy.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(live, copy)
        os.chown(copy, live.stat().st_uid, live.stat().st_gid)
    try:
        for _, live, have, want in changed:
            put(live, keep_blocked(have, want).encode(), live)
        activate(job['arg'], run)
    except Exception as exc:
        restore(saved, root)
        activate(job['arg'], run)
        print('安装失败，已还原：', exc)
        return 1
    print('已安装，备份编号', stamp)
    return 0


def main(argv):
    mode, arg = (argv + ['', ''])[:2]
    if not (mode == 'check' and not arg or mode == 'install' and arg in FILES or mode == 'rollback' and arg):
        raise SystemExit(__doc__)
    host = os.environ.get('SR_SSH_HOST') or sys.exit('请设置 SR_SSH_HOST')
    here = Path(__file__).resolve().parent
    groups = [arg] if mode == 'install' else FILES
    files = [] if mode == 'rollback' else [
        (src, dst, (here / src).read_text(encoding='utf-8')) for g in groups for src, dst in FILES[g]]
    job = json.dumps({'mode': mode, 'arg': arg, 'files': files})
    # 代码和任务都走标准输入：不在服务器留脚本，也不出现在进程列表里。
    program = 'import json,sys\nns={"__name__":"remote"}\nexec(%r,ns)\nsys.exit(ns["remote"](json.loads(%r)))\n' % (
        Path(__file__).read_text(encoding='utf-8'), job)
    return subprocess.run(['ssh', '-o', 'ConnectTimeout=10', host, 'python3 -I -'], input=program, text=True).returncode


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
