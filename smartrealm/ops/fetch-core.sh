#!/usr/bin/env bash
# Prepare a new engine release for agents: download the official mihomo builds and the GeoSite/Country data, check
# them, and write them with a manifest to a local directory. Nothing is published before sign-core.sh has run.
#
# Upstream publishes neither signatures nor build attestations. What is checked instead:
#   - every file has the SHA-256 GitHub lists for the release asset
#   - every engine is a mihomo build for the right system and CPU, made from the commit the version tag points to
#   - the engine for this computer reports the version and loads a configuration with the new data files
#   - the release is at least SR_CORE_MIN_AGE_DAYS (default 3) old, so a hijacked one has a chance to be noticed
# This does not protect against somebody who controls the upstream project.
#
# Usage: ./smartrealm/ops/fetch-core.sh [v1.19.36]        default: latest stable release
#        SR_SSH_HOST=primary-vps [SR_CN_SSH_HOST=cn-mirror] ./smartrealm/ops/fetch-core.sh --upload DIR
#
# --upload puts a prepared directory on the servers. Agents refuse the new files until sign-core.sh has signed them:
# installed ones keep their engine, but a first installation fails meanwhile, so sign right after uploading. The
# previous files stay in /srv/smartrealm-core.prev.
# Requires: gh (logged in), go, python3, unzip
set -euo pipefail

MIHOMO_REPO=MetaCubeX/mihomo
GEO_REPO=MetaCubeX/meta-rules-dat
APPROVED="${SR_CORE_APPROVED_FILE:-$HOME/.config/smartrealm-release-signing/core-SHA256SUMS.txt}"
OURS=(mihomo-darwin-arm64.gz mihomo-darwin-amd64.gz mihomo-linux-amd64.gz mihomo-linux-arm64.gz
  mihomo-windows-amd64.gz GeoSite.dat.gz Country.mmdb.gz)

die() { echo "ERROR: $*" >&2; exit 1; }
sha256_of() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | awk '{print $1}'; }

