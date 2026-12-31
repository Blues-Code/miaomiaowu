# 灵域客户端与自建服务

先看你要用什么。下面的服务可以独立使用，不必按顺序部署。

- 只用代理、外部订阅和固定出口：选「直接使用」，不登录、不部署。
- 只想远控另一台电脑：部署[独立远程中转](../relay/README.md)，两端在「远程」配置，不必组网。
- 多台设备异地组网：用 Tailscale 托管，或自建 Headscale。两者都不需要灵域后台。
- 需要自己的账号、订阅分配和设备管理：看「完整服务端」。已包含远控信令和中转，组网可选。
- 想用自己的 Fork 打包：看文末「构建客户端」。连接自建服务器不需要先改代码或重新打包。

## 直接使用：导入订阅，按需保护出口

以下界面步骤适用于 macOS 和 Windows 桌面客户端。首次使用代理建议选择带签名内核和分流数据的安装包；如果只有裸程序，先看文末的内核准备步骤。

1. 首次打开选「直接使用」。到「节点」导入外部 Clash / Mihomo 订阅，可填链接、选择 YAML 文件或粘贴配置，导入后切换到这份订阅。
2. 回「总览」确认代理状态。导入时勾选「导入后立即使用」会尝试启动代理，只有未开启时才需要点电源按钮。按需打开系统代理或 TUN。回「节点」选择线路并测速，确认使用代理的应用能访问目标网站。
3. 需要固定出口时，到「安全」选家宽出口节点，可选前置中转。填写已核实的出口公网 IPv4，或留空让客户端在首次探测成功后记下，再点「启用固定家宽保护」。检查页面显示的节点和出口 IP 是否符合预期。

保护按外部订阅分别设置，只影响按规则走固定出口的流量。检测到出口变化或持续不可达时，客户端会阻断这部分流量。没有可选节点时，检查 YAML 的 `proxies` 是否直接列出了节点；只在 `proxy-providers` 中提供的节点不会出现在这份清单里。

「直接使用」不向灵域登记设备。更新订阅、测速和查询出口 IP 仍会访问对应网络服务。只需要远控或组网时，可跳过导入订阅。

### 不登录也能更新

在「总览」点环境卡片，打开「运行环境与更新」。点「全部检查」核对客户端、已安装的代理内核和分流数据。只想查客户端，点左下角版本号。客户端先下载并验签，确认安装后才重启；内核由你选择更换时间，分流数据可以单独更新。

本地模式默认不在后台检查。可在「设置 → 更新」开启「自动检查更新」，每天检查版本并提前下载有变化的内核和分流数据。它不会自动安装客户端，也不会替你打开「自动更新内核」。查看更新日志无需联网；点「刷新」才重新访问发布站。「对比 GitHub 上游」只对比数据，不会绕过发布签名安装文件。

Windows 首次授权 TUN 助手，或更新内核后重新开启 TUN 时，助手可能需要从同一发布站下载并验证受保护的程序。

## 独立组网：Tailscale 或 Headscale

### 已经在用系统 Tailscale

只需要设备间互访时，直接在各台设备安装 Tailscale，登录并加入同一个网络（tailnet），按网络访问策略使用对方的 Tailscale IP 即可。不必再部署 Headscale，也不用在灵域里重复加入。

灵域的「组网」使用内置 tsnet，不读取系统 Tailscale 的登录状态。灵域内置节点与系统节点是两台独立设备，组网 IP 不同。需要在灵域内查看同网设备或共享本机端口，再按下面步骤接入。

### 不想维护服务器：Tailscale 托管

1. 在 Tailscale 管理台（`https://login.tailscale.com/admin/settings/keys`）选择「Generate auth key」。建议每台设备生成一枚一次性密钥，勿启用 Reusable。使用 Auth Key，不是 API Access Token。
2. 在灵域选择「组网」→「配置组网」→「Tailscale 托管」，粘贴该设备的 Auth Key，点「连接 Tailscale」。不需要填写控制服务器地址。
3. 如果灵域显示「等待管理员批准」，请管理员在 Tailscale 管理台的 Machines 中批准这台设备。保持组网开启，批准后会自动连接。无需重新生成密钥。等到显示「已连接」和专网 IP 再测试互访。
4. 其他设备加入同一个网络。只运行系统 Tailscale 的设备可以显示在线，但不提供灵域的「传文件」和「终端」。这两个按钮分别按对端服务状态显示，连接时还会校验身份。对端刚启动时，可点击设备卡片右上角的链路状态重新检测。

