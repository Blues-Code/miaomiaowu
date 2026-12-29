"""在主 VPS 上发布一个探针版本。由 release-all.sh / deploy-agent.sh 经 ssh 送入执行，发布包从标准输入读取。

顺序：解包到候选目录 → 校验清单 → 改名换入（同名旧版本先改名保留）→ 切换下载通道 → 清理旧版本。
候选未通过校验前不碰线上文件；换入之后任何一步失败都把旧版本换回来。
"""
import argparse
import hashlib
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

STORE = Path('/srv/smartrealm-releases')
LIVE_LINK = Path('/srv/smartrealm-agent')
VERSION = re.compile(r'v[0-9]+\.[0-9]+\.[0-9]+')
SUMS = 'SHA256SUMS.txt'


def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as fp:
        for block in iter(lambda: fp.read(1 << 20), b''):
            h.update(block)
    return h.hexdigest()


def verify(folder):
    """清单与目录内容必须完全一致（签名文件和清单本身除外）。"""
    sums = {}
    for line in (folder / SUMS).read_text().splitlines():
        value, _, name = line.partition('  ')
        if not re.fullmatch('[a-f0-9]{64}', value) or not name or '/' in name:
            raise ValueError(f'清单格式错误: {line!r}')
        sums[name] = value
    if any(p.is_symlink() or not p.is_file() for p in folder.iterdir()):
        raise ValueError('发布包里只能有普通文件')
    names = {p.name for p in folder.iterdir()} - {SUMS, SUMS + '.sig'}
    if names != set(sums):
        raise ValueError(f'清单与文件不一致: {sorted(names ^ set(sums))}')
    for name, value in sums.items():
        if digest(folder / name) != value:
            raise ValueError(f'校验失败: {name}')


def unpack(version, stream):
    if not VERSION.fullmatch(version):
        raise ValueError(f'无效版本: {version}')
    STORE.mkdir(mode=0o755, parents=True, exist_ok=True)
    # 清掉以前中断的上传。
    for old in STORE.glob('.cand-*'):
        if time.time() - old.stat().st_mtime > 86400:
            shutil.rmtree(old)
    folder = Path(tempfile.mkdtemp(prefix=f'.cand-{version}-', dir=STORE))
    try:
        subprocess.run(['tar', '--no-same-owner', '-xzf', '-', '-C', str(folder)], stdin=stream, check=True)
        verify(folder)
        folder.chmod(0o755)
        for p in folder.iterdir():
            p.chmod(0o644)
        return folder
    except BaseException:
        shutil.rmtree(folder, ignore_errors=True)
        raise


def swap_in(version, candidate):
    """把候选换到正式目录名下，返回撤销函数。"""
    target, kept = STORE / version, STORE / f'.prev-{version}'
    if target.is_dir() and (target / SUMS).read_bytes() == (candidate / SUMS).read_bytes():
        try:
            verify(target)
        except (OSError, ValueError):
            pass
        else:
            shutil.rmtree(candidate)
            print('RELEASE_UNCHANGED:', version)
            return lambda: None
    replacing = target.exists()
    if replacing:
        if kept.exists():
            shutil.rmtree(kept)
        target.rename(kept)
    try:
        candidate.rename(target)
    except BaseException:
        if replacing:
            kept.rename(target)
        raise

    def undo():
        target.rename(candidate)
        if replacing:
            kept.rename(target)
        shutil.rmtree(candidate, ignore_errors=True)
    return undo


def activate(version, actor):
    import agent_releases
    state = agent_releases.state()
    # 同版本重发时通道不变，也要确认换入的内容确实能发布。
    agent_releases.inspect(STORE / version, True)
    if state.get('active') == version:
        print('PRIMARY_ALREADY_ACTIVE:', version)
        return
    done = agent_releases.manage({'username': actor, 'is_admin': True},
                                 {'action': 'agent_publish', 'version': version, 'revision': state['revision']})
    print('PRIMARY_ACTIVATE:', done.get('active'), 'prev:', done.get('previous'))


def point_live_link(version):
    """/srv/smartrealm-agent 指向当前版本；用改名替换软链接，中途不会出现 404。"""
    if LIVE_LINK.is_dir() and not LIVE_LINK.is_symlink():
        kept = LIVE_LINK.with_name(LIVE_LINK.name + '.prev')
        if kept.is_symlink():
            kept.unlink()
        elif kept.exists():
            shutil.rmtree(kept)
        LIVE_LINK.rename(kept)
    tmp = LIVE_LINK.with_name(f'.{LIVE_LINK.name}-{uuid.uuid4().hex}')
    tmp.symlink_to(STORE / version)
    tmp.replace(LIVE_LINK)


def prune(version, keep):
    import agent_releases
    state = agent_releases.state()
    folders = sorted((p for p in STORE.iterdir() if p.is_dir() and VERSION.fullmatch(p.name)),
                     key=lambda p: tuple(map(int, p.name[1:].split('.'))), reverse=True)
    wanted = {p.name for p in folders[:keep]} | {version, state.get('active'), state.get('previous')}
    if LIVE_LINK.is_symlink():
        wanted.add(LIVE_LINK.resolve().name)
    gone = [p for p in folders if p.name not in wanted]
    # 被替换的同名旧版本只保留最近这一次发布的。
    gone += [p for p in STORE.glob('.prev-*') if p.name != f'.prev-{version}']
    for p in gone:
        shutil.rmtree(p)
    if gone:
        print('PRUNED_OLD_RELEASES:', [p.name for p in gone])


def main(argv=None):
    parser = argparse.ArgumentParser(description='发布探针版本')
    parser.add_argument('version')
    parser.add_argument('--actor', default='admin')
    parser.add_argument('--keep', type=int, default=5)
    parser.add_argument('--stage-only', action='store_true', help='只上传，不切换下载通道')
    args = parser.parse_args(argv)
    if args.keep < 1:
        parser.error('--keep 至少为 1')
    candidate = unpack(args.version, sys.stdin.buffer)
    if args.stage_only and (STORE / args.version).exists():
        shutil.rmtree(candidate)
        raise SystemExit(f'{args.version} 已存在，未覆盖')
    undo = swap_in(args.version, candidate)
    if args.stage_only:
        print('RELEASE_STAGED:', args.version)
        return
    try:
        activate(args.version, args.actor)
    except BaseException:
        undo()
        print('发布失败，已恢复原有文件', file=sys.stderr)
        raise
    point_live_link(args.version)
    prune(args.version, args.keep)


if __name__ == '__main__':
    sys.path.insert(0, '/usr/local/lib')
    main()
