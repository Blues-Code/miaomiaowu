#!/usr/bin/env bash
# One-click sanitized build & atomic deploy for SmartRealm Frontend UI
# Usage:
#   SR_SSH_HOST=usvps3522 SR_TARGET_IP=x.x.x.x SR_SITE_HOST=sub.example.com ./smartrealm/ops/deploy-ui.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
FE_DIR="$REPO_ROOT/miaomiaowu"
OUT_DIR="${OUT_DIR:-$REPO_ROOT/../build/smartrealm-ui}"
STAGE_DIR="${STAGE_DIR:-$REPO_ROOT/../build/smartrealm-ui-stage}"
SSH_HOST="${SR_SSH_HOST:?Set SR_SSH_HOST (e.g. usvps3522)}"
TARGET_IP="${SR_TARGET_IP:?Set SR_TARGET_IP}"
SITE_HOST="${SR_SITE_HOST:?Set SR_SITE_HOST}"
REMOTE_ROOT="${SR_REMOTE_ROOT:-/srv/smartrealm-ui-v3}"

echo "=== 1. Sanitization check (repo must not contain prod IP/host) ==="
if grep -rnF "$TARGET_IP" "$FE_DIR/src" "$FE_DIR/index.html" || grep -rnF "$SITE_HOST" "$FE_DIR/src" "$FE_DIR/index.html"; then
  echo "ERROR: Production IP or host found hardcoded in repository!"
  exit 1
fi

echo "=== 2. TypeScript check (tsconfig.app.json) & Vite production build ==="
cd "$FE_DIR"
# Block deployment on any undefined-identifier / import / syntax TS errors (TS2304/TS2552/TS2305/TS2307/TS2551/TS1xxx)
TSC_OUT="$(npx tsc -p tsconfig.app.json --noEmit 2>&1 || true)"
if echo "$TSC_OUT" | grep -E 'error TS(1[0-9]{3}|2304|2305|2307|2551|2552):'; then
  echo "ERROR: Fatal TypeScript reference/import/syntax errors detected! Aborting deploy."
  exit 1
fi
VITE_SR_TARGET_IP="$TARGET_IP" VITE_SR_SITE_HOST="$SITE_HOST" \
  npx vite build --outDir "$OUT_DIR" --emptyOutDir

echo "=== 3. Stage without sourcemaps & inject runtime index.html placeholders ==="
rm -rf "$STAGE_DIR"
mkdir -p "$STAGE_DIR"
rsync -a --exclude='*.map' "$OUT_DIR/" "$STAGE_DIR/"
python3 - "$STAGE_DIR/index.html" "$SITE_HOST" "$STAGE_DIR/sw.js" <<'PY'
import hashlib, sys, time
from pathlib import Path

p = Path(sys.argv[1])
host = sys.argv[2]
sw = Path(sys.argv[3])
s = p.read_text(encoding="utf-8")
for k, v in {
    "__MMW_GLASS_ENABLED__": "true",
    "__MMW_GLASS_CSS__": ":root{--g-dim:0.220;}",
    "__MMW_GLASS_THEME__": "graphite",
    "__MMW_DEMO_MODE__": "false",
    "https://sub.example.com": f"https://{host}",
}.items():
    s = s.replace(k, v)
p.write_text(s, encoding="utf-8")
if sw.exists():
    ver = hashlib.sha256((s + str(int(time.time()))).encode()).hexdigest()[:12]
    sw.write_text(sw.read_text(encoding="utf-8").replace("__MMW_SW_VERSION__", ver), encoding="utf-8")
PY

echo "=== 4. Atomic deploy to $SSH_HOST:$REMOTE_ROOT ==="
TAR="/tmp/smartrealm-ui-release-$$.tgz"
trap 'rm -f "$TAR"' EXIT
TAR_CREATE_FLAGS=(--no-xattrs)
if tar --help 2>&1 | grep -q -- '--no-mac-metadata'; then
  TAR_CREATE_FLAGS+=(--no-mac-metadata)
fi
COPYFILE_DISABLE=1 tar "${TAR_CREATE_FLAGS[@]}" -C "$STAGE_DIR" -czf "$TAR" .
scp -o ConnectTimeout=10 "$TAR" "$SSH_HOST:/tmp/smartrealm-ui-release.tgz"
ssh -o ConnectTimeout=10 "$SSH_HOST" "
  set -e
  rm -rf '${REMOTE_ROOT}.next'
  mkdir -p '${REMOTE_ROOT}.next'
  tar -C '${REMOTE_ROOT}.next' -xzf /tmp/smartrealm-ui-release.tgz
  rm -f /tmp/smartrealm-ui-release.tgz
  rm -rf '${REMOTE_ROOT}.prev'
  if [ -d '${REMOTE_ROOT}' ]; then mv '${REMOTE_ROOT}' '${REMOTE_ROOT}.prev'; fi
  mv '${REMOTE_ROOT}.next' '${REMOTE_ROOT}'
  chown -R caddy:caddy '${REMOTE_ROOT}' 2>/dev/null || true
"
echo "=== 5. Verify live index.html, sw.js & asset cache headers ==="
ssh -o ConnectTimeout=10 "$SSH_HOST" "
  set -e
  LOCAL_JS=\$(grep -o 'assets/index-[^\"]*\.js' '${REMOTE_ROOT}/index.html' | head -n 1)
  LIVE_JS=\$(curl -sk 'https://${SITE_HOST}/' | grep -o 'assets/index-[^\"]*\.js' | head -n 1)
  LIVE_SW=\$(curl -sk 'https://${SITE_HOST}/sw.js' | grep -o \"const VERSION = '[^']*'\" | head -n 1)
  echo \"LOCAL_JS=\$LOCAL_JS\"
  echo \"LIVE_JS=\$LIVE_JS\"
  echo \"LIVE_SW=\$LIVE_SW\"
  if [ \"\$LOCAL_JS\" != \"\$LIVE_JS\" ]; then
    echo 'ERROR: Live index.html does not match deployed bundle!'
    exit 1
  fi
"
echo "DEPLOY_UI_OK -> https://${SITE_HOST}/"
