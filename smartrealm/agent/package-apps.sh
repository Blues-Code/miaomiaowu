#!/usr/bin/env bash
# Package real double-clickable desktop apps:
# - SmartRealm-macOS-arm64.dmg (with SmartRealm.app + AppIcon.icns + Applications symlink)
# - SmartRealm-macOS-amd64.dmg (with SmartRealm.app + AppIcon.icns + Applications symlink)
# - SmartRealm-Windows-x64.exe (GUI subsystem + embedded S icon)
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DIST="${DIST:-$DIR/dist}"
APPS_OUT="${APPS_OUT:-$DIR/dist-apps}"
VERSION="${VERSION:-1.8.1}"

rm -rf "$APPS_OUT"
mkdir -p "$APPS_OUT"

TMPDIR_WORK="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_WORK"' EXIT

# 1. Render crisp 1024x1024 灵域 · CloudRealm App Icon PNG & build AppIcon.icns
ICON_SVG="$TMPDIR_WORK/icon.svg"
cat > "$ICON_SVG" <<'SVG'
<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#1F7191"/>
      <stop offset="55%" stop-color="#124563"/>
      <stop offset="100%" stop-color="#091F31"/>
    </linearGradient>
    <linearGradient id="sheen" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.16"/>
      <stop offset="100%" stop-color="#ffffff" stop-opacity="0.0"/>
    </linearGradient>
  </defs>
  <rect x="88" y="88" width="848" height="848" rx="196" fill="url(#bg)"/>
  <rect x="88" y="88" width="848" height="420" rx="196" fill="url(#sheen)"/>
  <path d="M700 660H365c-84 0-152-66-152-148 0-72 52-133 122-145 22-86 100-149 193-149 98 0 180 71 196 164"
        fill="none" stroke="#ffffff" stroke-width="88" stroke-linecap="round" stroke-linejoin="round"/>
  <circle cx="712" cy="526" r="76" fill="#40E2BC"/>
</svg>
SVG

ICON_PNG="$TMPDIR_WORK/icon1024.png"
qlmanage -t -s 1024 -o "$TMPDIR_WORK" "$ICON_SVG" >/dev/null 2>&1 || true
if [ -f "$TMPDIR_WORK/icon.svg.png" ]; then
  mv "$TMPDIR_WORK/icon.svg.png" "$ICON_PNG"
else
  # Fallback to high-upscaled tray_mac_on.png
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
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
PLIST

  # Ad-hoc code sign so Apple Silicon executes cleanly
  codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || true

  # Add /Applications drag-and-drop shortcut inside the DMG
  ln -s /Applications "$STAGE/Applications"

  OUT_DMG="$APPS_OUT/SmartRealm-macOS-${arch}.dmg"
  echo "Creating $OUT_DMG ..."
  hdiutil create -volname "灵域 CloudRealm" -srcfolder "$STAGE" -ov -format UDZO "$OUT_DMG" >/dev/null
done

# 3. Copy icon-embedded Windows GUI executable (portable) & build custom-path NSIS Setup installer
cp "$DIST/smartrealm-agent-windows-amd64.exe" "$APPS_OUT/SmartRealm-Windows-x64.exe"

if command -v makensis >/dev/null 2>&1 && [ -f "$DIR/installer_windows.nsi" ]; then
  echo "Creating $APPS_OUT/SmartRealm-Windows-x64-Setup.exe ..."
  makensis -V2 \
    -DVERSION="$VERSION" \
    -DSRC_EXE="$DIST/smartrealm-agent-windows-amd64.exe" \
    -DICON_FILE="$DIR/icons/app_icon.ico" \
    -DOUT_FILE="$APPS_OUT/SmartRealm-Windows-x64-Setup.exe" \
    "$DIR/installer_windows.nsi"
fi

ls -lh "$APPS_OUT"
