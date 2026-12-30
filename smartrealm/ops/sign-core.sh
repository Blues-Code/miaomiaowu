#!/usr/bin/env bash
# Offline-sign the core asset manifest (/srv/smartrealm-core/SHA256SUMS.txt) and publish core-release.txt + .sig.
# core-release.txt names the manifest hash and a serial that only grows. Agents remember the highest serial they
# have seen, so a server cannot hand out an older (vulnerable) core with its old, still valid signature.
# To go back to an older core on purpose, put its files back and approve the manifest again: it gets a new serial.
# Agents refuse core assets (mihomo / GeoSite / Country.mmdb ...) without a valid signature, so this must have
# succeeded before an agent version that enforces it is released. release-all.sh and deploy-agent.sh call it.
#
# The core binaries only exist on the server, so the signature is only worth as much as the check made here:
# a manifest that differs from the last approved one is never signed silently. The script prints the changes and
# stops; compare the hashes with a trusted source (upstream release, own build machine), then rerun with
#   SR_CORE_APPROVE=<manifest sha256 printed by the script>
#
# fetch-core.sh downloads and checks a new upstream release, uploads it and prints that value.
#
# Usage: SR_SSH_HOST=primary-vps [SR_CN_SSH_HOST=cn-mirror] ./smartrealm/ops/sign-core.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_DIR="$SCRIPT_DIR/../agent"
SSH_HOST="${SR_SSH_HOST:?Set SR_SSH_HOST}"
CN_SSH_HOST="${SR_CN_SSH_HOST:-}"
SIGNING_KEY="${SR_SIGNING_KEY:-$HOME/.config/smartrealm-release-signing/release.key}"
APPROVED="${SR_CORE_APPROVED_FILE:-$HOME/.config/smartrealm-release-signing/core-SHA256SUMS.txt}"
[ -f "$SIGNING_KEY" ] || { echo "Offline Ed25519 signing key missing: $SIGNING_KEY" >&2; exit 1; }

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1"; else sha256sum "$1"; fi | awk '{print $1}'
}

WORK="$(mktemp -d "${TMPDIR:-/tmp}/sr-sign-core.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
SUMS="$WORK/SHA256SUMS.txt"

echo "Checking core assets on $SSH_HOST ..."
ssh -T "$SSH_HOST" 'set -eu; cd /srv/smartrealm-core; sha256sum --check --strict --quiet SHA256SUMS.txt >&2; cat SHA256SUMS.txt' > "$SUMS"
grep -qE '^[a-f0-9]{64}  [A-Za-z0-9._-]+$' "$SUMS" && ! grep -qvE '^[a-f0-9]{64}  [A-Za-z0-9._-]+$' "$SUMS" ||
  { echo "Malformed core manifest on $SSH_HOST" >&2; exit 1; }
HASH="$(sha256_of "$SUMS")"

if ! cmp -s "$SUMS" "$APPROVED" && [ "${SR_CORE_APPROVE:-}" != "$HASH" ]; then
  {
    echo "Core manifest has not been approved yet. Changes since the last approved manifest:"
    if [ -f "$APPROVED" ]; then diff "$APPROVED" "$SUMS" || true; else cat "$SUMS"; fi
    echo
    echo "Compare these hashes with a trusted source, then rerun with:"
    echo "  SR_CORE_APPROVE=$HASH"
  } >&2
  exit 3
fi

# Unchanged manifest: keep the serial. Otherwise use the time, but never go below the last one (clock set back).
SERIAL="$(cat "$APPROVED.serial" 2>/dev/null || echo 0)"
[[ "$SERIAL" =~ ^[0-9]{1,12}$ ]] || { echo "Invalid serial in $APPROVED.serial" >&2; exit 1; }
if [ "$SERIAL" = 0 ] || ! cmp -s "$SUMS" "$APPROVED"; then
  NOW="$(date +%s)"
  if [ "$NOW" -gt "$SERIAL" ]; then SERIAL="$NOW"; else SERIAL=$((SERIAL + 1)); fi
fi
RELEASE="$WORK/core-release.txt"
printf 'cloudrealm-core-v1 serial=%s manifest=%s\n' "$SERIAL" "$HASH" > "$RELEASE"
# Remember it before publishing: a run that fails halfway must not lead to a reused serial.
mkdir -p "$(dirname "$APPROVED")"
echo "$SERIAL" > "$APPROVED.serial"
cp "$SUMS" "$APPROVED"

EMBEDDED_PUB="$(awk '/^[[:space:]]*(var[[:space:]]+)?releaseVerifyPubKeyHex[[:space:]]*=/{match($0,/"[^"]+"/); print substr($0,RSTART+1,RLENGTH-2); exit}' "$AGENT_DIR/main.go")"
go run "$SCRIPT_DIR/sign-release.go" -sign -key "$SIGNING_KEY" -in "$RELEASE" -out "$RELEASE.sig"
go run "$SCRIPT_DIR/sign-release.go" -verify -pubhex "$EMBEDDED_PUB" -in "$RELEASE" -sig "$RELEASE.sig"

for host in "$SSH_HOST" ${CN_SSH_HOST:+"$CN_SSH_HOST"}; do
  # The signature only fits this exact manifest, so a mirror with different assets has to be synced first.
  COPYFILE_DISABLE=1 tar -C "$WORK" -cf - core-release.txt core-release.txt.sig | ssh -T "$host" "set -eu
    cd /srv/smartrealm-core
    tmp=\$(mktemp -d .core-release.XXXXXX)
    trap 'rm -rf \"\$tmp\"' EXIT
    tar --no-same-owner -xf - -C \"\$tmp\"
    echo '$HASH  SHA256SUMS.txt' | sha256sum --check --strict --quiet - || { echo 'Core manifest differs on this host; sync /srv/smartrealm-core first' >&2; exit 1; }
    sha256sum --check --strict --quiet SHA256SUMS.txt
    chmod 644 \"\$tmp\"/*
    mv -f \"\$tmp\"/core-release.txt.sig core-release.txt.sig
    mv -f \"\$tmp\"/core-release.txt core-release.txt"
  echo "CORE_SIGNED: $host (serial $SERIAL)"
done

