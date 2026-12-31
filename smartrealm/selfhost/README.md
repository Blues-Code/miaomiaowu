# 自建灵域

客户端可以完全不依赖官方服务器。按需要选一种，不用全部部署：

| 你想要的 | 要做什么 |
| --- | --- |
| 自己一个人用：导入订阅、分流、锁定家宽 | 不用服务器。安装客户端，选「不登录，直接使用」 |
| 再加上自己几台电脑互相远程控制 | 只部署[远程中转](../relay/README.md)，在客户端「远程」页填地址 |
| 再加上自己几台电脑组网 | 部署任意 Headscale，在客户端「组网」页填地址和密钥 |
| 给家人或团队用：统一账号、下发订阅、管理设备 | 按下面的步骤部署完整服务端 |

完整服务端包括网页后台、设备登记、远程控制的信令和中转，组网是可选的。

## 准备

- 一台能从公网访问的 Linux 服务器，内存 2 GB 以上，开放 TCP 80、443。启用组网还要开放 UDP 3478。
- 装好 Docker（带 Compose v2.24 以上）、git 和 openssl。
- 一个域名，已经解析到这台服务器。启用组网再准备第二个域名。

## 1. 下载代码

```bash
git clone <本仓库地址> cloudrealm
cd cloudrealm/smartrealm/selfhost
```

## 2. 填写设置

```bash
cp .env.example .env
sed -i "s/^SR_DEVICE_SUB_SECRET=.*/SR_DEVICE_SUB_SECRET=$(openssl rand -hex 32)/" .env
```

然后编辑 `.env`，填写 `SR_DOMAIN`（域名）和 `SR_TLS`（申请证书用的邮箱）。有固定家宽出口的，把它的 IPv4 填到 `SR_EXIT_IP`。

## 3. 启动

第一次要编译，大约需要几分钟。

```bash
docker compose up -d --build --wait
```

检查三个组件都有响应：

```bash
docker compose exec caddy wget -qO- http://127.0.0.1:18881/api/setup/status
docker compose exec caddy wget -qO- http://127.0.0.1:18985/health
docker compose exec caddy nc -z 127.0.0.1 18974
```

## 4. 创建账号和订阅，接入电脑

1. 用浏览器打开 `https://你的域名`，按提示创建管理员。**部署完马上做这一步**，在这之前任何人都可以抢先创建。
2. 添加节点或导入机场订阅，再生成一份 Clash 订阅，分配给要用的账号。
3. 订阅里要有一个名为 `SmartRealm` 的 `select` 代理组，放固定家宽节点。客户端靠这个名字识别固定出口。
4. 在电脑上打开客户端，点「使用自建服务器」，填你的域名，再用账号密码登录。

登录后，登记、上报、更新检查和远程控制都只连接这台服务器。

自建登录和自带内核从 v2.7.10 开始提供。macOS 的 DMG 和 Windows 的 Setup 安装包自带内核。Windows 便携版和 Linux 版不带，自建服务器上也没有，要在有 Go 的电脑上用 `smartrealm/ops/core-bundle.sh` 取一份。来源填官方下载站的 `/agent/core` 地址，平台填 `linux-amd64`、`linux-arm64` 或 `windows-amd64`。把得到的平台目录改名为 `core-bundle`，放在程序旁边。

### 出口 IP 变了自动断开

从 v2.7.11 开始，家宽出口的 IP 一变，或者持续连不上，客户端就会断开走家宽的网站，恢复后自动放行。以哪个 IP 为准有两种方式：

- **服务器统一指定**：在 `.env` 里填 `SR_EXIT_IP`，再执行 `docker compose up -d --wait`，所有电脑都以它为准。以后家宽换了 IP，也只改这一处。
- **每台电脑自己记**：`SR_EXIT_IP` 留空时，客户端第一次连通后自动记下。家宽正常换了 IP，就到「安全」页点「改用当前出口」。

`SmartRealm` 组里的节点要从同一个家宽 IP 出去，否则换节点也会被当成出口变化而断开。

## 5. 组网（可选）

在 `.env` 里填 `SR_MESH_DOMAIN`，然后启用组网配置：

```bash
echo 'COMPOSE_FILE=compose.yaml:compose.mesh.yaml' >> .env
docker compose up -d --wait
```

建一个组网用户，再生成密钥。密钥一小时内有效，可以给多台电脑用：

```bash
docker compose exec headscale headscale users create home
docker compose exec headscale headscale preauthkeys create --user 1 --reusable --expiration 1h
```

在每台电脑的客户端「组网」页打开自建设置，填 `https://组网域名` 和这个密钥。

每台电脑都要这样填一次：自建服务端不会自动发放组网密钥。没填之前，客户端日志里会反复出现「申请组网密钥失败」，不影响其他功能。

## 6. 更新和备份

更新：

```bash
git pull
docker compose up -d --build --wait
```

所有数据都在 `data/` 目录和 `.env` 文件里。备份前先停止服务，避免复制到写了一半的数据库：

```bash
docker compose stop
sudo tar -czf ~/cloudrealm-backup.tar.gz data .env
sudo chmod 600 ~/cloudrealm-backup.tar.gz
docker compose start
```

备份里有账号、节点密码和设备密钥，要放在安全的地方，不要放进代码目录。

恢复到新服务器：先做第 1 步，把备份文件放到主目录，再执行下面的命令。域名不变的话，已接入的电脑不用重新登录。

```bash
sudo tar -xzf ~/cloudrealm-backup.tar.gz
docker compose up -d --build --wait
```

## 7. 构建自己的客户端（可选）

自己构建后，登录页默认就是你的服务器。

macOS 版要在 Mac 上构建，需要 Go、Node.js 和 Xcode 命令行工具：

```bash
cd smartrealm/agent-ui && npm ci && cd ../agent
SR_SITE_ORIGIN=https://sub.example.com SR_CN_ENTRY_ORIGIN=https://sub.example.com SR_TARGET_IP=203.0.113.10 ./build.sh
```

程序在 `dist/`。制作安装包用 `package-apps.sh`，它需要一份签名过的内核文件，说明在脚本开头。

客户端只安装签名正确的更新和内核。只是换成自己的服务器地址，不用换签名密钥。要自己发布更新才需要换，在 `smartrealm/agent` 目录生成一对：

```bash
mkdir -p ~/.config/my-release-signing
go run ../ops/sign-release.go -gen -key ~/.config/my-release-signing/release.key -pub ~/.config/my-release-signing/release.pub
```

把公钥填进 `main.go` 的 `releaseVerifyPubKeyHex` 和 `../ops/server/agent_releases.py` 的 `RELEASE_PUB_HEX`，再构建。换了密钥后，官方签名的内核文件不再被接受，要用同一把私钥重新签，做法见 `../ops/sign-core.sh` 开头。私钥不要放进仓库。

## 常见问题

- **证书申请失败**：确认域名已经解析到这台服务器，并且 80、443 端口能从公网访问。用 `docker compose logs caddy` 看原因。
- **登录时提示没有分配订阅**：在后台把订阅分配给这个账号。
- **登录时提示要人机验证**：客户端里无法完成人机验证，请在后台关闭它，或者在网页里生成激活码再填到客户端。
- **看某个组件的日志**：`docker compose logs --tail 100 backend`，也可以换成 `panel`、`signal`、`headscale`。
