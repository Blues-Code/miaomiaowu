#!/usr/bin/env bash
# Checks the setuid TUN launcher on a real Mac: the interface is opened, the engine runs as you (not root), traffic
# reaches it, and everything is gone afterwards. Only the documentation network 203.0.113.0/24 is routed, so your
# normal traffic, proxy and DNS settings are not touched. Asks for the administrator password once.
#
# Usage: smartrealm/agent/scripts/test-tun-macos.sh /path/to/mihomo
#   (an installed CloudRealm has one at ~/.smartrealm-agent/core/mihomo)
set -euo pipefail
ENGINE="${1:?Usage: $0 /path/to/mihomo}"
[ "$(uname)" = Darwin ] && [ "$(id -u)" != 0 ] || { echo "Run this on a Mac as a normal user, without sudo." >&2; exit 1; }
[ -x "$ENGINE" ] || { echo "Not an executable: $ENGINE" >&2; exit 1; }
AGENT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/sr-tun-test.XXXXXX")"
ROOTDIR=""
PID=""
cleanup() {
  [ -z "$PID" ] || kill "$PID" 2>/dev/null || true
  case "$ROOTDIR" in /private/tmp/sr-tun-root.*) sudo rm -rf "$ROOTDIR" ;; esac
  rm -rf "$WORK"
}
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; [ ! -f "$WORK/log" ] || cat "$WORK/log" >&2; exit 1; }

cp "$ENGINE" "$WORK/mihomo" && chmod 755 "$WORK/mihomo"
(cd "$AGENT_DIR" && CGO_ENABLED=0 go build -trimpath -o "$WORK/launcher" ./tunlauncher)
ROOTDIR="$(mktemp -d /private/tmp/sr-tun-root.XXXXXX)"
sudo sh -c "chown root:wheel '$ROOTDIR' && chmod 755 '$ROOTDIR' && cat '$WORK/launcher' > '$ROOTDIR/launcher' && chmod 4755 '$ROOTDIR/launcher'"

EXCLUDES="$(python3 -c '
import ipaddress as i
print(",".join(str(n) for a, k in (("0.0.0.0/0", "203.0.113.0/24"), ("::/0", "2001:db8::/32"))
               for n in i.ip_network(a).address_exclude(i.ip_network(k))))')"
cat > "$WORK/config.yaml" <<'YAML'
external-controller: 127.0.0.1:0
tun:
  enable: true
  file-descriptor: 3
  stack: gVisor
  mtu: 9000
  auto-route: false
  auto-detect-interface: true
  dns-hijack:
    - any:53
dns:
  enable: true
  enhanced-mode: fake-ip
  fake-ip-range: 198.18.0.1/16
  nameserver: [127.0.0.1:1]
proxies: []
rules:
  - MATCH,REJECT
YAML

"$ROOTDIR/launcher" "$EXCLUDES" "$WORK/mihomo" -d "$WORK" -f "$WORK/config.yaml" > "$WORK/log" 2>&1 &
PID=$!
ANSWER=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
  kill -0 "$PID" 2>/dev/null || { PID=""; fail "the engine exited"; }
  ANSWER="$(dig +short +time=1 +tries=1 @203.0.113.53 example.org A 2>/dev/null | head -1 || true)"
  case "$ANSWER" in 198.18.*) break ;; esac
  sleep 0.5
done
IFACE="$(route -n get 203.0.113.53 | awk '/interface:/{print $2}')"
case "$IFACE" in utun*) ;; *) fail "203.0.113.53 is routed to '$IFACE'" ;; esac
case "$ANSWER" in 198.18.*) echo "ok: traffic reaches the engine through $IFACE" ;; *) fail "no DNS answer ('$ANSWER')" ;; esac
IDS="$(ps -o uid=,ruid=,svuid= -p "$PID" | xargs)"
ME="$(id -u)"
[ "$IDS" = "$ME $ME $ME" ] || fail "the engine still has privileges (uid ruid svuid: $IDS)"
echo "ok: the engine runs as $(id -un), not as root"
if grep -qi 'level=error' "$WORK/log"; then fail "errors in the engine log"; fi

kill "$PID"; wait "$PID" 2>/dev/null || true
PID=""
sleep 0.5
if ifconfig "$IFACE" 2>/dev/null | grep -q '198\.18\.0\.1'; then fail "$IFACE is still there"; fi
echo "ok: interface and routes are gone"
echo "TUN_LAUNCHER_OK"
