#!/usr/bin/env bash
# 每日加密备份：数据库走 SQLite 在线备份，其余按原路径打包，附 sha256 清单。恢复见 smartrealm-restore.sh。
#
# 加密方式：
#   推荐  在离线电脑上生成一对 RSA 密钥，只把公钥放到服务器 /etc/smartrealm-backup.pub.pem：
#           openssl genrsa -out smartrealm-backup.pem 4096
#           openssl rsa -in smartrealm-backup.pem -pubout -out smartrealm-backup.pub.pem
#         服务器丢失或被入侵都不影响历史备份：只有离线私钥能解开。
#   兼容  没有公钥时用本机 /etc/smartrealm-backup.key 对称加密。这把密钥必须另存一份到别处，
#         否则服务器一丢，所有备份都打不开。
#
# /etc/smartrealm-backup.env 可设：RCLONE_REMOTE、KEEP_DAYS（保留天数，默认 14）、
#   SR_BACKUP_EXTRA（额外路径，空格分隔，例如 Headscale 的数据库与配置）、
#   SR_BACKUP_KEY_EXPORTED=1（确认对称密钥已另存，不再提醒）。
set -euo pipefail
umask 077

ROOT="${SR_BACKUP_ROOT:-}"  # 仅供测试：所有路径加此前缀
BACKUP_DIR="$ROOT/var/backups/smartrealm"
KEY_FILE="$ROOT/etc/smartrealm-backup.key"
PUB_FILE="$ROOT/etc/smartrealm-backup.pub.pem"
ENV_FILE="$ROOT/etc/smartrealm-backup.env"
[ -f "$ENV_FILE" ] && source "$ENV_FILE"
KEEP_DAYS="${KEEP_DAYS:-14}"
[[ "$KEEP_DAYS" =~ ^[1-9][0-9]*$ ]] || { echo "KEEP_DAYS 必须是正整数" >&2; exit 2; }

STAMP="$(date +%Y%m%d-%H%M%S)"
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/sr-backup.XXXXXX")"
OUT_FILE="$BACKUP_DIR/smartrealm-${STAMP}.tar.gz.enc"
PARTIAL="$BACKUP_DIR/.partial-${STAMP}"
trap 'rm -rf "$STAGE" "$PARTIAL"' EXIT
mkdir -p "$BACKUP_DIR" "$PARTIAL"
chmod 700 "$BACKUP_DIR"
status=0

python3 - "$STAGE" "$ROOT" ${SR_BACKUP_EXTRA:-} <<'PY' || status=1
import glob, hashlib, os, shutil, sqlite3, stat, sys
from contextlib import closing
from pathlib import Path

stage, prefix = Path(sys.argv[1]), sys.argv[2]
SOURCES = [
    '/etc/smartrealm*',
    '/etc/caddy/miaomiaowu.caddy', '/etc/caddy/Caddyfile',
    '/etc/systemd/system/smartrealm-*', '/etc/tmpfiles.d/smartrealm*',
    '/var/lib/smartrealm-notifier', '/var/lib/smartrealm-monitor', '/var/lib/smartrealm-scores',
    '/opt/smartrealm-miaomiaowu/data', '/opt/smartrealm-miaomiaowu/subscribes',
    '/opt/smartrealm-miaomiaowu/rule_templates',
    '/opt/smartrealm-miaomiaowu/*.y*ml', '/opt/smartrealm-miaomiaowu/.env',
    '/opt/smartrealm-miaomiaowu/*.js', '/opt/smartrealm-miaomiaowu/*.py', '/opt/smartrealm-miaomiaowu/*.json',
    '/data/smartrealm-proxy/3x-ui/db', '/data/smartrealm-proxy/*.y*ml', '/data/smartrealm-proxy/.env',
] + sys.argv[3:]
# 备份自己的解密密钥不进备份；日志不值得备份；WAL 内容已经由在线备份合并进主库。
SKIP = {'/etc/smartrealm-backup.key', '/opt/smartrealm-miaomiaowu/data/logs'}
errors, sums = [], []


def mirror_dirs(rel):
    """按原目录的权限与属主建立上级目录。"""
    done = stage / 'root'
    source = Path(prefix or '/')
    done.mkdir(exist_ok=True)
    for part in rel.parent.parts:
        done, source = done / part, source / part
        if not done.exists():
            info = source.stat()
            done.mkdir()
            done.chmod(stat.S_IMODE(info.st_mode) | 0o700)
            os.chown(done, info.st_uid, info.st_gid)


