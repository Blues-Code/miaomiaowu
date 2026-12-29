#!/usr/bin/env bash
# Unified one-command SmartRealm Agent release pipeline:
# 1. Sync & validate CHANGELOG.md / releases.json
# 2. Run Go unit tests & agent-ui TypeScript/Vite build
# 3. Cross-compile 5 platform binaries & package signed macOS DMGs + Windows Setup.exe
# 4. Generate SHA256SUMS.txt + offline Ed25519 signature & verify against embedded pubkey
# 5. Atomic publish to primary VPS (/srv/smartrealm-releases + agent_publish + /srv/smartrealm-agent symlink + /srv/smartrealm-core installers)
# 6. Auto-prune old releases on primary VPS (keeps KEEP_RELEASES newest + active/previous) to prevent disk exhaustion
# 7. Atomic sync hot-update bundle + installers to CN mirror (when SR_CN_SSH_HOST is set)
# 8. End-to-end live HTTPS verification on both mirrors
#
# Example:
#   SR_SSH_HOST=primary-vps SR_CN_SSH_HOST=cn-mirror \
#   SR_TARGET_IP=203.0.113.10 SR_SITE_ORIGIN=https://sub.example.com SR_CN_ENTRY_ORIGIN=https://mesh.example.net \
#   ./smartrealm/ops/release-all.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
AGENT_DIR="$REPO_ROOT/smartrealm/agent"
DIST_DIR="$AGENT_DIR/dist"
APPS_DIR="$AGENT_DIR/dist-apps"

SSH_HOST="${SR_SSH_HOST:?Set SR_SSH_HOST}"
CN_SSH_HOST="${SR_CN_SSH_HOST:-}"
SITE_ORIGIN="${SR_SITE_ORIGIN:?Set SR_SITE_ORIGIN (e.g. https://sub.example.com)}"
CN_ENTRY_ORIGIN="${SR_CN_ENTRY_ORIGIN:-}"
TARGET_IP="${SR_TARGET_IP:?Set SR_TARGET_IP}"
SIGNING_KEY="${SR_SIGNING_KEY:-$HOME/.config/smartrealm-release-signing/release.key}"
KEEP_RELEASES="${KEEP_RELEASES:-5}"
PUBLISH_ACTOR="${SR_PUBLISH_ACTOR:-admin}"

VERSION="v$(awk '/^[[:space:]]*agentVersion[[:space:]]*=/{gsub(/"/,"",$3); print $3; exit}' "$AGENT_DIR/main.go")"
[[ "$VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Invalid agentVersion: $VERSION" >&2; exit 2; }
[ -f "$SIGNING_KEY" ] || { echo "Offline Ed25519 signing key missing: $SIGNING_KEY" >&2; exit 1; }

echo "=== [1/7] Sync changelog & run Go unit tests ($VERSION) ==="
node "$AGENT_DIR/scripts/sync-changelog.mjs"
(cd "$AGENT_DIR" && go test ./...)

echo "=== [2/7] Cross-compile 5 platform binaries & build agent-ui ==="
OUT="$DIST_DIR" \
SR_TARGET_IP="$TARGET_IP" \
SR_CN_ENTRY_ORIGIN="$CN_ENTRY_ORIGIN" \
SR_SITE_ORIGIN="$SITE_ORIGIN" \
bash "$AGENT_DIR/build.sh"

echo "=== [3/7] Package signed macOS DMGs, .app tarballs & Windows installers ==="
DIST="$DIST_DIR" APPS_OUT="$APPS_DIR" bash "$AGENT_DIR/package-apps.sh"

echo "=== [4/7] Copy installers, checksum & offline Ed25519 sign ==="
cp -f "$AGENT_DIR/install.sh" "$AGENT_DIR/install.ps1" "$AGENT_DIR/upgrade.sh" "$AGENT_DIR/upgrade.ps1" "$DIST_DIR/"
chmod 644 "$DIST_DIR/install.sh" "$DIST_DIR/install.ps1" "$DIST_DIR/upgrade.sh" "$DIST_DIR/upgrade.ps1"
(
  cd "$DIST_DIR"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 smartrealm-agent-* smartrealm-app-darwin-*.tar.gz install.sh install.ps1 upgrade.sh upgrade.ps1 release-notes.json > SHA256SUMS.txt
  else
    sha256sum smartrealm-agent-* smartrealm-app-darwin-*.tar.gz install.sh install.ps1 upgrade.sh upgrade.ps1 release-notes.json > SHA256SUMS.txt
  fi
)
EMBEDDED_PUB="$(awk '/^[[:space:]]*(var[[:space:]]+)?releaseVerifyPubKeyHex[[:space:]]*=/{match($0,/"[^"]+"/); print substr($0,RSTART+1,RLENGTH-2); exit}' "$AGENT_DIR/main.go")"
go run "$SCRIPT_DIR/sign-release.go" -sign -key "$SIGNING_KEY" -in "$DIST_DIR/SHA256SUMS.txt" -out "$DIST_DIR/SHA256SUMS.txt.sig"
go run "$SCRIPT_DIR/sign-release.go" -verify -pubhex "$EMBEDDED_PUB" -in "$DIST_DIR/SHA256SUMS.txt" -sig "$DIST_DIR/SHA256SUMS.txt.sig"
chmod 644 "$DIST_DIR/SHA256SUMS.txt" "$DIST_DIR/SHA256SUMS.txt.sig"

