package main

import (
	"errors"
	"testing"
	"time"
)

// 听说新版本和真正换上新版本是两回事：代理没开时听说的版本，等内置内核开起来必须补下载。
func TestSubRevisionNext(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	for name, c := range map[string]struct {
		seen, loaded, rev string
		builtin           bool
		want              subStep
	}{
		"服务器没有报版本":            {"a", "a", "", true, subNothing},
		"内置内核已是最新":            {"a", "a", "a", true, subNothing},
		"内置内核落后":              {"a", "a", "b", true, subLoad},
		"代理没开时听说过，开起来后要补上":    {"b", "a", "b", true, subLoad},
		"从旧版客户端升级，不清楚换上的是哪一版": {"b", "", "b", true, subLoad},
		"别的代理软件：第一次听说只记下":     {"", "", "a", false, subRemember},
		"别的代理软件：有新版本要提醒":      {"a", "", "b", false, subTell},
		"别的代理软件：同一版本不重复提醒":    {"b", "a", "b", false, subNothing},
	} {
		t.Run(name, func(t *testing.T) {
			var s subRevisionSync
			if got := s.next(c.seen, c.loaded, c.rev, c.builtin, now); got != c.want {
				t.Fatalf("得到 %v，应为 %v", got, c.want)
			}
		})
	}
}

// 下载期间不重复开始；失败后隔一段时间再试，成功后不再试。
func TestSubRevisionNextRetries(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	var s subRevisionSync
	step := func(at time.Time) subStep { return s.next("b", "a", "b", true, at) }
	if step(now) != subLoad || step(now) != subNothing {
		t.Fatal("正在下载时不应再开始一次")
	}
	s.finish("b", errors.New("断网"), now)
	if step(now.Add(time.Minute)) != subNothing {
		t.Fatal("刚失败不应马上重试")
	}
	if step(now.Add(subRevisionRetry)) != subLoad {
		t.Fatal("过了间隔应当重试")
	}
}