def is_sqlite(path):
    with path.open('rb') as fp:
        return fp.read(16) == b'SQLite format 3\0'


def save(path):
    name = str(path)[len(prefix):]
    if name in SKIP:
        return
    if path.is_dir():
        for child in sorted(path.iterdir()):
            save(child)
        return
    if not path.is_file() or name.endswith(('-wal', '-shm', '-journal')):
        return
    rel = Path(name.lstrip('/'))
    out = stage / 'root' / rel
    try:
        mirror_dirs(rel)
        if is_sqlite(path):
            with closing(sqlite3.connect(f'file:{path}?mode=ro', uri=True, timeout=30)) as src, \
                    closing(sqlite3.connect(out)) as dst:
                src.backup(dst)
        else:
            shutil.copyfile(path, out)
        info = path.stat()
        os.chown(out, info.st_uid, info.st_gid)
        shutil.copystat(path, out)
    except FileNotFoundError:
        out.unlink(missing_ok=True)  # 复制途中被服务替换掉的临时文件
        return
    except (OSError, sqlite3.Error) as exc:
        out.unlink(missing_ok=True)
        errors.append(f'{name}: {exc}')
        return
    h = hashlib.sha256()
    with out.open('rb') as fp:
        for block in iter(lambda: fp.read(1 << 20), b''):
            h.update(block)
    sums.append(f'{h.hexdigest()}  {rel}\n')


for pattern in SOURCES:
    for match in sorted(glob.glob(prefix + pattern)):
        save(Path(match))
(stage / 'MANIFEST.sha256').write_text(''.join(dict.fromkeys(sums)))
if not sums:
    sys.exit('没有找到任何可备份的文件')
for line in errors:
    print('备份失败:', line, file=sys.stderr)
sys.exit(1 if errors else 0)
PY
[ -s "$STAGE/MANIFEST.sha256" ] || { echo "备份内容为空，已中止" >&2; exit 1; }

if [ -f "$PUB_FILE" ]; then
  # 每次随机生成一把会话密钥加密数据，会话密钥再用公钥加密。
  openssl rand -base64 32 > "$STAGE/session.key"
  openssl pkeyutl -encrypt -pubin -inkey "$PUB_FILE" -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 \
    -in "$STAGE/session.key" -out "$PARTIAL/key.enc"
  tar -C "$STAGE" -czf - MANIFEST.sha256 root |
    openssl enc -aes-256-cbc -pbkdf2 -salt -pass "file:$STAGE/session.key" -out "$PARTIAL/payload.enc"
  tar -C "$PARTIAL" -cf "$PARTIAL/out" key.enc payload.enc
else
  if [ ! -f "$KEY_FILE" ]; then
    openssl rand -base64 32 > "$KEY_FILE.new"
    mv "$KEY_FILE.new" "$KEY_FILE"
  fi
  if [ "${SR_BACKUP_KEY_EXPORTED:-}" != 1 ]; then
    {
      echo "******************************************************************"
      echo "警告：备份用本机密钥 $KEY_FILE 加密，备份里不含这把密钥。"
      echo "请立即把它另存到服务器以外的地方，否则服务器丢失后所有备份都无法解密。"
      echo "更稳妥的做法是改用离线公钥，见脚本开头的说明。"
      echo "******************************************************************"
    } >&2
  fi
  tar -C "$STAGE" -czf - MANIFEST.sha256 root |
    openssl enc -aes-256-cbc -pbkdf2 -salt -pass "file:$KEY_FILE" -out "$PARTIAL/out"
fi
mv "$PARTIAL/out" "$OUT_FILE"

if [ -n "${RCLONE_REMOTE:-}" ]; then
  if ! rclone copy "$OUT_FILE" "$RCLONE_REMOTE" --transfers 1; then
    echo "异地上传失败，本机备份已保留: $OUT_FILE" >&2
    status=1
  fi
fi

find "$BACKUP_DIR" -maxdepth 1 -name 'smartrealm-*.tar.gz.enc' -mmin "+$((KEEP_DAYS * 1440))" -delete
[ "$status" = 0 ] || { echo "备份未全部成功: $OUT_FILE" >&2; exit "$status"; }
echo "Backup completed: $OUT_FILE ($(du -h "$OUT_FILE" | awk '{print $1}'))"
