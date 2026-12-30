# 设备登记和上报的后台，代码就是 smartrealm/ops/server。各文件放到它们写死的位置。
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-cryptography ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system smartrealm-monitor
COPY smartrealm/ops/server/*.py /usr/local/lib/
COPY smartrealm/selfhost/backend-entrypoint.sh /usr/local/bin/backend-entrypoint
RUN chmod 755 /usr/local/bin/backend-entrypoint && rm -f /usr/local/lib/test_*.py
ENTRYPOINT ["/usr/local/bin/backend-entrypoint"]
