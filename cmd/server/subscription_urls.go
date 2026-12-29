package main

import (
	"fmt"
	"os"
	"path/filepath"

	"miaomiaowu/internal/storage"
)

const subscriptionURLsUsage = `用法（先停止服务，在程序的工作目录执行）：
  server subscription-urls decrypt   把库内订阅地址和节点配置还原成明文，供回退到旧版本前使用
  server subscription-urls forget    密钥丢失时，清掉解不开的订阅地址和节点配置，之后在面板里重填地址、重新同步或导入节点`

func runSubscriptionURLs(args []string) int {
	path := filepath.Join("data", "traffic.db")
	action := ""
	if len(args) == 1 {
		action = args[0]
	}
	var changed int
	var err error
	switch action {
	case "decrypt":
		changed, err = storage.DecryptStoredURLs(path)
	case "forget":
		changed, err = storage.ForgetStoredURLs(path)
	default:
		fmt.Fprintln(os.Stderr, subscriptionURLsUsage)
		return 2
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "失败，未做任何改动:", err)
		return 1
	}
	fmt.Printf("完成，改动 %d 条\n", changed)
	return 0
}