upload() {
  local dir="$1" host others hash name
  : "${SR_SSH_HOST:?Set SR_SSH_HOST}"
  for name in "${OURS[@]}"; do
    [ "$(awk -v n="$name" '$2 == n {print $1}' "$dir/SHA256SUMS.txt")" = "$(sha256_of "$dir/$name")" ] ||
      die "$name is missing or does not match $dir/SHA256SUMS.txt; run fetch-core.sh again"
  done
  local work
  work="$(mktemp -d "${TMPDIR:-/tmp}/sr-core-upload.XXXXXX")"
  # shellcheck disable=SC2064
  trap "rm -rf '$work'" EXIT
  # The manifest may also list files this script does not know; keep those lines.
  ssh -T "$SR_SSH_HOST" 'cat /srv/smartrealm-core/SHA256SUMS.txt 2>/dev/null || true' > "$work/current"
  others="$(awk -v ours=" ${OURS[*]} " 'NF == 2 && index(ours, " " $2 " ") == 0' "$work/current")"
  mkdir "$work/files"
  for name in "${OURS[@]}"; do cp "$dir/$name" "$work/files/"; done
  { for name in "${OURS[@]}"; do awk -v n="$name" '$2 == n' "$dir/SHA256SUMS.txt"; done; [ -z "$others" ] || echo "$others"; } > "$work/files/SHA256SUMS.txt"
  hash="$(sha256_of "$work/files/SHA256SUMS.txt")"
  for host in "$SR_SSH_HOST" ${SR_CN_SSH_HOST:+"$SR_CN_SSH_HOST"}; do
    echo "Uploading to $host ..."
    # Engines are compressed already. Everything is checked before the first file is replaced, the manifest goes last.
    COPYFILE_DISABLE=1 tar -C "$work/files" -cf - . | ssh -T "$host" "set -eu
      mkdir -p /srv/smartrealm-core
      cd /srv/smartrealm-core
      tmp=\$(mktemp -d .core-upload.XXXXXX)
      trap 'rm -rf \"\$tmp\"' EXIT
      tar --no-same-owner -xf - -C \"\$tmp\"
      echo '$hash  '\"\$tmp\"/SHA256SUMS.txt | sha256sum --check --strict --quiet -
      while read -r _ name; do [ -e \"\$tmp/\$name\" ] || ln \"\$name\" \"\$tmp/\$name\"; done < \"\$tmp\"/SHA256SUMS.txt
      (cd \"\$tmp\"; sha256sum --check --strict --quiet SHA256SUMS.txt)
      rm -rf /srv/smartrealm-core.prev
      mkdir /srv/smartrealm-core.prev
      for name in ${OURS[*]} SHA256SUMS.txt core-release.txt core-release.txt.sig; do
        [ ! -e \"\$name\" ] || ln \"\$name\" /srv/smartrealm-core.prev/
      done
      chmod 644 \"\$tmp\"/*
      chown caddy:caddy \"\$tmp\"/* 2>/dev/null || true
      for name in ${OURS[*]} SHA256SUMS.txt; do mv -f \"\$tmp/\$name\" \"\$name\"; done"
    echo "CORE_UPLOADED: $host"
  done
  echo
  echo "Changes since the last signed manifest:"
  if [ -f "$APPROVED" ]; then diff "$APPROVED" "$work/files/SHA256SUMS.txt" || true; else cat "$work/files/SHA256SUMS.txt"; fi
  echo
  echo "Not active yet, and new installations fail until this is signed. If the changes are what you expect:"
  echo "  SR_CORE_APPROVE=$hash SR_SSH_HOST=$SR_SSH_HOST${SR_CN_SSH_HOST:+ SR_CN_SSH_HOST=$SR_CN_SSH_HOST} ./smartrealm/ops/sign-core.sh"
}

if [ "${1:-}" = --upload ]; then
  [ $# -eq 2 ] && [ -f "$2/SHA256SUMS.txt" ] || die "usage: fetch-core.sh --upload DIR"
  upload "$2"
  exit 0
fi

TAG="${1:-$(gh api "repos/$MIHOMO_REPO/releases/latest" --jq .tag_name)}"
[[ "$TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "not a stable release: $TAG"
OUT="${SR_CORE_OUT:-$HOME/.cache/smartrealm-core/$TAG-$(date +%Y%m%d)}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/sr-fetch-core.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
mkdir "$WORK/dl" "$WORK/out" "$WORK/raw"

gh api "repos/$MIHOMO_REPO/releases/tags/$TAG" > "$WORK/mihomo.json"
gh api "repos/$GEO_REPO/releases/latest" > "$WORK/geo.json"
COMMIT="$(gh api "repos/$MIHOMO_REPO/commits/$TAG" --jq .sha)"
python3 - "$WORK/mihomo.json" "${SR_CORE_MIN_AGE_DAYS:-3}" <<'PY'
import datetime, json, sys
rel = json.load(open(sys.argv[1]))
if rel["draft"] or rel["prerelease"]:
    sys.exit("ERROR: not a stable release")
# The newest asset counts: files of an old release can be replaced later.
newest = max([rel["published_at"], *(a["updated_at"] for a in rel["assets"])])
age = datetime.datetime.now(datetime.timezone.utc) - datetime.datetime.fromisoformat(newest.replace("Z", "+00:00"))
print(f"{rel['tag_name']}: published {rel['published_at']}, files last changed {newest}")
if age.total_seconds() < float(sys.argv[2]) * 86400:
    sys.exit(f"ERROR: the files are only {age.total_seconds() / 86400:.1f} days old. Wait, or set SR_CORE_MIN_AGE_DAYS=0 for an urgent fix.")
PY

fetch() { # repo tag json asset
  local want got
  want="$(python3 -c 'import json,sys
print(next((a.get("digest") or "" for a in json.load(open(sys.argv[1]))["assets"] if a["name"] == sys.argv[2]), ""))' "$3" "$4")"
  [[ "$want" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "ERROR: $4 not found in $1 $2, or without a checksum" >&2; return 1; }
  gh release download "$2" -R "$1" -p "$4" -D "$WORK/dl"
  got="$(sha256_of "$WORK/dl/$4")"
  [ "sha256:$got" = "$want" ] || { echo "ERROR: $4 does not match its published checksum (just updated upstream? try again)" >&2; return 1; }
}

echo "Downloading ..."
# "compatible" is the amd64 build for every CPU; the plain one needs AVX2 and does not start on older computers.
GEO_TAG="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["tag_name"])' "$WORK/geo.json")"
pids=()
for asset in "mihomo-darwin-arm64-$TAG.gz" "mihomo-darwin-amd64-compatible-$TAG.gz" "mihomo-linux-amd64-compatible-$TAG.gz" \
  "mihomo-linux-arm64-$TAG.gz" "mihomo-windows-amd64-compatible-$TAG.zip"; do
  fetch "$MIHOMO_REPO" "$TAG" "$WORK/mihomo.json" "$asset" & pids+=($!)
done
for asset in geosite.dat country.mmdb; do
  fetch "$GEO_REPO" "$GEO_TAG" "$WORK/geo.json" "$asset" & pids+=($!)
done
failed=0
for pid in "${pids[@]}"; do wait "$pid" || failed=1; done
[ "$failed" = 0 ] || die "download incomplete, nothing written"

# Upstream .gz files are used as they are, so the hashes can be compared with the release page.
cp "$WORK/dl/mihomo-darwin-arm64-$TAG.gz" "$WORK/out/mihomo-darwin-arm64.gz"
cp "$WORK/dl/mihomo-darwin-amd64-compatible-$TAG.gz" "$WORK/out/mihomo-darwin-amd64.gz"
cp "$WORK/dl/mihomo-linux-amd64-compatible-$TAG.gz" "$WORK/out/mihomo-linux-amd64.gz"
cp "$WORK/dl/mihomo-linux-arm64-$TAG.gz" "$WORK/out/mihomo-linux-arm64.gz"
unzip -p "$WORK/dl/mihomo-windows-amd64-compatible-$TAG.zip" mihomo-windows-amd64-compatible.exe | gzip -9 -n > "$WORK/out/mihomo-windows-amd64.gz"
gzip -9 -n < "$WORK/dl/geosite.dat" > "$WORK/out/GeoSite.dat.gz"
gzip -9 -n < "$WORK/dl/country.mmdb" > "$WORK/out/Country.mmdb.gz"

for platform in darwin/arm64 darwin/amd64 linux/amd64 linux/arm64 windows/amd64; do
  os="${platform%/*}" arch="${platform#*/}"
  raw="$WORK/raw/mihomo-$os-$arch"
  gunzip -c "$WORK/out/mihomo-$os-$arch.gz" > "$raw"
  # Limits of the agent, see coreMaxGzBytes and coreMaxRawBytes in core_trust.go.
  [ "$(wc -c < "$WORK/out/mihomo-$os-$arch.gz")" -le $((64 << 20)) ] && [ "$(wc -c < "$raw")" -le $((96 << 20)) ] ||
    die "$platform: larger than agents accept"
  go version -m "$raw" > "$WORK/info" 2>/dev/null || die "$platform: not a Go program"
  has() { grep -qE "^[[:space:]]+$1\$" "$WORK/info" || die "$platform: unexpected build, missing \"$1\""; }
  has 'path[[:space:]]+github\.com/metacubex/mihomo'
  has "build[[:space:]]+GOOS=$os"
  has "build[[:space:]]+GOARCH=$arch"
  has "build[[:space:]]+vcs\\.revision=$COMMIT"
  [ "$arch" != amd64 ] || has 'build[[:space:]]+GOAMD64=v1'
  echo "  $platform ok (commit ${COMMIT:0:12})"
done

HOST_ENGINE="$WORK/raw/mihomo-$(go env GOHOSTOS)-$(go env GOHOSTARCH)"
[ -f "$HOST_ENGINE" ] || die "no engine for this computer to try out"
chmod 755 "$HOST_ENGINE"
"$HOST_ENGINE" -v | grep -qF " $TAG " || die "engine does not report version $TAG"
mkdir "$WORK/home"
cp "$WORK/dl/geosite.dat" "$WORK/home/GeoSite.dat"
cp "$WORK/dl/country.mmdb" "$WORK/home/Country.mmdb"
printf 'mode: rule\nrules:\n  - GEOSITE,cn,DIRECT\n  - GEOIP,CN,DIRECT\n  - MATCH,DIRECT\n' > "$WORK/home/config.yaml"
"$HOST_ENGINE" -t -d "$WORK/home" -f "$WORK/home/config.yaml" > "$WORK/test.log" 2>&1 ||
  { cat "$WORK/test.log" >&2; die "engine does not accept the new data files"; }
echo "  engine reports $TAG and loads the new data files"

mkdir -p "$OUT"
for name in "${OURS[@]}"; do
  echo "$(sha256_of "$WORK/out/$name")  $name"
  mv -f "$WORK/out/$name" "$OUT/$name"
done > "$WORK/SHA256SUMS.txt"
mv -f "$WORK/SHA256SUMS.txt" "$OUT/SHA256SUMS.txt"
echo
cat "$OUT/SHA256SUMS.txt"
echo
echo "CORE_PREPARED: $OUT"
echo "Next: SR_SSH_HOST=... [SR_CN_SSH_HOST=...] ./smartrealm/ops/fetch-core.sh --upload $OUT"
