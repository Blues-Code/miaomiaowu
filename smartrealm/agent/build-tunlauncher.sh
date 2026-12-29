#!/usr/bin/env bash
# Build the setuid TUN launcher (tunlauncher/) that the macOS agent embeds. Pure Go, builds on any host.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
for arch in arm64 amd64; do
  CGO_ENABLED=0 GOOS=darwin GOARCH="$arch" \
    go build -trimpath -buildvcs=false -ldflags="-s -w" -o "tunlauncher_dist/$arch/tunlauncher" ./tunlauncher
done
