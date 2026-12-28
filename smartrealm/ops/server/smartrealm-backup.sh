#!/usr/bin/env bash
set -euo pipefail

BACKUP_DIR="/var/backups/smartrealm"
KEY_FILE="/etc/smartrealm-backup.key"
ENV_FILE="/etc/smartrealm-backup.env"
KEEP_DAYS="${KEEP_DAYS:-14}"
STAMP="$(date +%Y%m%d-%H%M%S)"
STAGE="$(mktemp -d /tmp/sr-backup.XXXXXX)"
trap 'rm -rf "$STAGE"' EXIT

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

if [ ! -f "$KEY_FILE" ]; then
  umask 077
  openssl rand -base64 32 > "$KEY_FILE"
  chmod 600 "$KEY_FILE"
fi

[ -f "$ENV_FILE" ] && source "$ENV_FILE"

python3 - "$STAGE" <<'PY'
import sqlite3, sys, os
from pathlib import Path

stage = Path(sys.argv[1]) / "sqlite"
stage.mkdir(parents=True, exist_ok=True)

dbs = [
    ("notifications.sqlite", "/var/lib/smartrealm-notifier/notifications.sqlite"),
    ("agent-releases.sqlite", "/var/lib/smartrealm-scores/agent-releases.sqlite"),
    ("scores-history.sqlite", "/var/lib/smartrealm-scores/history.sqlite"),
    ("scores-receipts.sqlite", "/var/lib/smartrealm-scores/receipts.sqlite"),
    ("security-telemetry.db", "/var/lib/smartrealm-scores/security_telemetry.db"),
    ("monitor-series.db", "/var/lib/smartrealm-monitor/series.db"),
    ("monitor-quality.db", "/var/lib/smartrealm-monitor/quality.db"),
]
data_dir = Path("/opt/smartrealm-miaomiaowu/data")
if data_dir.exists():
    for p in data_dir.glob("*.db"):
        dbs.append(("mmw-" + p.name, str(p)))

for out_name, src_path in dbs:
    if not os.path.exists(src_path):
        continue
    src = sqlite3.connect(f"file:{src_path}?mode=ro", uri=True, timeout=5)
    dst = sqlite3.connect(str(stage / out_name))
    with dst:
        src.backup(dst)
    dst.close()
    src.close()
PY

mkdir -p "$STAGE/config" "$STAGE/state" "$STAGE/mmw"
for f in /etc/smartrealm-devices.json /etc/caddy/miaomiaowu.caddy /etc/caddy/Caddyfile; do
  [ -f "$f" ] && cp -a "$f" "$STAGE/config/"
done
for f in /var/lib/smartrealm-notifier/state.json /var/lib/smartrealm-notifier/custom_sites.json /var/lib/smartrealm-notifier/devices.json; do
  [ -f "$f" ] && cp -a "$f" "$STAGE/state/"
done
for d in /opt/smartrealm-miaomiaowu/subscribes /opt/smartrealm-miaomiaowu/rule_templates; do
  [ -d "$d" ] && cp -a "$d" "$STAGE/mmw/"
done

OUT_FILE="$BACKUP_DIR/smartrealm-${STAMP}.tar.gz.enc"
tar -C "$STAGE" -czf - . | openssl enc -aes-256-cbc -pbkdf2 -salt -pass "file:$KEY_FILE" -out "$OUT_FILE"
chmod 600 "$OUT_FILE"

if [ -n "${RCLONE_REMOTE:-}" ] && command -v rclone >/dev/null 2>&1; then
  rclone copy "$OUT_FILE" "$RCLONE_REMOTE" --transfers 1
fi

ls -1t "$BACKUP_DIR"/smartrealm-*.tar.gz.enc 2>/dev/null | tail -n +$((KEEP_DAYS + 1)) | xargs -r rm -f
echo "Backup completed: $OUT_FILE ($(du -h "$OUT_FILE" | awk '{print $1}'))"
