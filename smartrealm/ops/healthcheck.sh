#!/usr/bin/env bash
# One-click health check for SmartRealm VPS stack
# Usage: SR_SSH_HOST=usvps3522 ./smartrealm/ops/healthcheck.sh
set -euo pipefail

SSH_HOST="${SR_SSH_HOST:?Set SR_SSH_HOST (e.g. usvps3522)}"

ssh -o ConnectTimeout=10 "$SSH_HOST" '
set -e
echo "=== 1. Systemd Services ==="
for svc in caddy smartrealm-overview smartrealm-notifier smartrealm-sampler; do
  st=$(systemctl is-active "${svc}.service" || true)
  printf "  %-28s %s\n" "${svc}.service" "$st"
  [ "$st" = "active" ] || exit 1
done

echo "=== 2. Systemd Timers ==="
for tmr in smartrealm-traffic smartrealm-backup; do
  st=$(systemctl is-active "${tmr}.timer" || true)
  printf "  %-28s %s\n" "${tmr}.timer" "$st"
done

echo "=== 3. Docker Containers ==="
docker ps --format "  {{.Names}}\t{{.Status}}" | grep -E "miaomiaowu|3xui"

echo "=== 4. Unix Sockets & Runtime Files ==="
for sock in /var/lib/smartrealm-monitor/notify.sock /var/lib/smartrealm-monitor/request.sock; do
  [ -S "$sock" ] && echo "  OK socket: $sock" || { echo "  MISSING socket: $sock"; exit 1; }
done
[ -f /var/lib/smartrealm-monitor/devices.json ] && echo "  OK registry: /var/lib/smartrealm-monitor/devices.json"
{ [ -f /etc/smartrealm-notifier.key ] || [ -f /var/lib/smartrealm-notifier/notifier.key ]; } && echo "  OK notifier key"

echo "=== 5. Latest Encrypted Backup ==="
ls -lh /var/backups/smartrealm/smartrealm-*.tar.gz.enc 2>/dev/null | tail -n 3 || echo "  No backup found yet"

echo "=== 6. Host Load & Memory ==="
uptime
free -h | awk "NR<=2"
'

echo "=== 7. Caddy CLOSE-WAIT ==="
ssh -o ConnectTimeout=10 "$SSH_HOST" 'ss -Htanp state close-wait' | "$(dirname "${BASH_SOURCE[0]}")/check-close-wait.sh"
echo "HEALTHCHECK_ALL_GREEN"
