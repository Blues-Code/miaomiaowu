#!/usr/bin/env bash
# SmartRealm Cross-Platform Agent One-Line Installer (macOS / Linux / OpenWrt)
# Verifies offline Ed25519 release signature + SHA256 before executing downloaded binary.
# Usage:
#   curl -fsSL https://sub.example.com/agent/install.sh | bash -s -- \
#     --server https://sub.example.com --token SR-xxxx --name "My Mac"
set -euo pipefail

RELEASE_PUB_HEX="8a29616a39a96386a8339eae37fb1a408c6d15fe87cead5a2426530f3616be1d"
RELEASE_PUB_PEM='-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAiilhajmpY4aoM56uN/saQIxtFf6Hzq1aJCZTDzYWvh0=
-----END PUBLIC KEY-----'

SERVER=""
TOKEN=""
NAME=""
CLASH_API=""
CLASH_SECRET=""
PROXY_URL=""
NO_RUN=0
ALLOW_DOWNGRADE="${SR_ALLOW_DOWNGRADE:-0}"

while [ $# -gt 0 ]; do
  case "$1" in
    --server) SERVER="${2:-}"; shift 2 ;;
    --token) TOKEN="${2:-}"; shift 2 ;;
    --name) NAME="${2:-}"; shift 2 ;;
    --clash-api) CLASH_API="${2:-}"; shift 2 ;;
    --clash-secret) CLASH_SECRET="${2:-}"; shift 2 ;;
    --proxy) PROXY_URL="${2:-}"; shift 2 ;;
    --no-run) NO_RUN=1; shift ;;
    --allow-downgrade) ALLOW_DOWNGRADE=1; shift ;;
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
SIG_URL="${SERVER}/agent/SHA256SUMS.txt.sig"

INSTALL_DIR="${HOME}/.local/bin"
mkdir -p "$INSTALL_DIR"
TARGET="${INSTALL_DIR}/smartrealm-agent"
WORK_DIR="$(mktemp -d "/tmp/smartrealm-install.XXXXXX")"
trap 'rm -rf "$WORK_DIR"' EXIT
TMP="${WORK_DIR}/${BIN_NAME}"
SUMS_FILE="${WORK_DIR}/SHA256SUMS.txt"
SIG_FILE="${WORK_DIR}/SHA256SUMS.txt.sig"