### 重连、换网和清除配置

- 仍用原网络：点击「重新连接」，或者在配置窗口把密钥留空。原节点身份、共享端口和信任设置会保留。
- 换到另一个 Tailscale 网络：在目标网络生成新密钥，粘贴后点「重新注册并连接」。切换 Headscale 时同时填写目标服务器地址。
- 重新注册或清除配置会移除原内置节点身份，停止共享本机端口，并关闭「信任组网内同一用户」。专网 IP 可能改变。远程操作前请确认有其他连接方式。进入新网络后，到「本机共享端口」→「管理」重新选择要共享的服务。

授权密钥随本机组网配置保存，不要把密钥、配置或含密码的导出包发给别人。

授权说明：`https://tailscale.com/docs/features/access-control/auth-keys`

### 需要自己管理控制端：Headscale 自建

已有 Headscale 就直接生成预授权密钥。若和完整服务端共用一台机器，改用后文第 5 步的 Compose 配置，不要再启动一套 Caddy 和 Headscale。

### 单独启动 Headscale

准备一台装有 Docker 和宿主机 Caddy 的 Linux 服务器，开放 TCP 80、443 和 UDP 3478。将 `mesh.example.com` 换成指向本机的域名。从仓库根目录执行：

```bash
cd smartrealm/selfhost
docker run -d --name cloudrealm-headscale --restart unless-stopped \
  --network host \
  -e HEADSCALE_SERVER_URL=https://mesh.example.com \
  -v "$PWD/headscale.yaml:/etc/headscale/config.yaml:ro" \
  -v cloudrealm-headscale-data:/var/lib/headscale \
  headscale/headscale:0.26.1 serve
```

配置文件让控制服务监听 `127.0.0.1:18080`，自带的中继使用 UDP 3478 做 STUN。保留 `cloudrealm-headscale-data` 卷，里面有组网数据库和私钥。在宿主机 Caddyfile 加入以下站点并重载 Caddy：

```caddyfile
mesh.example.com {
    reverse_proxy 127.0.0.1:18080
}
```

### 为每台电脑生成一枚预授权密钥

以下示例使用 Headscale 0.26.1。先在服务器终端定义简写命令。已有原生安装则用 `hs() { headscale "$@"; }`，完整服务端按第 5 步定义。

```bash
hs() { docker exec cloudrealm-headscale headscale "$@"; }
```

首次创建组网用户，已有用户则跳过第一行：

```bash
hs users create home
hs users list
```

从列表查出目标用户的数字 ID。在同一终端执行下面的命令，按提示输入 ID。每台电脑单独生成一次，密钥一小时内有效，只可用一次。通过私密渠道传递，不要分享终端截图。

```bash
(
  printf 'Headscale 用户 ID: ' &&
  read -r HS_USER_ID &&
  hs preauthkeys create --user "$HS_USER_ID" --expiration 1h
)
```

### 在客户端连接并确认

1. 在「组网」点「配置组网」→「Headscale 自建」，填 `https://mesh.example.com` 和这台电脑的预授权密钥。这里不填网页后台地址、中转密钥或账号密码。
2. 首次使用点「连接 Headscale」，更换网络时点「重新注册并连接」。测试连通性只检查地址响应，不代表密钥有效或已经入网。
3. 等页面显示「已连接」和组网 IP。在服务器运行 `hs nodes list` 核对节点；接入第二台电脑后，核对对端在线状态并测试连通性。

- 一直在连接：检查域名、证书以及是否反代到 Headscale。若首次注册时密钥已过期或已被使用，请重新签发，填入新密钥并点「重新注册并连接」。
- 能看到对端但终端或文件传输被拒绝：组网用户不等于灵域账号。仅当该 Headscale 用户下的所有设备都可信时，才在接收端开启「信任组网内同一用户」。

