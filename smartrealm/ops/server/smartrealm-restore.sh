#!/usr/bin/env bash
# 解密、校验并恢复 smartrealm-backup.sh 产生的备份。
#
#   smartrealm-restore.sh --key KEY BACKUP DIR       解密到空目录 DIR 并校验，不改动系统（平时演练用这个）
#   smartrealm-restore.sh --key KEY --apply BACKUP   校验通过后按原路径写回；被替换的文件移到
#                                                    /var/backups/smartrealm/pre-restore-时间/
#
# KEY 是离线 RSA 私钥（公钥模式）或 smartrealm-backup.key 的副本（对称模式），脚本按备份格式自动选择。
#
# 换新服务器的完整步骤：
#   1. 安装 docker、caddy、python3、python3-cryptography，建组：groupadd --system smartrealm-monitor
#   2. 部署仓库里的 ops/server 与 ops/systemd（程序文件不在备份里），先不要启动
#   3. 把备份文件和 KEY 拷到服务器，执行 --apply
#   4. systemctl daemon-reload && systemd-tmpfiles --create；启动容器，再启动 smartrealm-* 服务与定时器
#   5. 删除服务器上的 KEY，运行 ops/healthcheck.sh，并手动触发一次备份
set -euo pipefail
umask 077

ROOT="${SR_BACKUP_ROOT:-}"  # 仅供测试：所有路径加此前缀
usage() { sed -n '2,7p' "$0" >&2; exit 2; }
KEY="" APPLY=""
while [ $# -gt 0 ]; do
  case "$1" in
    --key) KEY="${2:?--key 需要文件路径}"; shift 2 ;;
    --apply) APPLY=1; shift ;;
    -*) usage ;;
    *) break ;;
  esac
done
[ -n "$KEY" ] && [ -f "$KEY" ] || usage
if [ -n "$APPLY" ]; then [ $# = 1 ] || usage; else [ $# = 2 ] || usage; fi
BACKUP="$1"
[ -f "$BACKUP" ] || { echo "找不到备份文件: $BACKUP" >&2; exit 1; }

if [ -n "$APPLY" ] && [ -z "$ROOT" ]; then
  [ "$(id -u)" = 0 ] || { echo "--apply 需要 root" >&2; exit 1; }
  # 服务还在写库时覆盖文件会损坏数据。
  for unit in smartrealm-overview.service smartrealm-notifier.service smartrealm-sampler.service \
              smartrealm-traffic.timer smartrealm-backup.timer; do
    if systemctl is-active --quiet "$unit"; then echo "请先停止 $unit" >&2; exit 1; fi
  done
  if command -v docker >/dev/null 2>&1; then
    running="$(docker ps --format '{{.Names}}' | grep -E 'miaomiaowu|3xui' || true)"
    [ -z "$running" ] || { echo "请先停止容器: $running" >&2; exit 1; }
  fi
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/sr-restore.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
if [ -n "$APPLY" ]; then OUT="$WORK/out"; else OUT="$2"; fi
mkdir -p "$OUT"
[ -z "$(ls -A "$OUT")" ] || { echo "目标目录不是空的: $OUT" >&2; exit 1; }

if [ "$(head -c 8 "$BACKUP" | tr -d '\0')" = "Salted__" ]; then
  openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$KEY" -in "$BACKUP" | tar -C "$OUT" -xpzf -
else
  tar -C "$WORK" -xf "$BACKUP" key.enc payload.enc
  openssl pkeyutl -decrypt -inkey "$KEY" -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 \
    -in "$WORK/key.enc" -out "$WORK/session.key"
  openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$WORK/session.key" -in "$WORK/payload.enc" | tar -C "$OUT" -xpzf -
fi

python3 - "$OUT" "$ROOT" "$APPLY" <<'PY'
import hashlib, os, shutil, sqlite3, stat, sys, time
from contextlib import closing
from pathlib import Path

out, prefix, apply = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
root = out / 'root'
listed = {}
for line in (out / 'MANIFEST.sha256').read_text().splitlines():
    digest, _, name = line.partition('  ')
    listed[name] = digest
found = {str(p.relative_to(root)) for p in root.rglob('*') if not p.is_dir() or p.is_symlink()}
if found != set(listed):
    sys.exit(f'文件与清单不一致: {sorted(found ^ set(listed))[:5]}')
databases = 0
for name, digest in listed.items():
    path = root / name
    if path.is_symlink():
        sys.exit(f'备份里不应有软链接: {name}')
    h = hashlib.sha256()
    with path.open('rb') as fp:
        head = fp.read(16)
        h.update(head)
        for block in iter(lambda: fp.read(1 << 20), b''):
            h.update(block)
    if h.hexdigest() != digest:
        sys.exit(f'校验失败: {name}')
    if head == b'SQLite format 3\0':
        with closing(sqlite3.connect(f'file:{path}?mode=ro&immutable=1', uri=True)) as db:
            result = db.execute('PRAGMA integrity_check').fetchone()[0]
        if result != 'ok':
            sys.exit(f'数据库损坏: {name}: {result}')
        databases += 1
print(f'校验通过: {len(listed)} 个文件，其中 {databases} 个数据库')
if not apply:
    print(f'已解密到 {out}/root（内含密钥与账号数据，看完请删除）')
    sys.exit()

kept = Path(f'{prefix}/var/backups/smartrealm/pre-restore-{time.strftime("%Y%m%d-%H%M%S")}')
for name in sorted(listed):
    source, target = root / name, Path(prefix + '/' + name)
    saved, live = root, Path(prefix or '/')
    for part in Path(name).parent.parts:
        saved, live = saved / part, live / part
        if not live.exists():
            info = saved.stat()
            live.mkdir()
            live.chmod(stat.S_IMODE(info.st_mode))
            os.chown(live, info.st_uid, info.st_gid)
    # 旧的 WAL 会被 SQLite 当成新库的未合并内容，必须一起移走。
    for old in (target, *(Path(f'{target}-{s}') for s in ('wal', 'shm', 'journal'))):
        if old.exists() or old.is_symlink():
            dest = kept / str(old)[len(prefix):].lstrip('/')
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(old), str(dest))
    info = source.stat()
    shutil.copyfile(source, target)
    os.chown(target, info.st_uid, info.st_gid)
    shutil.copystat(source, target)
print(f'已恢复 {len(listed)} 个文件' + (f'；原文件保存在 {kept}' if kept.exists() else ''))
PY
