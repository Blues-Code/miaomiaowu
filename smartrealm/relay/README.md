# CloudRealm 自建远程中转服务器 (`cloudrealm-relay`)

轻量、单端口、零数据库的灵域客户端私有远程信令与中继服务端。

- **优先 P2P 直连**：两端优先经 STUN 进行 WebRTC P2P 直连（零流量开销）。
- **打洞失败自动回落中继**：走单端口 WebSocket 中继，画面/键鼠/文件流在客户端之间以 **X25519 + ChaCha20-Poly1305** 加密，适用范围见下方「加密与信任范围」。
- **支持共享密钥防白嫖**：设置 `RELAY_KEY` 后，仅填写相同密钥的客户端可以接入。

## 一键部署（Docker）

```bash
docker build -t cloudrealm-relay .
docker run -d --name cloudrealm-relay --restart unless-stopped \
  -p 8090:8090 \
  -v cloudrealm-relay-data:/data \
  -e RELAY_KEY="换成你自己的连接密钥" \
  cloudrealm-relay
```

`/data` 保存「设备 ID → 设备密钥」绑定，请务必挂载持久卷，否则重建容器后绑定会丢失。

建议前方套一层 Nginx / Caddy 反代 TLS（`https://relay.yourdomain.com` -> `http://127.0.0.1:8090`，开启 WebSocket 透传）。

## 直接二进制运行

```bash
go build -o cloudrealm-relay .
./cloudrealm-relay -listen :8090 -key "换成你自己的连接密钥"
```

## 在客户端填写

1. 打开灵域客户端 → **远程控制** → 点击 **「配置自建中转服务器」**；
2. 填入你的中转地址（如 `https://relay.yourdomain.com` 或 `http://你的服务器IP:8090`）与密钥 `RELAY_KEY`，点击 **「测试连通并保存」**；
3. 两台电脑配置同一个自建中转后，即使在**外部自定义订阅**模式下也可直接互控，完全不占用灵域官方服务器资源。

## 配置项

| 参数 / 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `-listen` / `RELAY_LISTEN` | `:8090` | 监听地址 |
| `-key` / `RELAY_KEY` | 空 | 客户端连接密钥，公网部署强烈建议设置 |
| `-state` / `RELAY_STATE` | `relay-host-bindings.json`（Docker：`/data/host-bindings.json`） | 设备密钥绑定文件，损坏或不可写时拒绝启动 |
| `-trusted-proxies` / `RELAY_TRUSTED_PROXIES` | 仅本机回环 | 可信反向代理的 IP / CIDR，逗号分隔。只有来自这些地址的 `X-Forwarded-For` 才会被采信 |
| `-public-host` / `RELAY_PUBLIC_HOST` | 空 | 客户端访问本服务使用的域名（可带端口），逗号分隔。设置后拒绝为其他地址签发的设备证明 |
| `-max-per-ip` | `64` | 单个 IP 同时在线的主机数上限（会话为一半） |
| `-require-signed-hosts` / `RELAY_REQUIRE_SIGNED_HOSTS` | 自动 | 旧版客户端无法证明设备密钥。默认在连续 14 天没有旧版客户端在线后自动拒绝它们；`1` 为立即拒绝，`0` 为一直允许 |
| `-unbind <设备 ID>` | - | 解除某台设备的密钥绑定后退出 |

- **反向代理**：Relay 跑在 Docker 内、Nginx / Caddy 跑在宿主机时，请求来自 Docker 网关（常见为 `172.17.0.1`），需要设置 `RELAY_TRUSTED_PROXIES=172.17.0.1`，否则所有用户会被算作同一个 IP 而互相触发限流。代理必须写入 `X-Forwarded-For`。不要把公网网段设为可信代理。
- **设备绑定**：新版客户端登记时会用设备私钥签名，设备 ID 首次登记后即与该密钥绑定，他人无法冒用。设备重装或重新配对后密钥会变化，若提示「设备 ID 已被另一台设备登记」，请先停止服务，执行 `-unbind` 后再启动：

```bash
docker stop cloudrealm-relay
docker run --rm -v cloudrealm-relay-data:/data cloudrealm-relay -unbind 1A2B3C4D
docker start cloudrealm-relay
```

## 加密与信任范围

- **同账号设备（灵域客户端之间）**：双方用设备密钥互相验证，并绑定到当前加密通道，中继服务器无法解密，也无法冒充其中一方。双方都需为支持该校验的版本。
- **跨账号、凭验证码连接**：传输内容同样加密，但双方没有可用于核验的设备密钥。被控制或恶意的中继服务器理论上可以冒充对方（中间人）并看到内容，因此请只使用你信任的中继。
- **浏览器远程的 443 中继**：仅有 TLS 传输加密，不是端到端加密，转发服务器可以看到画面与键鼠输入；浏览器中输入的验证码也会经过信令服务器。
