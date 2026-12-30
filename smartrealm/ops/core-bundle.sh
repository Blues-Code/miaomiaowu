#!/usr/bin/env bash
# 准备安装包自带的内核和分流数据：从已签名的发布目录取文件，验过签名和哈希才写出。
# 每个平台一份目录：签名清单、该平台的 mihomo、GeoSite 和 Country 数据。客户端安装内核时还会再验一次签名。
#
# 用法：./smartrealm/ops/core-bundle.sh <本地目录 | https 地址> <输出目录> <平台>...
#       ./smartrealm/ops/core-bundle.sh https://sub.example.com/agent/core out darwin-arm64 windows-amd64
set -euo pipefail

[ $# -ge 3 ] || { sed -n 2,7p "$0"; exit 2; }
SRC="${1%/}" OUT="$2"; shift 2
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_DIR="$SCRIPT_DIR/../agent"
die() { echo "ERROR: $*" >&2; exit 1; }
sha256_of() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | awk '{print $1}'; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/sr-core-bundle.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
take() {
  case "$SRC" in
    https://*) curl -fsS --retry 3 --proto '=https' -o "$WORK/$1" "$SRC/$1" ;;
    *) cp "$SRC/$1" "$WORK/$1" ;;
  esac || die "取不到 $1（来源 $SRC）"
}

# 1. 签名 → 清单：签名只覆盖 core-release.txt，它写明清单的哈希。
for f in core-release.txt core-release.txt.sig SHA256SUMS.txt; do take "$f"; done
PUB="$(awk '/^[[:space:]]*(var[[:space:]]+)?releaseVerifyPubKeyHex[[:space:]]*=/{match($0,/"[^"]+"/); print substr($0,RSTART+1,RLENGTH-2); exit}' "$AGENT_DIR/main.go")"
go run "$SCRIPT_DIR/sign-release.go" -verify -pubhex "$PUB" -in "$WORK/core-release.txt" -sig "$WORK/core-release.txt.sig" >/dev/null ||
  die "签名无效：这些文件不是用客户端信任的密钥签的"
grep -q " manifest=$(sha256_of "$WORK/SHA256SUMS.txt")\$" "$WORK/core-release.txt" || die "清单和签名对不上"

# 2. 清单 → 文件
FILES=(GeoSite.dat.gz Country.mmdb.gz)
for p in "$@"; do FILES+=("mihomo-$p.gz"); done
for f in "${FILES[@]}"; do
  want="$(awk -v n="$f" '$2 == n {print $1}' "$WORK/SHA256SUMS.txt")"
  [ -n "$want" ] || die "清单里没有 $f"
  take "$f"
  [ "$(sha256_of "$WORK/$f")" = "$want" ] || die "$f 和清单里的哈希不一致"
done

for p in "$@"; do
  rm -rf "${OUT:?}/$p"
  mkdir -p "$OUT/$p"
  cp "$WORK"/{core-release.txt,core-release.txt.sig,SHA256SUMS.txt,GeoSite.dat.gz,Country.mmdb.gz} "$WORK/mihomo-$p.gz" "$OUT/$p/"
  chmod 644 "$OUT/$p"/*
  echo "CORE_BUNDLE: $OUT/$p"
done
