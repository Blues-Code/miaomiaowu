//go:build !windows

package main

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
)

// 打开抗指纹时本机订阅还是旧的：应自动同步一次再打开，而不是让用户自己去更新订阅。
func TestSetSSFPModeSyncsOutdatedSubscription(t *testing.T) {
	old := fmt.Sprintf(rigSubscription, "v1")
	withChannel := strings.Replace(fmt.Sprintf(rigSubscription, "v2"), "rules:",
		"  - {name: \""+ssfpTargetGroupForOS()+"\", type: select, proxies: [a]}\nrules:", 1)

	for name, c := range map[string]struct {
		sub  string // 服务器上最新的订阅
		want error  // nil 表示应当打开
	}{
		"最新订阅里有通道": {withChannel, nil},
		"最新订阅里也没有": {old, errSSFPNotInSubscription},
	} {
		t.Run(name, func(t *testing.T) {
			r := newCoreRig(t)
			r.mustStart()
			if r.Status(false).SSFPAvailable {
				t.Fatal("旧订阅里不该有抗指纹通道")
			}
			r.setSub(c.sub)
			if err := r.SetSSFPMode(context.Background(), true); !errors.Is(err, c.want) {
				t.Fatalf("得到 %v，应为 %v", err, c.want)
			}
			if on := r.Status(false).SSFPEnabled; on != (c.want == nil) {
				t.Fatalf("开关状态 %v 不对", on)
			}
			// 没打开时不能留下“想要打开”的记录，否则以后订阅一更新就会自己打开
			if r.cfg.SSFPMode != (c.want == nil) {
				t.Fatal("保存的设置和实际状态不一致")
			}
		})
	}

	t.Run("下载失败时说明原因", func(t *testing.T) {
		r := newCoreRig(t)
		r.mustStart()
		r.setSub("")
		err := r.SetSSFPMode(context.Background(), true)
		if err == nil || !strings.Contains(err.Error(), "同步最新订阅也没有成功") {
			t.Fatalf("错误没有说明原因：%v", err)
		}
	})

	t.Run("关闭时不需要下载", func(t *testing.T) {
		r := newCoreRig(t)
		r.mustStart()
		r.setSub("")
		if err := r.SetSSFPMode(context.Background(), false); err != nil {
			t.Fatal(err)
		}
	})
}
