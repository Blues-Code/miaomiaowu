//go:build darwin || windows

package main

import "testing"

// 服务商名称从节点名里取，不能把别的用户的节点标成某个固定机场。
func TestInferRouteProvider(t *testing.T) {
	for name, want := range map[string]string{
		"DMIT-LAX-01":   "DMIT",
		"Future-HK-01":  "Future",
		"fu-example-01": "fu",
		"example 香港 01": "example",
	} {
		if got := inferRouteProvider(name); got != want {
			t.Errorf("%s 得到 %q，应为 %q", name, got, want)
		}
	}
}
