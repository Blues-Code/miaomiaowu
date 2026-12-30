#!/usr/bin/env bash
set -euo pipefail
STATE="/run/smartrealm-cn-bridge-fails"
if curl -fsS --max-time 8 "https://mesh.example.com/agent/SHA256SUMS.txt" >/dev/null 2>&1; then
  rm -f "$STATE"
  exit 0
fi
fails=0
[ -f "$STATE" ] && fails=$(cat "$STATE" 2>/dev/null || echo 0)
fails=$((fails + 1))
echo "$fails" > "$STATE"
if [ "$fails" -ge 2 ]; then
  logger -t smartrealm-cn-bridge "Watchdog: mesh.example.com bridge failed $fails checks — restarting smartrealm-cn-bridge.service"
  systemctl restart smartrealm-cn-bridge.service || true
  rm -f "$STATE"
fi
