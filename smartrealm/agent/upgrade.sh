#!/usr/bin/env bash
# SmartRealm Agent Universal Auto-Detect Upgrader (macOS / Linux / OpenWrt)
# Verifies offline Ed25519 release signature + SHA256 before replacing binary, preserves keys/config, and restarts service.
# Usage:
#   curl -fsSL https://sub.example.com/agent/upgrade.sh | bash
set -euo pipefail

RELEASE_PUB_HEX="8a29616a39a96386a8339eae37fb1a408c6d15fe87cead5a2426530f3616be1d"
RELEASE_PUB_PEM='-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAiilhajmpY4aoM56uN/saQIxtFf6Hzq1aJCZTDzYWvh0=
-----END PUBLIC KEY-----'

CFG_FILE="${HOME}/.cloudrealm/config.json"
if [ ! -f "$CFG_FILE" ] && [ -f "${HOME}/.smartrealm-agent/config.json" ]; then
  CFG_FILE="${HOME}/.smartrealm-agent/config.json"
fi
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

WORK_DIR="$(mktemp -d "/tmp/smartrealm-upgrade.XXXXXX")"
trap 'rm -rf "$WORK_DIR"' EXIT
TMP="${WORK_DIR}/${BIN_NAME}"
SUMS_FILE="${WORK_DIR}/SHA256SUMS.txt"
SIG_FILE="${WORK_DIR}/SHA256SUMS.txt.sig"

verify_ed25519() {
  # 1. Prefer already-installed trusted agent binary if it supports verify-release (v0.3.1+)
  if [ -x "$TARGET" ] && "$TARGET" verify-release --sums "$SUMS_FILE" --sig "$SIG_FILE" >/dev/null 2>&1; then
    return 0
  fi
  # 2. Try OpenSSL 3.x (Linux / Homebrew OpenSSL)
  if command -v openssl >/dev/null 2>&1 && openssl pkeyutl -help 2>&1 | grep -q -- '-rawin'; then
    printf '%s\n' "$RELEASE_PUB_PEM" > "${WORK_DIR}/release.pub"
    base64 -d < "$SIG_FILE" > "${WORK_DIR}/sig.bin" 2>/dev/null || base64 -D < "$SIG_FILE" > "${WORK_DIR}/sig.bin"
    if openssl pkeyutl -verify -pubin -inkey "${WORK_DIR}/release.pub" -rawin -in "$SUMS_FILE" -sigfile "${WORK_DIR}/sig.bin" >/dev/null 2>&1; then
      return 0
    fi
    return 1
  fi
  # 3. Built-in pure-Python3 RFC 8032 Ed25519 verifier (zero external deps, works on stock macOS & Linux)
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
  echo "ERROR: No Ed25519 verifier available (need python3, openssl 3, or smartrealm-agent >= 0.3.1)" >&2
  return 1
}

echo "[1/4] Downloading signed manifest & offline Ed25519 signature ..."
curl -fsSL "${SERVER}/agent/SHA256SUMS.txt" -o "$SUMS_FILE"
curl -fsSL "${SERVER}/agent/SHA256SUMS.txt.sig" -o "$SIG_FILE"
if ! verify_ed25519; then
  echo "ERROR: Ed25519 offline release signature verification FAILED! Refusing to upgrade." >&2
  exit 1
fi
echo "      Ed25519 offline signature verified OK."

echo "[2/4] Detected ${GOOS}/${GOARCH} — downloading ${BIN_NAME} ..."
curl -fsSL "${SERVER}/agent/${BIN_NAME}" -o "$TMP"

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
  echo "ERROR: SHA256 mismatch! expected=$EXPECTED actual=$ACTUAL" >&2
  exit 1
fi
echo "      SHA256 verified OK."

chmod 755 "$TMP"
mv -f "$TMP" "$TARGET"
echo "[4/4] Upgraded to: $("$TARGET" version)"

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
echo "Done! Offline Ed25519 signature verified; your device keys & settings were preserved."