TAR_CREATE_FLAGS=(--no-xattrs)
if tar --help 2>&1 | grep -q -- '--no-mac-metadata'; then
  TAR_CREATE_FLAGS+=(--no-mac-metadata)
fi

echo "=== [5/7] Publish $VERSION + installers to primary ($SSH_HOST) & prune old releases (keep $KEEP_RELEASES) ==="
(
  cd "$DIST_DIR"
  COPYFILE_DISABLE=1 tar "${TAR_CREATE_FLAGS[@]}" -czf - smartrealm-agent-* smartrealm-app-darwin-*.tar.gz install.sh install.ps1 upgrade.sh upgrade.ps1 release-notes.json SHA256SUMS.txt SHA256SUMS.txt.sig
) | ssh -T "$SSH_HOST" "set -eu
  install -d -m 755 /srv/smartrealm-releases
  cd /srv/smartrealm-releases
  rm -rf '$VERSION' .cand-'$VERSION'-*
  tmp=\$(mktemp -d .cand-'$VERSION'-XXXXXXXX)
  tar --no-same-owner -xzf - -C \"\$tmp\"
  (cd \"\$tmp\"; sha256sum --check --strict SHA256SUMS.txt)
  chmod 755 \"\$tmp\"
  chmod 644 \"\$tmp\"/*
  mv -Tn \"\$tmp\" '$VERSION'
  python3 - <<'PY'
import pathlib, shutil, sys
sys.path.insert(0, '/usr/local/lib')
import agent_releases
st = agent_releases.state()
if st.get('active') != '$VERSION':
    res = agent_releases.manage({'username': '$PUBLISH_ACTOR', 'is_admin': True}, {'action': 'agent_publish', 'version': '$VERSION', 'revision': st['revision']})
    print('PRIMARY_ACTIVATE:', res.get('active'), 'prev:', res.get('previous'))
else:
    print('PRIMARY_ALREADY_ACTIVE:', '$VERSION')
st2 = agent_releases.state()
protected = {st2.get('active'), st2.get('previous')}
root = pathlib.Path('/srv/smartrealm-releases')
def ver_key(p):
    out = []
    for x in p.name.lstrip('v').split('.'):
        try: out.append(int(x))
        except: out.append(0)
    return tuple(out)
dirs = sorted([p for p in root.iterdir() if p.is_dir() and p.name.startswith('v')], key=ver_key, reverse=True)
keep = set(p.name for p in dirs[:int('$KEEP_RELEASES')]) | {x for x in protected if x}
pruned = []
for p in dirs:
    if p.name not in keep:
        shutil.rmtree(p)
        pruned.append(p.name)
if pruned:
    print('PRUNED_OLD_RELEASES:', pruned)
PY
  ln -sfn '/srv/smartrealm-releases/$VERSION' /srv/smartrealm-agent
"

# Sync desktop DMG & Windows Setup installers to primary /srv/smartrealm-core
(
  cd "$APPS_DIR"
  COPYFILE_DISABLE=1 tar "${TAR_CREATE_FLAGS[@]}" -czf - CloudRealm-macOS-arm64.dmg CloudRealm-macOS-amd64.dmg CloudRealm-Windows-x64-Setup.exe CloudRealm-Windows-x64.exe
) | ssh -T "$SSH_HOST" "set -eu
  install -d -m 755 /srv/smartrealm-core
  tar --no-same-owner -xzf - -C /srv/smartrealm-core
  chmod 644 /srv/smartrealm-core/CloudRealm-macOS-*.dmg /srv/smartrealm-core/CloudRealm-Windows-x64-Setup.exe
  chmod 755 /srv/smartrealm-core/CloudRealm-Windows-x64.exe
  chown -R caddy:caddy /srv/smartrealm-core 2>/dev/null || true
"

if [ -n "$CN_SSH_HOST" ]; then
  echo "=== [6/7] Sync $VERSION + installers to CN mirror ($CN_SSH_HOST) ==="
  ssh_tar_retry() {
    local src_dir="$1"
    local remote_cmd="$2"
    shift 2
    local attempt=1
    while [ "$attempt" -le 3 ]; do
      if (cd "$src_dir" && COPYFILE_DISABLE=1 tar "${TAR_CREATE_FLAGS[@]}" -czf - "$@") | ssh -T -o ConnectTimeout=15 -o ServerAliveInterval=15 "$CN_SSH_HOST" "$remote_cmd"; then
        return 0
      fi
      echo "  [retry $attempt/3] CN mirror transfer interrupted; retrying in 3s..." >&2
      attempt=$((attempt + 1))
      sleep 3
    done
    return 1
  }
  ssh_tar_retry "$DIST_DIR" "set -eu
    rm -rf /srv/smartrealm-agent.next
    mkdir -p /srv/smartrealm-agent.next
    tar --no-same-owner -xzf - -C /srv/smartrealm-agent.next
    (cd /srv/smartrealm-agent.next; sha256sum --check --strict SHA256SUMS.txt)
    chmod 755 /srv/smartrealm-agent.next
    chmod 644 /srv/smartrealm-agent.next/*
    rm -rf /srv/smartrealm-agent.prev
    if [ -d /srv/smartrealm-agent ]; then mv /srv/smartrealm-agent /srv/smartrealm-agent.prev; fi
    mv /srv/smartrealm-agent.next /srv/smartrealm-agent
    chown -R caddy:caddy /srv/smartrealm-agent 2>/dev/null || true
  " \
    smartrealm-agent-darwin-arm64 smartrealm-agent-darwin-amd64 \
    smartrealm-agent-linux-amd64 smartrealm-agent-linux-arm64 \
    smartrealm-agent-windows-amd64.exe \
    smartrealm-app-darwin-arm64.tar.gz smartrealm-app-darwin-amd64.tar.gz \
    install.sh install.ps1 upgrade.sh upgrade.ps1 release-notes.json SHA256SUMS.txt SHA256SUMS.txt.sig
  sleep 2
  ssh_tar_retry "$APPS_DIR" "set -eu
    install -d -m 755 /srv/smartrealm-core
    tar --no-same-owner -xzf - -C /srv/smartrealm-core
    chmod 644 /srv/smartrealm-core/CloudRealm-macOS-*.dmg /srv/smartrealm-core/CloudRealm-Windows-x64-Setup.exe
    chmod 755 /srv/smartrealm-core/CloudRealm-Windows-x64.exe
    chown -R caddy:caddy /srv/smartrealm-core 2>/dev/null || true
  " CloudRealm-macOS-arm64.dmg CloudRealm-macOS-amd64.dmg CloudRealm-Windows-x64-Setup.exe CloudRealm-Windows-x64.exe
else
  echo "=== [6/7] Skipping CN mirror (SR_CN_SSH_HOST not set) ==="
fi

echo "=== [7/7] Live HTTPS verification ==="
curl -fsS "${SITE_ORIGIN%/}/agent/release-notes.json" | python3 -c "import sys,json; v=json.load(sys.stdin)['releases'][0]['version']; print('PRIMARY_LIVE:', v); assert v=='$VERSION', f'expected $VERSION got {v}'"
if [ -n "$CN_ENTRY_ORIGIN" ]; then
  curl -fsS "${CN_ENTRY_ORIGIN%/}/agent/release-notes.json" | python3 -c "import sys,json; v=json.load(sys.stdin)['releases'][0]['version']; print('CN_LIVE:', v); assert v=='$VERSION', f'expected $VERSION got {v}'"
fi
echo "RELEASE_ALL_OK ($VERSION)"