## 完整服务端：管理账号、订阅和设备

用本仓库 `smartrealm/selfhost` 里的 Compose。仓库根目录的 Compose 只启动网页后台，不能替代设备登记服务。

### 1. 准备域名和配置

准备一台 Linux 服务器（建议至少 2 GB 内存），安装 Docker、Compose v2.24 以上、Git 和 OpenSSL。把主域名解析到服务器，为 Caddy 预留 TCP 80、443；启用组网还需第二个域名和 UDP 3478。

先克隆本仓库或自己的 Fork，从仓库根目录执行。仅在首次部署时生成 `.env`，不要覆盖已有配置：

```bash
cd smartrealm/selfhost
(
  umask 077
  set -C
  secret=$(openssl rand -hex 32) || exit 1
  {
    sed '/^SR_DEVICE_SUB_SECRET=/d' .env.example
    printf '\nSR_DEVICE_SUB_SECRET=%s\n' "$secret"
  } > .env
)
```

编辑 `.env`：

- `SR_DOMAIN`：主域名，例如 `sub.example.com`，不带协议或路径。
- `SR_TLS`：证书申请邮箱。内网测试填 `internal` 时，客户端也需要信任该证书的签发机构。
- `SR_DEVICE_SUB_SECRET`：刚生成的设备订阅签名密钥，保密并随数据备份。
- `SR_EXIT_IP`：可选，填写固定出口的公网 IPv4。不是部署服务器的 IP，除非它恰好也是出口。
- `SR_MESH_DOMAIN`：没有组网需要时留空。

### 2. 启动并创建管理员

首次初始化前先限制后台访问，避免他人抢先创建管理员。可在云防火墙暂时只允许管理员来源访问 443（TCP 和 UDP），保留 TCP 80 供证书验证。

```bash
docker compose config --quiet
docker compose up -d --build --wait
docker compose ps
```

打开 `https://sub.example.com`，立即按提示创建管理员，完成后再向使用者开放。`caddy` 应在运行，`panel`、`backend` 和 `signal` 应通过健康检查。若启动异常，逐项检查面板、登记端口和信令服务：

```bash
docker compose exec caddy wget -qO- http://127.0.0.1:18881/api/setup/status
docker compose exec backend python3 -c "import socket; socket.create_connection(('127.0.0.1', 18974), 3).close()"
docker compose exec caddy wget -qO- http://127.0.0.1:18985/health
```

### 3. 分配订阅，接入自建账号

1. 在网页后台添加节点或导入上游订阅，生成 Clash 订阅。确保生成的 YAML 有名为 `SmartRealm`、类型为 `select` 的代理组，组内节点从同一个固定公网 IP 出口访问。否则切换节点也可能触发出口保护。
2. 在用户管理中「新增用户」，给该账号分配这份订阅。使用已有账号时，检查该账号的订阅列表。
3. 首次打开客户端选「连接自建服务器」。已经直接使用的电脑，从「设置」选择「连接自建服务器」。填 `https://sub.example.com` 或主域名，使用这台服务器上的账号登录。按提示完成两步验证；有多份订阅时选择要用的一份。
4. 登记完成后客户端重启。核对「节点」中的账号订阅、实际线路和后台的设备记录，再开启代理。从直接使用转入时，原来的外部订阅、规则和独立中转、组网配置会保留，当前订阅切换为账号订阅。

若后台要求人机验证，先在网页完成登录，打开订阅的桌面客户端安装区，选择「获取 10 分钟激活码」，回客户端在同一自建地址使用一次性激活码。提示未分配订阅时，请管理员先完成第 2 项。

#### 从灵域登录 Web 控制台

点客户端左下角头像 → **Web 控制台 ↗**。浏览器已登录同一账号时直接进入；账号不同时先询问是否切换。切换成功后，该浏览器里同一站点的其他控制台标签页也会刷新。

未登录时，核对网页和灵域显示的六位数字、账号和服务器地址，在灵域中点「确认登录」。只需核对数字，不用抄写。两分钟内未确认，或在任一端取消，都可以从头像菜单重新发起。

