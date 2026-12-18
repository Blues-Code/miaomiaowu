#!/usr/bin/env bash
# Cross-compile zero-dependency SmartRealm Agent binaries for macOS, Linux, Windows, OpenWrt
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="${OUT:-$DIR/dist}"
mkdir -p "$OUT"

cd "$DIR"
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
  [ "$goos" = "windows" ] && ext=".exe"
  out_bin="$OUT/smartrealm-agent-${goos}-${goarch}${ext}"
  echo "Building $out_bin ..."
  CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
    go build -trimpath -ldflags="-s -w -X main.expectedExit=${SR_TARGET_IP:-}" -o "$out_bin" .
done

ls -lh "$OUT"
