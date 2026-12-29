# 服务器端脚本

线上只用这个目录，不存在第二份。各文件装到服务器的位置：

| 文件 | 位置 |
|---|---|
| `smartrealm-overview.py`、`smartrealm-notifier.py`，以及它们引用的 `agent_releases`、`alert_store`、`computer_hw`、`operations`、`security_telemetry`、`smartrealm_access`、`smartrealm_devices`、`smartrealm_sites` | `/usr/local/lib/` |
| `sampler.py`、`usage.py`、`quality.py`、`pool.js` | `/opt/smartrealm-miaomiaowu/` |
| `smartrealm-backup.sh` | `/usr/local/sbin/` |
| `../systemd/*.service`、`*.timer` | `/etc/systemd/system/` |
| `../systemd/smartrealm.tmpfiles.conf` | `/etc/tmpfiles.d/smartrealm.conf` |

- 核对线上装的是哪个版本：`SR_SSH_HOST=<主机> ./smartrealm/ops/check-deployed.sh`，只读，不改任何东西。
- 线上地址、IP 等写在 `/etc/smartrealm.env`，仓库里只有示例值。
- 线上的 `pool.js` 可能带有屏蔽名单和探测参数（由 `smartrealm-notifier.py`、`usage.py` 写入），直接覆盖会丢失，先核对再替换。
- `release_publish.py`、`smartrealm-restore.sh` 在需要时手动运行，不常驻。