- 用账号登录的新设备无需再次输入密码。旧设备、仅用激活码登记的设备以及重置密码后的设备，首次授权须在客户端验证账号密码。启用两步验证时仍需验证器的动态码；启用人机验证时在网页完成。
- 自建账号只向本站发起授权。请一并更新客户端、`panel`（含网页）和 `backend`；保留 Compose 中已有的 `backend-follow` 共享卷。自定义反向代理须保留原始 Host 和 HTTPS 协议信息，把 `/api/login/desktop` 转给面板服务。无需新增对外端口。
- 本地模式有网页地址时、旧版服务端不支持授权时，仍可在浏览器正常登录。没有网页地址时不显示入口。

### 4. 确认固定出口和远控

- `SR_EXIT_IP` 已填：管理员统一指定出口。换 IP 后修改 `.env`，执行 `docker compose up -d --wait`，等待客户端下载新设置。
- `SR_EXIT_IP` 留空：通过「连接自建服务器」登记到非内置站点的设备会在首次成功探测后记下出口。确认是正常换 IP 后，到「安全」选择「改用当前出口」或手动填写。
- 使用账号订阅时，两端可用同一服务端的远控，无须另设中转。已配置独立中转时优先使用它。升级时先更新服务端，再更新两端客户端。旧版免密设置不自动继承，服务端不能替用户开启被控。

在被控电脑的「远程」页面打开「允许被远程控制」，按场景选择：

- 临时协助：每次都要在本机确认，默认仅查看。网页控制台只能申请这种协助。关闭或重启后需重新开启。
- 可信设备：在同账号桌面客户端发起连接，被控端核对设备后选仅本次、24 小时或始终信任。再次自动连接时，权限不超过首次批准和当前权限上限的交集。
- 无人值守：先在可信设备模式完成授权，再启用永久安全密码。连接时同时验证设备签名和永久密码，最后一个会话结束后锁屏。无法执行强制锁屏的主机拒绝接入。

键鼠权限允许操作桌面上的其他程序，包括终端。禁止内置文件传输或系统操作并不能限制桌面账号本身的权限。遇到异常可点「紧急禁止被控」，或按 Ctrl + Shift + F12（快捷键作用范围见会话横幅）。

账号设备在接入时和连接期间每 20 秒向管理服务复核授权，复核失败会断开。纯本地独立中转的临时协助不依赖管理服务。

### 5. 给完整服务端加上组网（可选）

把第二个域名填入 `.env` 的 `SR_MESH_DOMAIN`，再在同一文件中增加一行 `COMPOSE_FILE=compose.yaml:compose.mesh.yaml`。在 `smartrealm/selfhost` 中执行：

```bash
docker compose config --quiet
docker compose up -d --wait
docker compose ps
hs() { docker compose exec -T headscale headscale "$@"; }
```

保持当前终端，直接按前文「为每台电脑生成一枚预授权密钥」从 `hs users create home` 开始操作。客户端选择「Headscale 自建」，填写第二个域名。此部署不会随账号登录自动发放组网密钥，每台电脑都要单独接入。

### 6. 排障、备份和更新

- 证书或登录异常：检查 DNS、80/443 端口、证书信任和站点地址。地址不能包含 `/api`、订阅路径或查询参数。
- 服务异常：在服务器本地查看 `docker compose logs --tail 100 backend`，也可换成 `caddy`、`panel`、`signal` 或 `headscale`。分享日志前移除账号、订阅链接、密钥和激活码。
- 更新前先停服备份 `data/` 和 `.env`，确保归档成功并安全保存。独立部署的 Docker 卷和中转密钥要另外备份。

```bash
docker compose stop
backup="$HOME/cloudrealm-$(date +%Y%m%d-%H%M%S).tar.gz"
(umask 077; sudo tar -czf - data .env > "$backup")
docker compose start
```

核实备份后，更新代码并重建：

```bash
git pull --ff-only
docker compose up -d --build --wait
```

恢复时，在新服务器上检出备份对应的代码，进入尚无数据的 `smartrealm/selfhost`。将备份放到仓库外，执行 `sudo tar -xzf "$backup"`（`backup` 指向实际备份路径），确认 `.env` 可由运行 Compose 的用户读取，再按第 2 步启动并核对已有账号和设备。

