#!/bin/sh
# 启动设备登记（notifier）和上报接口（overview）。任何一个退出，容器就退出并由 Docker 重启。
set -eu
umask 027

# 程序里的路径是固定的，把要长期保存的几个目录指到同一个数据卷
for name in smartrealm-notifier smartrealm-scores; do
	mkdir -p "/var/lib/smartrealm/$name"
	ln -sfn "/var/lib/smartrealm/$name" "/var/lib/$name"
done
chmod 700 /var/lib/smartrealm/*
mkdir -p /srv/smartrealm-channel /srv/smartrealm-agent /srv/smartrealm-core
chgrp smartrealm-monitor /var/lib/smartrealm-monitor /run/smartrealm-follow
# 面板容器里的程序以普通用户运行，要能读到设备公钥名单
chmod 755 /var/lib/smartrealm-monitor /run/smartrealm-follow

# 设备专属订阅地址的签名密钥，和面板用同一个
printf '%s' "$SR_DEVICE_SUB_SECRET" > /etc/smartrealm-device-sub.secret
chmod 600 /etc/smartrealm-device-sub.secret
unset SR_DEVICE_SUB_SECRET

python3 -B /usr/local/lib/smartrealm-notifier.py &
notifier=$!
python3 -B /usr/local/lib/smartrealm-overview.py &
overview=$!
trap 'kill $notifier $overview 2>/dev/null; wait; exit 0' TERM INT
while kill -0 $notifier 2>/dev/null && kill -0 $overview 2>/dev/null; do
	sleep 2 &
	wait $!
done
echo "后台组件意外退出，重启容器" >&2
kill $notifier $overview 2>/dev/null || true
exit 1
