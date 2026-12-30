#!/usr/bin/env bash
# 核对线上脚本与仓库是否一致，只读。逐个文件给出：一致 / 旧版（对应哪次提交）/ 仓库里没有这个版本 / 缺失。
# Usage: SR_SSH_HOST=usvps3522 ./smartrealm/ops/check-deployed.sh
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
SSH_HOST="${SR_SSH_HOST:?Set SR_SSH_HOST (e.g. usvps3522)}"
APP=/opt/smartrealm-miaomiaowu

paths="$(
  for f in smartrealm-overview smartrealm-notifier agent_releases alert_store computer_hw operations \
           security_telemetry smartrealm_access smartrealm_devices smartrealm_sites; do
    echo "server/$f.py /usr/local/lib/$f.py"
  done
  for f in sampler.py usage.py quality.py; do echo "server/$f $APP/$f"; done
  echo "server/smartrealm-backup.sh /usr/local/sbin/smartrealm-backup.sh"
  for f in systemd/*.service systemd/*.timer; do echo "$f /etc/systemd/system/${f#systemd/}"; done
  echo "systemd/smartrealm.tmpfiles.conf /etc/tmpfiles.d/smartrealm.conf"
)"
# 输出「哈希  路径」；git hash-object 的算法就是带长度前缀的 SHA-1，这样能直接在提交历史里查。
remote="$(cut -d' ' -f2 <<<"$paths" | ssh -o ConnectTimeout=10 "$SSH_HOST" 'python3 -c "
import hashlib, sys
for p in sys.stdin.read().split():
    try: b = open(p, \"rb\").read()
    except FileNotFoundError: print(\"missing\", p); continue
    except OSError: print(\"unreadable\", p); continue
    print(hashlib.sha1(b\"blob %d\\0\" % len(b) + b).hexdigest(), p)
"')"

# 历史上每个版本的内容哈希和引入它的提交，已删除的 smartrealm/server 目录也算在内
history="$(git log --all --reverse --no-renames --raw --no-abbrev --date=short --format='@ %h %ad' -- "$(git rev-parse --show-toplevel)/smartrealm" |
  awk '$1 == "@" { c = substr($2, 1, 9) " " $3; next } NF { print $4, c }')"

differ=0
while read -r file path; do
  have="$(awk -v p="$path" '$2 == p { print $1 }' <<<"$remote")"
  if [ "$have" = "$(git hash-object "$file")" ]; then
    result="一致"
  else
    differ=1
    case "$have" in
      missing) result="缺失" ;;
      unreadable | "") result="读不到（换有权限的账号再试）" ;;
      *)
        commit="$(awk -v h="$have" '$1 == h { print $2, $3; exit }' <<<"$history")"
        result="${commit:+旧版：$commit}"
        result="${result:-仓库里没有这个版本，替换前先看差异}"
        ;;
    esac
  fi
  printf '%-52s %s\n' "$path" "$result"
done <<<"$paths"
# 带真实域名或密钥的配置不能直接比哈希，由 live_config.py 在服务器上渲染后比较
./live_config.py check || differ=1
[ "$differ" = 0 ] && echo "全部一致"
exit "$differ"
