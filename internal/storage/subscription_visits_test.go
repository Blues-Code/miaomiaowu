package storage

import (
	"context"
	"fmt"
	"testing"
	"time"
)

func addVisit(t *testing.T, repo *TrafficRepository, v SubscriptionVisit) {
	t.Helper()
	v.FID, v.Username = 1, "alice"
	if v.Visited == 0 {
		v.Visited = time.Now().Unix()
	}
	if err := repo.AddSubscriptionVisit(context.Background(), v); err != nil {
		t.Fatal(err)
	}
}

func uniqueIPs(t *testing.T, repo *TrafficRepository) int {
	t.Helper()
	since := time.Now().Add(-24 * time.Hour).Unix()
	one, err := repo.GetUserVisitStats24h(context.Background(), "alice", since)
	if err != nil {
		t.Fatal(err)
	}
	all, err := repo.ListUserVisitStats24h(context.Background(), since)
	if err != nil {
		t.Fatal(err)
	}
	if len(all["alice"].UniqueIPs) != len(one.UniqueIPs) {
		t.Fatalf("两处统计不一致: %v / %v", all["alice"].UniqueIPs, one.UniqueIPs)
	}
	return len(one.UniqueIPs)
}

// 24 小时 IP 配额按访问记录计算,任何一类刷屏都不能把其他来源 IP 从记录里挤掉。
func TestVisitFloodDoesNotResetIPQuota(t *testing.T) {
	for name, flood := range map[string]SubscriptionVisit{
		"被拦截的请求":    {IP: "203.0.113.50", Status: "blocked_quota"},
		"设备专属链接":    {IP: "203.0.113.51", AuthKind: "desktop_device", DeviceID: "d1"},
		"同一 IP 反复拉": {IP: "198.51.100.3"},
	} {
		t.Run(name, func(t *testing.T) {
			repo := newTestRepo(t)
			defer repo.Close()
			for i := 1; i <= 3; i++ {
				addVisit(t, repo, SubscriptionVisit{IP: fmt.Sprintf("198.51.100.%d", i)})
			}
			// 先批量写入刷屏记录,再走一次正常写入触发清理。
			status, kind := firstNonEmpty(flood.Status, "ok"), firstNonEmpty(flood.AuthKind, "user_token")
			mustExec(t, repo, `WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM s WHERE i < ?)
				INSERT INTO subscription_visits(fid, username, source_ip, client, visited, auth_kind, status)
				SELECT 1, 'alice', ?, 'c', ?, ?, ? FROM s`, visitKeepNaked+50, flood.IP, time.Now().Unix(), kind, status)
			addVisit(t, repo, flood)
			if n := uniqueIPs(t, repo); n != 3 {
				t.Fatalf("来源 IP 数 = %d, 期望仍为 3", n)
			}
			if n := countRows(t, repo, `SELECT COUNT(*) FROM subscription_visits`); n > visitKeepNaked+10 {
				t.Fatalf("记录没有清理: %d 条", n)
			}
		})
	}
}

func TestDevicePullsDoNotCountAsUniqueIPs(t *testing.T) {
	repo := newTestRepo(t)
	defer repo.Close()
	addVisit(t, repo, SubscriptionVisit{IP: "198.51.100.1"})
	addVisit(t, repo, SubscriptionVisit{IP: "198.51.100.2", AuthKind: "mobile_device", DeviceID: "m-1"})
	addVisit(t, repo, SubscriptionVisit{IP: "198.51.100.3", AuthKind: "desktop_device", DeviceID: "d-1"})
	if n := uniqueIPs(t, repo); n != 1 {
		t.Fatalf("来源 IP 数 = %d, 期望 1", n)
	}
}

func TestVisitRetention(t *testing.T) {
	repo := newTestRepo(t)
	defer repo.Close()
	now := time.Now().Unix()
	addVisit(t, repo, SubscriptionVisit{IP: "198.51.100.1", Visited: now - visitRetentionSeconds - 60})
	addVisit(t, repo, SubscriptionVisit{IP: "198.51.100.2", Visited: now - visitRetentionSeconds + 60})
	addVisit(t, repo, SubscriptionVisit{IP: "198.51.100.3", Visited: now})
	if n := countRows(t, repo, `SELECT COUNT(*) FROM subscription_visits`); n != 2 {
		t.Fatalf("应只清理超过保留期的记录, 剩 %d 条", n)
	}
	// 大量不同 IP 也有硬上限。
	mustExec(t, repo, `WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM s WHERE i < ?)
		INSERT INTO subscription_visits(fid, username, source_ip, client, visited) SELECT 1, 'alice', 'ip-' || i, 'c', ? FROM s`, visitMaxNaked+100, now)
	addVisit(t, repo, SubscriptionVisit{IP: "198.51.100.4"})
	if n := countRows(t, repo, `SELECT COUNT(*) FROM subscription_visits`); n != visitMaxNaked {
		t.Fatalf("记录数 = %d, 期望上限 %d", n, visitMaxNaked)
	}
}

func TestVisitListShowsEveryClass(t *testing.T) {
	repo := newTestRepo(t)
	defer repo.Close()
	mustExec(t, repo, `INSERT INTO subscribe_files(id, name, url, type, filename) VALUES(1, 's', '', 'create', 's.yaml')`)
	addVisit(t, repo, SubscriptionVisit{IP: "198.51.100.1"})
	for i := 0; i < 60; i++ {
		addVisit(t, repo, SubscriptionVisit{IP: "203.0.113.1", Status: "blocked_strict"})
	}
	visits, err := repo.SubscriptionVisits(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(visits) != 31 || visits[len(visits)-1].IP != "198.51.100.1" {
		t.Fatalf("正常记录应仍在列表里, 共 %d 条", len(visits))
	}
}
