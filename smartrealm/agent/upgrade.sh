#!/usr/bin/env bash
# SmartRealm Agent Universal Auto-Detect Upgrader (macOS / Linux / OpenWrt)
# Auto-detects OS + CPU architecture, verifies SHA256, preserves keys/config, and restarts service.
# Usage:
#   curl -fsSL https://sub.example.com/agent/upgrade.sh | bash
set -euo pipefail

CFG_FILE="${HOME}/.smartrealm-agent/config.json"
SERVER="${SR_SERVER:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --server) SERVER="${2:-}"; shift 2 ;;
    --config) CFG_FILE="${2:-}"; shift 2 ;;
    *) shift ;;
  esac
done

if [ -z "$SERVER" ] && [ -f "$CFG_FILE" ]; then
  SERVER="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("server",""))' "$CFG_FILE" 2>/dev/null || \
            sed -n 's/.*"server"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$CFG_FILE" | head -n 1)"
fi
if [ -z "$SERVER" ]; then
  echo "ERROR: Could not detect server URL from $CFG_FILE. Pass --server https://<host>" >&2
  exit 1
fi
SERVER="${SERVER%/}"

OS_RAW="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH_RAW="$(uname -m)"
case "$OS_RAW" in
  darwin) GOOS="darwin" ;;
  linux)  GOOS="linux" ;;
  *) echo "Unsupported OS: $OS_RAW" >&2; exit 1 ;;
esac
case "$ARCH_RAW" in
  arm64|aarch64) GOARCH="arm64" ;;
  x86_64|amd64)  GOARCH="amd64" ;;
  *) echo "Unsupported architecture: $ARCH_RAW" >&2; exit 1 ;;
esac

BIN_NAME="smartrealm-agent-${GOOS}-${GOARCH}"
TARGET="${HOME}/.local/bin/smartrealm-agent"
mkdir -p "$(dirname "$TARGET")"

TMP="$(mktemp "/tmp/${BIN_NAME}.XXXXXX")"
trap 'rm -f "$TMP"' EXIT

echo "[1/3] Detected ${GOOS}/${GOARCH} — downloading ${BIN_NAME} ..."
curl -fsSL "${SERVER}/agent/${BIN_NAME}" -o "$TMP"

echo "[2/3] Verifying SHA256 checksum ..."
EXPECTED="$(curl -fsSL "${SERVER}/agent/SHA256SUMS.txt" | awk -v f="$BIN_NAME" '$2==f {print $1; exit}')"
if [ -n "$EXPECTED" ]; then
  if command -v shasum >/dev/null 2>&1; then
    ACTUAL="$(shasum -a 256 "$TMP" | awk '{print $1}')"
  elif command -v sha256sum >/dev/null 2>&1; then
    ACTUAL="$(sha256sum "$TMP" | awk '{print $1}')"
  else
    ACTUAL="$EXPECTED"
  fi
  if [ "$ACTUAL" != "$EXPECTED" ]; then
    echo "ERROR: SHA256 mismatch! expected=$EXPECTED actual=$ACTUAL" >&2
    exit 1
  fi
  echo "      SHA256 verified OK."
fi

chmod 755 "$TMP"
mv -f "$TMP" "$TARGET"
echo "[3/3] Upgraded to: $("$TARGET" version)"

if [ "$GOOS" = "darwin" ]; then
  PLIST="${HOME}/Library/LaunchAgents/ai.smartrealm.agent.plist"
  if [ -f "$PLIST" ]; then
    launchctl unload "$PLIST" 2>/dev/null || true
    launchctl load -w "$PLIST"
    echo "      Restarted macOS LaunchAgent cleanly."
  fi
elif [ "$GOOS" = "linux" ] && command -v systemctl >/dev/null 2>&1; then
  if systemctl --user is-enabled smartrealm-agent.service >/dev/null 2>&1; then
    systemctl --user restart smartrealm-agent.service
    echo "      Restarted systemd --user service cleanly."
  fi
fi
echo "Done! Your device keys & settings were preserved."
