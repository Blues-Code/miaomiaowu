# 服务器端脚本

线上只用这个目录，不存在第二份。各文件装到服务器的位置：

| 文件 | 位置 |
|---|---|
| `smartrealm-overview.py`、`smartrealm-notifier.py`，以及它们引用的 `agent_releases`、`alert_store`、`computer_hw`、`operations`、`security_telemetry`、`smartrealm_access`、`smartrealm_devices`、`smartrealm_sites` | `/usr/local/lib/` |
| `sampler.py`、`usage.py`、`quality.py` | `/opt/smartrealm-miaomiaowu/` |
| `smartrealm-backup.sh` | `/usr/local/sbin/` |
| `../systemd/*.service`、`*.timer` | `/etc/systemd/system/` |
| `../systemd/smartrealm.tmpfiles.conf` | `/etc/tmpfiles.d/smartrealm.conf` |

- 核对线上装的是哪个版本：`SR_SSH_HOST=<主机> ./smartrealm/ops/check-deployed.sh`，只读，不改任何东西。
- 线上地址、IP 等写在 `/etc/smartrealm.env`，仓库里只有示例值。
- 带真实域名、IP 或密钥的配置（`../caddy/`、`../proxy/`、`../bridge/` 和 `pool.js`）在仓库里是占位模板，用 `../live_config.py` 核对和安装。真实值只在服务器的 `/etc/smartrealm-render.json`，新增占位值时要先补进这个文件。
- 安装 Caddy 配置会 `reload`，现有代理长连接 5 分钟后断开重连，尽量在空闲时做。出错会自动还原，也可以用 `live_config.py rollback <备份编号>` 手动还原。
- `pool.js` 只是模板，实际生效的是 `traffic.db` 里 `override_scripts` 的内容。安装时会保留线上的屏蔽名单。
- `release_publish.py`、`smartrealm-restore.sh` 在需要时手动运行，不常驻。
