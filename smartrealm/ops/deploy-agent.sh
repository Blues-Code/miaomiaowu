#!/usr/bin/env bash
# Cross-compile, checksum, and atomically publish SmartRealm Agent binaries & installers to VPS
# Usage: SR_SSH_HOST=usvps3522 ./smartrealm/ops/deploy-agent.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
AGENT_DIR="$REPO_ROOT/smartrealm/agent"
OUT_DIR="${OUT_DIR:-$REPO_ROOT/../build/smartrealm-agent}"
SSH_HOST="${SR_SSH_HOST:?Set SR_SSH_HOST (e.g. usvps3522)}"
REMOTE_DIR="${SR_AGENT_ROOT:-/srv/smartrealm-agent}"

echo "=== 1. Cross-compile 5 platform binaries ==="
OUT="$OUT_DIR" "$AGENT_DIR/build.sh"

echo "=== 2. Copy installers/upgraders & generate SHA256SUMS.txt ==="
cp -f "$AGENT_DIR/install.sh" "$OUT_DIR/install.sh"
cp -f "$AGENT_DIR/install.ps1" "$OUT_DIR/install.ps1"
cp -f "$AGENT_DIR/upgrade.sh" "$OUT_DIR/upgrade.sh"
cp -f "$AGENT_DIR/upgrade.ps1" "$OUT_DIR/upgrade.ps1"
chmod 644 "$OUT_DIR/install.sh" "$OUT_DIR/install.ps1" "$OUT_DIR/upgrade.sh" "$OUT_DIR/upgrade.ps1"
(
  cd "$OUT_DIR"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 smartrealm-agent-* > SHA256SUMS.txt
  else
    sha256sum smartrealm-agent-* > SHA256SUMS.txt
  fi
)
cat "$OUT_DIR/SHA256SUMS.txt"

echo "=== 3. Atomic publish to $SSH_HOST:$REMOTE_DIR ==="
TAR="/tmp/smartrealm-agent-release-$$.tgz"
trap 'rm -f "$TAR"' EXIT
COPYFILE_DISABLE=1 tar -C "$OUT_DIR" -czf "$TAR" .
scp -o ConnectTimeout=10 "$TAR" "$SSH_HOST:/tmp/smartrealm-agent-release.tgz"
ssh -o ConnectTimeout=10 "$SSH_HOST" "
  set -e
  rm -rf '${REMOTE_DIR}.next'
  mkdir -p '${REMOTE_DIR}.next'
  tar -C '${REMOTE_DIR}.next' -xzf /tmp/smartrealm-agent-release.tgz
  rm -f /tmp/smartrealm-agent-release.tgz
  rm -rf '${REMOTE_DIR}.prev'
  if [ -d '${REMOTE_DIR}' ]; then mv '${REMOTE_DIR}' '${REMOTE_DIR}.prev'; fi
  mv '${REMOTE_DIR}.next' '${REMOTE_DIR}'
  chown -R caddy:caddy '${REMOTE_DIR}' 2>/dev/null || true
  chmod 755 '${REMOTE_DIR}'
  ls -lh '${REMOTE_DIR}'
"
echo "DEPLOY_AGENT_OK"
