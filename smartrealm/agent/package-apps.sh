#!/usr/bin/env bash
# Package real double-clickable desktop apps:
# - CloudRealm-macOS-arm64.dmg (with 灵域.app + AppIcon.icns + Applications symlink)
# - CloudRealm-macOS-amd64.dmg (with 灵域.app + AppIcon.icns + Applications symlink)
# - CloudRealm-Windows-x64-Setup.exe (NSIS custom-path installer) & CloudRealm-Windows-x64.exe (portable)
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DIST="${DIST:-$DIR/dist}"
APPS_OUT="${APPS_OUT:-$DIR/dist-apps}"
DEFAULT_VERSION="$(sed -n 's/^[[:space:]]*agentVersion[[:space:]]*=[[:space:]]*"\([^"]*\)".*/\1/p' "$DIR/main.go" | head -n 1)"
VERSION="${VERSION:-${DEFAULT_VERSION:-2.5.0}}"

# 安装包自带的内核和分流数据从哪里取：已签名的本地目录，或 https 地址（例如 https://sub.example.com/agent/core）。
# 必须明确给出，否则很容易发出一份断网装不上的安装包；确实不带时写 none。
CORE_SRC="${SR_CORE_BUNDLE_SRC:?Set SR_CORE_BUNDLE_SRC to the signed core assets (directory or https URL), or none}"

rm -rf "$APPS_OUT"
mkdir -p "$APPS_OUT"

TMPDIR_WORK="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_WORK"' EXIT

if [ "$CORE_SRC" != none ]; then
  bash "$DIR/../ops/core-bundle.sh" "$CORE_SRC" "$TMPDIR_WORK/core" darwin-arm64 darwin-amd64 windows-amd64
fi

# 1. Use pre-rendered transparent 1024x1024 灵域 · CloudRealm App Icon PNG to build AppIcon.icns
ICON_PNG="$TMPDIR_WORK/icon1024.png"
if [ -f "$DIR/icons/app_icon.png" ]; then
  cp "$DIR/icons/app_icon.png" "$ICON_PNG"
else
  sips -z 1024 1024 "$DIR/icons/tray_mac_on.png" --out "$ICON_PNG" >/dev/null
fi

ICONSET="$TMPDIR_WORK/AppIcon.iconset"
mkdir -p "$ICONSET"
for sz in 16 32 128 256 512; do
  sips -z "$sz" "$sz" "$ICON_PNG" --out "$ICONSET/icon_${sz}x${sz}.png" >/dev/null
  sz2=$((sz * 2))
  sips -z "$sz2" "$sz2" "$ICON_PNG" --out "$ICONSET/icon_${sz}x${sz}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$TMPDIR_WORK/AppIcon.icns"

sign_app() {
  # Sign with persistent Code Signing certificate so macOS TCC (Accessibility + Screen Recording)
  # preserves permissions permanently across every future upgrade (never falls back to cdhash-only ad-hoc
  # unless no certificate is installed on the build host).
  SIGN_SHA1="${SR_MAC_SIGN_SHA1:-}"
  if [ -z "$SIGN_SHA1" ]; then
    SIGN_SHA1="$(security find-identity -p codesigning 2>/dev/null | awk '/"SmartRealm Code Signing"/{print $2; exit}')"
  fi
  if [ -n "$SIGN_SHA1" ]; then
    SIGN_SHA1_LOWER="$(echo "$SIGN_SHA1" | tr '[:upper:]' '[:lower:]')"
    codesign --force --deep --sign "$SIGN_SHA1" --identifier "ai.smartrealm.app" \
      -r="designated => identifier \"ai.smartrealm.app\" and certificate leaf = H\"$SIGN_SHA1_LOWER\"" \
      "$APP"
    codesign --verify --deep --strict "$APP"
  else
    codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || true
  fi
}

# 2. Build SmartRealm.app + .dmg for macOS arm64 & amd64
for arch in arm64 amd64; do
  BIN="$DIST/smartrealm-agent-darwin-$arch"
  [ -f "$BIN" ] || { echo "Missing $BIN"; exit 1; }

  STAGE="$TMPDIR_WORK/dmg-$arch"
  APP="$STAGE/灵域.app"
  mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
  cp "$BIN" "$APP/Contents/MacOS/SmartRealm"
  chmod 755 "$APP/Contents/MacOS/SmartRealm"
  cp "$TMPDIR_WORK/AppIcon.icns" "$APP/Contents/Resources/AppIcon.icns"
  for lproj in zh-Hans.lproj zh_CN.lproj en.lproj Base.lproj; do
    mkdir -p "$APP/Contents/Resources/$lproj"
    printf '"CFBundleDisplayName" = "灵域";\n"CFBundleName" = "灵域";\n' > "$APP/Contents/Resources/$lproj/InfoPlist.strings"
  done

  cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>灵域</string>
  <key>CFBundleExecutable</key>
  <string>SmartRealm</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>ai.smartrealm.app</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>灵域</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${VERSION}</string>
  <key>LSHasLocalizedDisplayName</key>
  <true/>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
PLIST

  sign_app

  # Also archive the pre-signed 灵域.app bundle for macOS hot-upgrades so target Macs
  # swap the signed bundle atomically without ever re-signing ad-hoc (preserving TCC forever).
  APP_TAR="$DIST/smartrealm-app-darwin-${arch}.tar.gz"
  COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -C "$STAGE" -czf "$APP_TAR" "灵域.app"

  # 只有首次安装的 DMG 带内核。上面的热更新包不带：已经装好的电脑用不到，每次更新要多下载近 30 MB。
  # 放进去之后要重新签名，否则系统会判定应用被改动过。
  if [ "$CORE_SRC" != none ]; then
    cp -R "$TMPDIR_WORK/core/darwin-$arch" "$APP/Contents/Resources/core-bundle"
    sign_app
  fi

  # Add /Applications drag-and-drop shortcut inside the DMG
  ln -s /Applications "$STAGE/Applications"

  OUT_DMG="$APPS_OUT/CloudRealm-macOS-${arch}.dmg"
  echo "Creating $OUT_DMG ..."
  hdiutil create -volname "灵域 CloudRealm" -srcfolder "$STAGE" -ov -format UDZO "$OUT_DMG" >/dev/null
done

# 3. Copy icon-embedded Windows GUI executable (portable) & build custom-path NSIS Setup installer
cp "$DIST/smartrealm-agent-windows-amd64.exe" "$APPS_OUT/CloudRealm-Windows-x64.exe"

if command -v makensis >/dev/null 2>&1 && [ -f "$DIR/installer_windows.nsi" ]; then
  echo "Creating $APPS_OUT/CloudRealm-Windows-x64-Setup.exe ..."
  NSIS_CORE=()
  [ "$CORE_SRC" = none ] || NSIS_CORE=(-DCORE_BUNDLE="$TMPDIR_WORK/core/windows-amd64")
  makensis -V2 \
    ${NSIS_CORE[@]+"${NSIS_CORE[@]}"} \
    -DVERSION="$VERSION" \
    -DSRC_EXE="$DIST/smartrealm-agent-windows-amd64.exe" \
    -DICON_FILE="$DIR/icons/app_icon.ico" \
    -DOUT_FILE="$APPS_OUT/CloudRealm-Windows-x64-Setup.exe" \
    "$DIR/installer_windows.nsi"
fi

ls -lh "$APPS_OUT"
