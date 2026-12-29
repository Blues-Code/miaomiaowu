#!/usr/bin/env bash
# Make the CN mirror serve the same agent version as the primary VPS. Run it after a rollback (or publish) in
# SmartRealm → 探针管理, which only switches the primary. The bundle's offline signature is checked here first.
# The previous copy on the mirror is kept as /srv/smartrealm-agent.prev. Desktop installers (.dmg / Setup.exe)
# are not versioned on the server and stay as they are.
#
# Usage: SR_SSH_HOST=primary-vps SR_CN_SSH_HOST=cn-mirror ./smartrealm/ops/sync-mirror.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SSH_HOST="${SR_SSH_HOST:?Set SR_SSH_HOST}"
CN_SSH_HOST="${SR_CN_SSH_HOST:?Set SR_CN_SSH_HOST}"

sha256_check() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum --check --strict --quiet "$1"; else shasum -a 256 --check --strict --quiet "$1"; fi
}

VERSION="$(ssh -T "$SSH_HOST" 'basename "$(readlink -f /srv/smartrealm-channel/current/files)"')"
[[ "$VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "No active version on $SSH_HOST" >&2; exit 1; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/sr-sync-mirror.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
mkdir "$WORK/bundle"
ssh -T "$SSH_HOST" "tar -C /srv/smartrealm-releases/$VERSION -czf - ." > "$WORK/bundle.tgz"
tar --no-same-owner -xzf "$WORK/bundle.tgz" -C "$WORK/bundle"

EMBEDDED_PUB="$(awk '/^[[:space:]]*(var[[:space:]]+)?releaseVerifyPubKeyHex[[:space:]]*=/{match($0,/"[^"]+"/); print substr($0,RSTART+1,RLENGTH-2); exit}' "$SCRIPT_DIR/../agent/main.go")"
go run "$SCRIPT_DIR/sign-release.go" -verify -pubhex "$EMBEDDED_PUB" -in "$WORK/bundle/SHA256SUMS.txt" -sig "$WORK/bundle/SHA256SUMS.txt.sig"
(cd "$WORK/bundle" && sha256_check SHA256SUMS.txt)

echo "Syncing $VERSION to $CN_SSH_HOST ..."
ssh -T "$CN_SSH_HOST" "set -eu
  rm -rf /srv/smartrealm-agent.next
  mkdir -p /srv/smartrealm-agent.next
  tar --no-same-owner -xzf - -C /srv/smartrealm-agent.next
  (cd /srv/smartrealm-agent.next; sha256sum --check --strict --quiet SHA256SUMS.txt)
  chmod 755 /srv/smartrealm-agent.next
  chmod 644 /srv/smartrealm-agent.next/*
  chown -R caddy:caddy /srv/smartrealm-agent.next 2>/dev/null || true
  rm -rf /srv/smartrealm-agent.prev
  if [ -d /srv/smartrealm-agent ]; then mv /srv/smartrealm-agent /srv/smartrealm-agent.prev; fi
  mv /srv/smartrealm-agent.next /srv/smartrealm-agent || { mv /srv/smartrealm-agent.prev /srv/smartrealm-agent; exit 1; }
" < "$WORK/bundle.tgz"
echo "SYNC_MIRROR_OK ($VERSION)"
