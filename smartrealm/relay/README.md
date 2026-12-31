# 自建远程中转（cloudrealm-relay）

只想从一台电脑操作另一台？两端都可以选「直接使用」，不用灵域账号、订阅或 Headscale。两台电脑通过同一台中转交换连接信息，优先尝试 P2P 直连，直连失败时由中转转发流量。

如果两端都在使用完整灵域服务端的账号订阅，已包含远控服务，不必再部署这里的独立中转。

## 1. 构建并启动

需要一台装有 Docker、OpenSSL 和 Caddy 的 Linux 服务器。把 `relay.example.com` 换成解析到该机的域名，开放 TCP 80、443。以下示例中 Caddy 运行在宿主机，8090 只对本机开放。

如果已经使用客户端里的复制命令启动了中转，直接检查 `http://127.0.0.1:8090/health`，然后继续第 2 步。手动部署时从本仓库根目录开始，先构建镜像。首次部署在仓库外生成接入密钥；如果已有 `relay.env`，保留原文件。

```bash
cd smartrealm/relay
docker build -t cloudrealm-relay .
mkdir -p "$HOME/.config/cloudrealm"
(
  umask 077
  set -C
  key=$(openssl rand -hex 32) || exit 1
  printf 'RELAY_KEY=%s\n' "$key" > "$HOME/.config/cloudrealm/relay.env"
)
```

确认文件内有一行 `RELAY_KEY=` 加 64 位十六进制值。用安全方式将等号后面的值交给两端使用者。不要写进命令行、仓库或截图。未设置密钥时服务默认允许匿名接入。

```bash
docker run -d --name cloudrealm-relay --restart unless-stopped \
  -p 127.0.0.1:8090:8090 \
  -v cloudrealm-relay-data:/data \
  --env-file "$HOME/.config/cloudrealm/relay.env" \
  -e RELAY_PUBLIC_HOST=relay.example.com \
  cloudrealm-relay
curl -i http://127.0.0.1:8090/health
```

- 不带密钥检查时，预期返回 `401`，响应里有 `cloudrealm-relay` 和 `"authRequired":true`。若返回 `200` 且未要求密钥，先检查环境文件并重建容器，再开放访问。
- 必须保留 `cloudrealm-relay-data:/data`。其中的 `host-bindings.json` 记录设备 ID 与设备密钥的绑定。更新或轮换接入密钥时重建容器并挂回同一卷，不能只重启旧容器来读取新环境变量。

## 2. 配置 HTTPS 和 WebSocket

把下面的站点加入宿主机的 Caddyfile，替换域名并重载 Caddy：

```caddyfile
relay.example.com {
    reverse_proxy 127.0.0.1:8090
}
```

从另一台电脑访问 `https://relay.example.com/health`，应看到和本机相同的未授权响应。代理需转发 `/health`、`/ws`、`/relay`，保留 `X-CR-Relay-Key` 请求头并支持 WebSocket 升级。不要把该请求头写入日志。

## 3. 在两端校验并启用

1. 两台电脑都在「远程」点「配置中转」，填写 `https://relay.example.com` 和同一个接入密钥。地址不要加 `/health`。STUN 留空时使用默认公共服务协助直连。
2. 两端分别点「校验并启用」。「测试连通性」只检查访问和密钥，不保存；此时在线设备为 0 也正常。
3. 只在被控电脑上打开「允许被远程控制」。macOS 按提示授予屏幕录制和辅助功能权限。等页面显示「中转已连接」，再把设备 ID 和临时验证码私下交给操作者。
4. 操作者在「远程」选「连接码」，输入对方设备 ID 和验证码。被控电脑须在 60 秒内确认，默认只允许观看。需要操作时单独勾选键鼠权限。结束后关闭被控开关。

中转密钥只用于连接服务器，验证码用于发起请求，不能替代本机确认。本地模式只提供临时协助；重启后需重新开启。

## 连接失败时

- 客户端提示密钥错误：核对两端输入的是 `RELAY_KEY` 的值，没有变量名或多余引号。轮换后两端都要更新。
- 测试可达但连不上：核对两端域名、被控开关和权限，检查代理是否放行 WebSocket；`RELAY_PUBLIC_HOST` 要与客户端使用的主机名一致，非标准端口也要写上。可在服务器本地查看 `docker logs --tail 100 cloudrealm-relay`。
- 多台电脑一起被限流：宿主机反代进入 Docker 时，服务看到的来源可能是 Docker 网关。将实际代理 IP 填入 `RELAY_TRUSTED_PROXIES`，由该代理覆盖 `X-Forwarded-For`。默认只信任回环地址；不要信任整个公网。
- 重装后提示设备 ID 已被登记：先核实设备归属并备份数据卷。只解除该设备的绑定，下面的 `1A2B3C4D` 换成真实设备 ID。操作期间所有中转会话都会中断。

```bash
docker stop cloudrealm-relay
docker run --rm -v cloudrealm-relay-data:/data cloudrealm-relay -unbind 1A2B3C4D
docker start cloudrealm-relay
```

## 不用 Docker 时

在 `smartrealm/relay` 目录使用 Go 1.24 或以上版本构建。沿用第 1 步生成的密钥文件，指定持久化路径，前台启动后按第 2、3 步接入。

```bash
go build -o cloudrealm-relay .
mkdir -p "$HOME/.local/share/cloudrealm-relay"
(
  export RELAY_KEY="$(sed -n 's/^RELAY_KEY=//p' "$HOME/.config/cloudrealm/relay.env")"
  test -n "$RELAY_KEY" || exit 1
  ./cloudrealm-relay -listen 127.0.0.1:8090 -public-host relay.example.com \
    -state "$HOME/.local/share/cloudrealm-relay/host-bindings.json"
)
```

## 配置参考

- `-listen` / `RELAY_LISTEN`：默认 `:8090`。`-key` / `RELAY_KEY`：共享接入密钥，建议用环境文件传入。
- `-state` / `RELAY_STATE`：默认 `relay-host-bindings.json`，Docker 为 `/data/host-bindings.json`。文件损坏或无法写入时检查路径和权限，不要直接删除。
- `-trusted-proxies` / `RELAY_TRUSTED_PROXIES`：可信代理 IP 或 CIDR，逗号分隔。`-public-host` / `RELAY_PUBLIC_HOST`：逗号分隔的对外主机名，可带端口。设置后拒绝为其他地址签发的设备证明。
- `-max-per-ip`：单个 IP 同时在线的主机数上限，默认 64，会话上限为其一半。
- `-require-signed-hosts` / `RELAY_REQUIRE_SIGNED_HOSTS`：默认连续 14 天没有旧版客户端在线后，拒绝无法证明设备密钥的旧版客户端；`1` 立即拒绝，`0` 始终允许。
- `-unbind`：解除指定设备 ID 的密钥绑定后退出，执行前先停止服务。

## 加密与信任范围

- 同账号的新版客户端可用设备密钥互相验证并绑定加密通道。直接使用时，不要把共用中转密钥当成同账号设备验证。
- 客户端凭验证码跨账号连接时，内容仍加密，但没有同账号设备密钥可供核验。请只使用可信的中转，防止恶意中转冒充对方。
- 浏览器远程的 443 中继只有 TLS 传输加密，转发服务器可以看到画面和键鼠输入，浏览器中输入的验证码也会经过信令服务器。
