# 架构决策记录

一条一行：决策 | 理由 | 日期。审查"是否违反已定架构决策"以本文件为准。

- 前端产物不入库，仓库只跟踪 `internal/web/dist/.gitkeep` 占位，vite 构建后自动写回 | 让未构建前端时 `go build/vet/test ./...` 也能编译；产物缺失时服务启动即 panic，不会静默上线空前端 | 2026-12-19
- 根目录本地编译产物（`/server`、`smartrealm/agent/smartrealm-agent`）不入库，发布二进制只走 CI | 47MB 二进制反复入库会持续膨胀仓库 | 2026-12-19
- 手机设备（mobile_devices）的增删改查、配对、扫码登记全部放在 Go 主服务（管理接口 `/api/admin/mobile-devices`，进操作审计），不放 smartrealm Python API | 设备表在 Go 的 SQLite 里，订阅下发也在 Go，跨进程实现只会两边状态不一致 | 2026-12-19
- 手机订阅链接使用设备级 token（`/api/mobile/sub/<device_token>`），不携带用户 token | 链接里带用户 token 时"吊销单台手机"无法生效；设备 token 吊销后只影响该手机 | 2026-12-19
- 扫码登记同一 URL 按 UA 分流：浏览器返回登记页，VPN 客户端直接返回订阅内容 | v2rayNG 内置扫码器只认纯 https 订阅链接（见 b083eb7），一码两用避免两套二维码 | 2026-12-19
- 仅凭 UA 自动发现的设备（`auto-` 前缀）标记为"未验证"，不能作为鉴权依据 | UA 可伪造，只用于展示 | 2026-12-19
