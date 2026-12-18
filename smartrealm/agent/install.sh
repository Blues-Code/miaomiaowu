#!/usr/bin/env bash
# SmartRealm Cross-Platform Agent One-Line Installer (macOS / Linux / OpenWrt)
# Usage:
#   curl -fsSL https://sub.example.com/agent/install.sh | bash -s -- \
#     --server https://sub.example.com --token SR-xxxx --name "My Mac"
set -euo pipefail

SERVER=""
TOKEN=""
NAME=""
CLASH_API=""
CLASH_SECRET=""
PROXY_URL=""
NO_RUN=0

while [ $# -gt 0 ]; do
  case "$1" in
    --server) SERVER="${2:-}"; shift 2 ;;
    --token) TOKEN="${2:-}"; shift 2 ;;
    --name) NAME="${2:-}"; shift 2 ;;
    --clash-api) CLASH_API="${2:-}"; shift 2 ;;
    --clash-secret) CLASH_SECRET="${2:-}"; shift 2 ;;
    --proxy) PROXY_URL="${2:-}"; shift 2 ;;
    --no-run) NO_RUN=1; shift ;;
    *) shift ;;
  esac
done

if [ -z "$SERVER" ] || [ -z "$TOKEN" ]; then
  echo "Usage: install.sh --server https://<host> --token SR-... [--name <label>]" >&2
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
BIN_URL="${SERVER}/agent/${BIN_NAME}"
SUM_URL="${SERVER}/agent/SHA256SUMS.txt"

INSTALL_DIR="${HOME}/.local/bin"
mkdir -p "$INSTALL_DIR"
TARGET="${INSTALL_DIR}/smartrealm-agent"
TMP="$(mktemp "/tmp/${BIN_NAME}.XXXXXX")"
trap 'rm -f "$TMP"' EXIT

echo "[1/3] Downloading ${BIN_NAME} from ${BIN_URL} ..."
curl -fsSL "$BIN_URL" -o "$TMP"

echo "[2/3] Verifying SHA256 checksum ..."
EXPECTED="$(curl -fsSL "$SUM_URL" | awk -v f="$BIN_NAME" '$2==f {print $1; exit}')"
if [ -n "$EXPECTED" ]; then
  if command -v shasum >/dev/null 2>&1; then
    ACTUAL="$(shasum -a 256 "$TMP" | awk '{print $1}')"
  elif command -v sha256sum >/dev/null 2>&1; then
    ACTUAL="$(sha256sum "$TMP" | awk '{print $1}')"
  else
    ACTUAL="$EXPECTED"
  fi
  if [ "$ACTUAL" != "$EXPECTED" ]; then
    echo "ERROR: Checksum mismatch! expected=$EXPECTED actual=$ACTUAL" >&2
    exit 1
  fi
  echo "      SHA256 verified OK."
fi

chmod 755 "$TMP"
mv -f "$TMP" "$TARGET"
echo "      Installed to ${TARGET}"

echo "[3/3] Enrolling device with SmartRealm ..."
ENROLL_ARGS=(enroll --server "$SERVER" --token "$TOKEN")
[ -n "$NAME" ] && ENROLL_ARGS+=(--name "$NAME")
[ -n "$CLASH_API" ] && ENROLL_ARGS+=(--clash-api "$CLASH_API")
[ -n "$CLASH_SECRET" ] && ENROLL_ARGS+=(--clash-secret "$CLASH_SECRET")
[ -n "$PROXY_URL" ] && ENROLL_ARGS+=(--proxy "$PROXY_URL")
"$TARGET" "${ENROLL_ARGS[@]}"

if [ "$GOOS" = "darwin" ]; then
  PLIST="${HOME}/Library/LaunchAgents/ai.smartrealm.agent.plist"
  mkdir -p "$(dirname "$PLIST")"
  cat <<EOF > "$PLIST"
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>ai.smartrealm.agent</string>
  <key>ProgramArguments</key>
  <array><string>${TARGET}</string><string>run</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${HOME}/.smartrealm-agent/agent.log</string>
  <key>StandardErrorPath</key><string>${HOME}/.smartrealm-agent/agent.log</string>
</dict>
</plist>
EOF
  if [ "$NO_RUN" -eq 0 ]; then
    launchctl unload "$PLIST" 2>/dev/null || true
    launchctl load -w "$PLIST"
    echo "Background LaunchAgent started! Logs: ~/.smartrealm-agent/agent.log"
  fi
elif [ "$GOOS" = "linux" ] && command -v systemctl >/dev/null 2>&1 && [ -d "${HOME}/.config/systemd/user" -o -n "${XDG_RUNTIME_DIR:-}" ]; then
  UNIT_DIR="${HOME}/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  cat <<EOF > "${UNIT_DIR}/smartrealm-agent.service"
[Unit]
Description=SmartRealm Cross-Platform Agent
After=network-online.target

[Service]
ExecStart=${TARGET} run
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
EOF
  if [ "$NO_RUN" -eq 0 ]; then
    systemctl --user daemon-reload && systemctl --user enable --now smartrealm-agent.service || {
      nohup "$TARGET" run >> "${HOME}/.smartrealm-agent/agent.log" 2>&1 &
    }
    echo "SmartRealm Agent started in background!"
  fi
elif [ "$NO_RUN" -eq 0 ]; then
  nohup "$TARGET" run >> "${HOME}/.smartrealm-agent/agent.log" 2>&1 &
  echo "SmartRealm Agent started in background! Logs: ~/.smartrealm-agent/agent.log"
fi
