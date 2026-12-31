#!/usr/bin/env bash
# Cross-compile zero-dependency SmartRealm Agent binaries for macOS, Linux, Windows, OpenWrt
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="${OUT:-$DIR/dist}"
mkdir -p "$OUT"

if [ -f "$DIR/scripts/sync-changelog.mjs" ] && command -v node >/dev/null 2>&1; then
  node "$DIR/scripts/sync-changelog.mjs" --check
fi

if [ -d "$DIR/../agent-ui" ]; then
  if [ ! -d "$DIR/../agent-ui/node_modules" ]; then
    echo "ERROR: $DIR/../agent-ui/node_modules is missing; run 'npm ci' in smartrealm/agent-ui first." >&2
    exit 1
  fi
  echo "Building agent-ui (Vite + TypeScript) -> ui_dist/ ..."
  (cd "$DIR/../agent-ui" && npm run build)
fi

cd "$DIR"
echo "Building macOS TUN launcher -> tunlauncher_dist/ ..."
bash "$DIR/build-tunlauncher.sh"
targets=(
  "darwin arm64"
  "darwin amd64"
  "linux amd64"
  "linux arm64"
  "windows amd64"
)

for t in "${targets[@]}"; do
  read -r goos goarch <<< "$t"
  ext=""
  cgo="0"
  extra_ld=""
  if [ "$goos" = "darwin" ]; then
    # macOS native Cocoa Menu Bar tray requires CGO (Apple Clang SDK)
    cgo="1"
    strip_flags="-s -w"
  elif [ "$goos" = "windows" ]; then
    ext=".exe"
    # Pure Go Win32 tray with -H=windowsgui so Windows never flashes a black console window.
    # Omit -s -w on Windows per Go FAQ (https://go.dev/doc/faq#virus) to avoid Defender ML false positives.
    extra_ld="-H=windowsgui"
    strip_flags=""
  else
    strip_flags="-s -w"
  fi
  out_bin="$OUT/smartrealm-agent-${goos}-${goarch}${ext}"
  echo "Building $out_bin (CGO_ENABLED=$cgo) ..."
  CGO_ENABLED="$cgo" GOOS="$goos" GOARCH="$goarch" \
    go build -trimpath -ldflags="$strip_flags $extra_ld -X main.expectedExit=${SR_TARGET_IP:-} -X main.cnEntryOrigin=${SR_CN_ENTRY_ORIGIN:-} -X main.siteOrigin=${SR_SITE_ORIGIN:-} -X main.updateOrigin=${SR_UPDATE_ORIGIN:-}" -o "$out_bin" .
done

if [ -f "$DIR/releases.json" ]; then
  cp "$DIR/releases.json" "$OUT/release-notes.json"
fi

ls -lh "$OUT"
