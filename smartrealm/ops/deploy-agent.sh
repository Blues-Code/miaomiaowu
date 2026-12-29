#!/usr/bin/env bash
# Cross-compile, checksum, and atomically publish SmartRealm Agent binaries & installers to VPS
# Add --stage to upload an immutable candidate for the administrator to release.
# --package creates a local candidate without network access.
# Usage: SR_SSH_HOST=usvps3522 ./smartrealm/ops/deploy-agent.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
AGENT_DIR="$REPO_ROOT/smartrealm/agent"
OUT_DIR="${OUT_DIR:-$REPO_ROOT/../build/smartrealm-agent}"
mode="${1:-publish}"
case "$mode" in
  --package) ;;
  --stage|publish) SSH_HOST="${SR_SSH_HOST:?Set SR_SSH_HOST}" ;;
  *) echo "Usage: $0 [--stage|--package]" >&2; exit 2 ;;
esac
version="v$(awk '/^[[:space:]]*agentVersion[[:space:]]*=/{gsub(/"/,"",$3); print $3;exit}' "$AGENT_DIR/main.go")"
[[ "$version" =~ ^v[0-9]+[.][0-9]+[.][0-9]+$ ]] || exit 2
REMOTE_DIR="${SR_AGENT_ROOT:-/srv/smartrealm-agent}"

echo "=== 1. Cross-compile 5 platform binaries ==="
OUT="$OUT_DIR" bash "$AGENT_DIR/build.sh"

echo "=== 2. Copy installers/upgraders & generate SHA256SUMS.txt + offline Ed25519 signature ==="
cp -f "$AGENT_DIR/install.sh" "$OUT_DIR/install.sh"
cp -f "$AGENT_DIR/install.ps1" "$OUT_DIR/install.ps1"
cp -f "$AGENT_DIR/upgrade.sh" "$OUT_DIR/upgrade.sh"
cp -f "$AGENT_DIR/upgrade.ps1" "$OUT_DIR/upgrade.ps1"
chmod 644 "$OUT_DIR/install.sh" "$OUT_DIR/install.ps1" "$OUT_DIR/upgrade.sh" "$OUT_DIR/upgrade.ps1"
(
  cd "$OUT_DIR"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 smartrealm-agent-* install.sh install.ps1 upgrade.sh upgrade.ps1 > SHA256SUMS.txt
  else
    sha256sum smartrealm-agent-* install.sh install.ps1 upgrade.sh upgrade.ps1 > SHA256SUMS.txt
  fi
)
SIGNING_KEY="${SR_SIGNING_KEY:-$HOME/.config/smartrealm-release-signing/release.key}"
if [ ! -f "$SIGNING_KEY" ]; then
  echo "ERROR: Offline Ed25519 signing key not found at $SIGNING_KEY" >&2
  echo "       Generate once on your trusted release Mac via:" >&2
  echo "       go run smartrealm/ops/sign-release.go -gen -key $SIGNING_KEY -pub ${SIGNING_KEY%.key}.pub" >&2
  exit 1
fi
EMBEDDED_PUB="$(awk '/^[[:space:]]*(var[[:space:]]+)?releaseVerifyPubKeyHex[[:space:]]*=/{match($0,/"[^"]+"/); print substr($0,RSTART+1,RLENGTH-2); exit}' "$AGENT_DIR/main.go")"
go run "$SCRIPT_DIR/sign-release.go" -sign -key "$SIGNING_KEY" -in "$OUT_DIR/SHA256SUMS.txt" -out "$OUT_DIR/SHA256SUMS.txt.sig"
go run "$SCRIPT_DIR/sign-release.go" -verify -pubhex "$EMBEDDED_PUB" -in "$OUT_DIR/SHA256SUMS.txt" -sig "$OUT_DIR/SHA256SUMS.txt.sig"
chmod 644 "$OUT_DIR/SHA256SUMS.txt" "$OUT_DIR/SHA256SUMS.txt.sig"
echo "Package: $version ($OUT_DIR)"
if [ "$mode" = --package ]; then exit 0; fi
if [ "$mode" = --stage ]; then
  cd "$OUT_DIR"
TAR_CREATE_FLAGS=(--no-xattrs)
if tar --help 2>&1 | grep -q -- '--no-mac-metadata'; then
  TAR_CREATE_FLAGS+=(--no-mac-metadata)
fi
  COPYFILE_DISABLE=1 tar "${TAR_CREATE_FLAGS[@]}" -czf - smartrealm-agent-* install.sh install.ps1 upgrade.sh upgrade.ps1 SHA256SUMS.txt SHA256SUMS.txt.sig |
    ssh -T "$SSH_HOST" "set -eu
      install -d -m 755 /srv/smartrealm-releases
      install -d -m 2775 -g smartrealm-monitor /srv/smartrealm-channel
      cd /srv/smartrealm-releases
      test ! -e '$version'
      tmp=\$(mktemp -d .candidate-XXXXXXXX)
      tar --no-same-owner -xzf - -C \"\$tmp\"
      (cd \"\$tmp\"; sha256sum --check --strict SHA256SUMS.txt)
      chmod 755 \"\$tmp\"
      chmod 644 \"\$tmp\"/*
      mv -Tn \"\$tmp\" '$version'
      test ! -d \"\$tmp\""
  echo "Staged $version (Ed25519 offline-signed). Activate in SmartRealm → 探针管理."
  exit 0
fi
if ssh -T "$SSH_HOST" 'test -L /srv/smartrealm-channel/current/files'; then
  echo "Managed channel active. Use --stage, then publish from SmartRealm." >&2
  exit 1
fi

echo "=== 3. Atomic publish to $SSH_HOST:$REMOTE_DIR ==="
TAR="/tmp/smartrealm-agent-release-$$.tgz"
trap 'rm -f "$TAR"' EXIT
TAR_CREATE_FLAGS=(--no-xattrs)
if tar --help 2>&1 | grep -q -- '--no-mac-metadata'; then
  TAR_CREATE_FLAGS+=(--no-mac-metadata)
fi
COPYFILE_DISABLE=1 tar "${TAR_CREATE_FLAGS[@]}" -C "$OUT_DIR" -czf "$TAR" .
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