## 从 Fork 构建客户端

完整的 `build.sh` 同时构建 macOS、Windows 和 Linux 程序。请在 Mac 上安装 Go 1.26、Node.js 22.12+（或 24）、npm 和 Xcode 命令行工具。从仓库根目录执行：

```bash
cd smartrealm/agent-ui
npm ci
cd ../agent
SR_SITE_ORIGIN= SR_CN_ENTRY_ORIGIN= SR_TARGET_IP= SR_UPDATE_ORIGIN= ./build.sh
```

输出在 `smartrealm/agent/dist/`。未内置主站时，首次使用页只提供「直接使用」和「连接自建服务器」，不显示「登录灵域账号」。只有可用的网页地址存在时才显示 Web 控制台入口。

不提供账号服务也可以单独指定更新源：在上面的命令中填入 `SR_UPDATE_ORIGIN=https://updates.example.com`，地址不含 `/agent/`。该站须在 `/agent/` 发布 `SHA256SUMS.txt`、`SHA256SUMS.txt.sig`、`release-notes.json` 和对应平台的安装文件，在 `/agent/core/` 发布下文的签名内核和分流数据，签名须与客户端内置公钥匹配。检查更新只请求公开文件，不提交设备 ID 或电脑名。

未单独指定时，本地模式按顺序使用构建时内置的镜像和主站。两者都未配置时，界面显示「未配置更新源」，仍可查看当前版本和内置更新日志。连接非内置的自建服务器后只使用该服务器的发布目录，不回退到内置地址或独立发布站。

若要让「登录灵域账号」直接登录你的站点，改用下面的构建命令。把两个地址换成自己的服务端，示例 IP 换成真实固定出口。客户端把内置域名视为默认站点，使用编译时的 `SR_TARGET_IP`，不走非内置站点的首次自动记录逻辑。

```bash
SR_SITE_ORIGIN=https://sub.example.com \
SR_CN_ENTRY_ORIGIN=https://sub.example.com \
SR_TARGET_IP=203.0.113.10 ./build.sh
```

### 准备签名内核和安装包

裸程序、Windows 便携版和 Linux 版不自带代理内核。上面的服务端 Compose 也不发布内核或安装包。需要从可信发布者取得与客户端公钥匹配的已签名内核目录或 HTTPS 地址，包含 `core-release.txt`、签名、清单、平台对应的 Mihomo 和分流数据。未发布这些文件的自建站点不能直接用作来源。

以下在 `smartrealm/agent` 中执行。把 `CORE_SRC` 换成实际来源。以 Windows 便携版为例，将生成的 `windows-amd64` 目录改名为 `core-bundle`，与程序并排放置；其他平台替换成 `darwin-arm64`、`darwin-amd64`、`linux-amd64` 或 `linux-arm64`。

```bash
CORE_SRC=/path/to/signed-core
bash ../ops/core-bundle.sh "$CORE_SRC" "$HOME/cloudrealm-core" windows-amd64
```

要制作自带内核的 macOS DMG 和 Windows Setup，来源需同时包含两个 Mac 平台和 Windows x64，制作 Setup 还需安装 `makensis`。以下命令会重建 `dist-apps/`：

```bash
SR_CORE_BUNDLE_SRC="$CORE_SRC" ./package-apps.sh
```

### 自己签发更新（可选）

只换站点不必更换发布公钥。要独立签发更新和内核，在离线签名机的 `smartrealm/agent` 中生成密钥：

```bash
go run ../ops/sign-release.go -gen \
  -key "$HOME/.config/my-release-signing/release.key" \
  -pub "$HOME/.config/my-release-signing/release.pub"
```

将输出的 `PUB_HEX` 值同步到 `main.go` 的 `releaseVerifyPubKeyHex` 和 `../ops/server/agent_releases.py` 的 `RELEASE_PUB_HEX`，再重新构建。换公钥后原签名内核不再被接受；需用配套私钥重新签名，见 `../ops/sign-core.sh` 开头的发布目录和校验要求。私钥留在签名机，不能提交到仓库或打进安装包。