verify_ed25519() {
  if command -v openssl >/dev/null 2>&1 && openssl pkeyutl -help 2>&1 | grep -q -- '-rawin'; then
    printf '%s\n' "$RELEASE_PUB_PEM" > "${WORK_DIR}/release.pub"
    base64 -d < "$SIG_FILE" > "${WORK_DIR}/sig.bin" 2>/dev/null || base64 -D < "$SIG_FILE" > "${WORK_DIR}/sig.bin"
    if openssl pkeyutl -verify -pubin -inkey "${WORK_DIR}/release.pub" -rawin -in "$SUMS_FILE" -sigfile "${WORK_DIR}/sig.bin" >/dev/null 2>&1; then
      return 0
    fi
    return 1
  fi
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$RELEASE_PUB_HEX" "$SUMS_FILE" "$SIG_FILE" <<'PYEOF'
import base64, hashlib, sys
p = (1 << 255) - 19
L = (1 << 252) + 27742317777372353535851937790883648493
d = (-121665 * pow(121666, p - 2, p)) % p
I = pow(2, (p - 1) // 4, p)
def xrecover(y):
    xx = (y * y - 1) * pow(d * y * y + 1, p - 2, p) % p
    x = pow(xx, (p + 3) // 8, p)
    if (x * x - xx) % p != 0:
        x = (x * I) % p
    if (x * x - xx) % p != 0:
        raise ValueError("invalid point")
    return p - x if (x & 1) else x
By = (4 * pow(5, p - 2, p)) % p
B = (xrecover(By), By, 1, (xrecover(By) * By) % p)
def add(P, Q):
    A = ((P[1] - P[0]) * (Q[1] - Q[0])) % p
    B_ = ((P[1] + P[0]) * (Q[1] + Q[0])) % p
    C = (2 * P[3] * Q[3] * d) % p
    D = (2 * P[2] * Q[2]) % p
    E, F, G, H = (B_ - A) % p, (D - C) % p, (D + C) % p, (B_ + A) % p
    return ((E * F) % p, (G * H) % p, (F * G) % p, (E * H) % p)
def mul(P, e):
    R = (0, 1, 1, 0)
    while e > 0:
        if e & 1:
            R = add(R, P)
        P = add(P, P)
        e >>= 1
    return R
def dec(b):
    y = int.from_bytes(b, "little") & ((1 << 255) - 1)
    if y >= p:
        raise ValueError("y out of range")
    x = xrecover(y)
    if (x & 1) != (b[31] >> 7):
        x = (p - x) % p
    return (x, y, 1, (x * y) % p)
def eq(P, Q):
    return (P[0] * Q[2] - Q[0] * P[2]) % p == 0 and (P[1] * Q[2] - Q[1] * P[2]) % p == 0
pub = bytes.fromhex(sys.argv[1])
msg = open(sys.argv[2], "rb").read()
sig = base64.b64decode(open(sys.argv[3], "r").read().strip())
if len(pub) != 32 or len(sig) != 64:
    sys.exit(1)
R_enc, S_enc = sig[:32], sig[32:]
s = int.from_bytes(S_enc, "little")
if s >= L:
    sys.exit(1)
A_pt, R_pt = dec(pub), dec(R_enc)
k = int.from_bytes(hashlib.sha512(R_enc + pub + msg).digest(), "little") % L
sys.exit(0 if eq(mul(B, s), add(R_pt, mul(A_pt, k))) else 1)
PYEOF
    return $?
  fi
  echo "ERROR: No Ed25519 verifier available (need python3 or openssl 3)" >&2
  return 1
}

# Refuse replayed older releases: they are validly signed but may bring back fixed vulnerabilities.
agent_version() {
  "$1" version 2>/dev/null | sed -n 's/^smartrealm-agent v\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p' | head -n 1
}
version_older() { # version_older A B -> true if A < B
  awk -v a="$1" -v b="$2" 'BEGIN { split(a, x, "."); split(b, y, "."); for (i = 1; i <= 3; i++) { if (x[i]+0 < y[i]+0) exit 0; if (x[i]+0 > y[i]+0) exit 1 } exit 1 }'
}
check_downgrade() { # check_downgrade <verified new binary> <config file>
  local new cur
  new="$(agent_version "$1" || true)"
  if [ -z "$new" ]; then
    echo "ERROR: verified binary does not report a version; refusing to install." >&2
    return 1
  fi
  [ -x "$TARGET" ] || return 0
  cur="$(agent_version "$TARGET" || true)"
  [ -n "$cur" ] || return 0
  version_older "$new" "$cur" || return 0
  if [ "$ALLOW_DOWNGRADE" = "1" ]; then
    echo "      Downgrade v${cur} -> v${new} explicitly allowed."
    return 0
  fi
  # A deliberate admin rollback: the server confirms (device-signed request) that it publishes this version.
  if "$TARGET" release-allowed --config "$2" --version "v${new}" >/dev/null 2>&1; then
    echo "      Server confirmed rollback v${cur} -> v${new}."
    return 0
  fi
  echo "ERROR: Refusing downgrade v${cur} -> v${new}. Pass --allow-downgrade or set SR_ALLOW_DOWNGRADE=1 to override." >&2
  return 1
}

echo "[1/4] Downloading signed manifest & offline Ed25519 signature ..."
curl -fsSL "$SUM_URL" -o "$SUMS_FILE"
curl -fsSL "$SIG_URL" -o "$SIG_FILE"
if ! verify_ed25519; then
  echo "ERROR: Ed25519 offline release signature verification FAILED! Refusing to install." >&2
  exit 1
fi
echo "      Ed25519 offline signature verified OK."

echo "[2/4] Downloading ${BIN_NAME} from ${BIN_URL} ..."
curl -fsSL "$BIN_URL" -o "$TMP"

echo "[3/4] Verifying SHA256 against signed manifest ..."
EXPECTED="$(awk -v f="$BIN_NAME" '$2==f {print $1; exit}' "$SUMS_FILE")"
if [ -z "$EXPECTED" ]; then
  echo "ERROR: ${BIN_NAME} not found in signed SHA256SUMS.txt!" >&2
  exit 1
fi
if command -v shasum >/dev/null 2>&1; then
  ACTUAL="$(shasum -a 256 "$TMP" | awk '{print $1}')"
elif command -v sha256sum >/dev/null 2>&1; then
  ACTUAL="$(sha256sum "$TMP" | awk '{print $1}')"
else
  echo "ERROR: Neither shasum nor sha256sum found!" >&2
  exit 1
fi
if [ "$ACTUAL" != "$EXPECTED" ]; then
  echo "ERROR: Checksum mismatch! expected=$EXPECTED actual=$ACTUAL" >&2
  exit 1
fi
echo "      SHA256 verified OK."

STAGED="${TARGET}.new"
trap 'rm -rf "$WORK_DIR"; rm -f "$STAGED"' EXIT
mv -f "$TMP" "$STAGED"
chmod 755 "$STAGED"
check_downgrade "$STAGED" "${HOME}/.cloudrealm/config.json" || exit 1
mv -f "$STAGED" "$TARGET"
echo "      Installed to ${TARGET}"

echo "[4/4] Enrolling device with SmartRealm ..."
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
  <key>KeepAlive</key><false/>
  <key>StandardOutPath</key><string>${HOME}/.cloudrealm/agent.log</string>
  <key>StandardErrorPath</key><string>${HOME}/.cloudrealm/agent.log</string>
</dict>
</plist>
EOF
  if [ "$NO_RUN" -eq 0 ]; then
    launchctl unload "$PLIST" 2>/dev/null || true
    launchctl load -w "$PLIST"
    echo "Background LaunchAgent started! Logs: ~/.cloudrealm/agent.log"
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
    mkdir -p "${HOME}/.cloudrealm"
    systemctl --user daemon-reload && systemctl --user enable --now smartrealm-agent.service || {
      nohup "$TARGET" run >> "${HOME}/.cloudrealm/agent.log" 2>&1 &
    }
    echo "SmartRealm Agent started in background!"
  fi
elif [ "$NO_RUN" -eq 0 ]; then
  mkdir -p "${HOME}/.cloudrealm"
  nohup "$TARGET" run >> "${HOME}/.cloudrealm/agent.log" 2>&1 &
  echo "SmartRealm Agent started in background! Logs: ~/.cloudrealm/agent.log"
fi
