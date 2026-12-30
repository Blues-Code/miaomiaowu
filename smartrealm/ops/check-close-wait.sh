#!/usr/bin/env bash
# 从标准输入读 `ss -Htanp state close-wait` 的结果，统计 Caddy 没关干净的连接，超过上限时退出码为 1。
# 平时约 60 条且会自行回落，属正常；上限取其 5 倍，只在持续堆积时告警。用 SR_CLOSE_WAIT_MAX 调整。
set -euo pipefail
# 变量后紧跟中文时必须写 ${}：macOS 自带的 bash 3.2 在 UTF-8 环境下会把中文字节并进变量名
max="${SR_CLOSE_WAIT_MAX:-300}"
# 用 awk 计数而不是 grep -c：一条都没有时 grep 会返回 1，在 pipefail 下被误判为失败
count="$(awk '/"caddy"/ { n++ } END { print n + 0 }')"
if [ "$count" -gt "$max" ]; then
  echo "  WARN CLOSE-WAIT: ${count}（上限 ${max}），请查看是否有后端或客户端不断开连接" >&2
  exit 1
fi
echo "  OK CLOSE-WAIT: ${count}（上限 ${max}）"
