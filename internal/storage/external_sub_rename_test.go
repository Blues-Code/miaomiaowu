package storage

import (
	"context"
	"strings"
	"testing"
)

// 订阅文件标签和代理集合分组是管理员的全局配置,普通用户给自己的同名订阅改名时不能改到它们。
func TestExternalSubRenameCascadeIsScoped(t *testing.T) {
	repo := newTestRepo(t)
	defer repo.Close()
	ctx := context.Background()
	mustCreateUser(t, repo, "boss", RoleAdmin)
	mustCreateUser(t, repo, "alice", RoleUser)
	ids := map[string]int64{}
	nodes := map[string]int64{}
	for _, u := range []string{"boss", "alice"} {
		id, err := repo.CreateExternalSubscription(ctx, ExternalSubscription{Username: u, Name: "机场A", URL: "https://airport.example/" + u})
		if err != nil {
			t.Fatal(err)
		}
		ids[u] = id
		nodes[u] = mustCreateNode(t, repo, Node{Username: u, NodeName: "n-" + u, Protocol: "ss", ParsedConfig: "{}", ClashConfig: "{}", Enabled: true, Tag: "机场A", Tags: []string{"机场A", "x"}}).ID
	}
	file, err := repo.CreateSubscribeFile(ctx, SubscribeFile{Name: "s", Type: SubscribeTypeCreate, Filename: "s.yaml", SelectedTags: []string{"机场A", "其他"}})
	if err != nil {
		t.Fatal(err)
	}
	if err := repo.ensureProviderGroupsTable(ctx); err != nil {
		t.Fatal(err)
	}
	mustExec(t, repo, `INSERT INTO provider_preset_groups(id, name, providers_json) VALUES('g1', '组', '["机场A"]')`)

	rename := func(user, name string) {
		t.Helper()
		if err := repo.UpdateExternalSubscription(ctx, ExternalSubscription{ID: ids[user], Username: user, Name: name, URL: "https://airport.example/" + user}); err != nil {
			t.Fatal(err)
		}
	}
	state := func() (string, string) {
		t.Helper()
		f, err := repo.GetSubscribeFileByID(ctx, file.ID)
		if err != nil {
			t.Fatal(err)
		}
		var group string
		if err := repo.db.QueryRow(`SELECT providers_json FROM provider_preset_groups WHERE id = 'g1'`).Scan(&group); err != nil {
			t.Fatal(err)
		}
		return strings.Join(f.SelectedTags, ","), group
	}
	nodeTags := func(user string) string {
		t.Helper()
		n, err := repo.GetNode(ctx, nodes[user], user)
		if err != nil {
			t.Fatal(err)
		}
		return strings.Join(n.Tags, ",")
	}

	rename("alice", "我的机场")
	if tags, group := state(); tags != "机场A,其他" || group != `["机场A"]` {
		t.Fatalf("普通用户改名影响了全局配置: %s %s", tags, group)
	}
	if nodeTags("alice") != "我的机场,x" || nodeTags("boss") != "机场A,x" {
		t.Fatalf("只应更新自己的节点: alice=%s boss=%s", nodeTags("alice"), nodeTags("boss"))
	}
	rename("boss", "机场B")
	if tags, group := state(); tags != "机场B,其他" || group != `["机场B"]` || nodeTags("boss") != "机场B,x" {
		t.Fatalf("管理员改名应联动: %s %s %s", tags, group, nodeTags("boss"))
	}
}
