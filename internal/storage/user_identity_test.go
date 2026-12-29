package storage

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func mustCreateUser(t *testing.T, repo *TrafficRepository, name, role string) {
	t.Helper()
	if err := repo.CreateUser(context.Background(), name, "", "", "hash-"+name, role, ""); err != nil {
		t.Fatalf("CreateUser(%s): %v", name, err)
	}
}

func mustExec(t *testing.T, repo *TrafficRepository, stmt string, args ...any) {
	t.Helper()
	if _, err := repo.db.Exec(stmt, args...); err != nil {
		t.Fatalf("exec %q: %v", stmt, err)
	}
}

func countRows(t *testing.T, repo *TrafficRepository, query string, args ...any) int {
	t.Helper()
	var n int
	if err := repo.db.QueryRow(query, args...).Scan(&n); err != nil {
		t.Fatalf("query %q: %v", query, err)
	}
	return n
}

func mustRename(t *testing.T, repo *TrafficRepository, from, to string) {
	t.Helper()
	if err := repo.RenameUser(context.Background(), from, to); err != nil {
		t.Fatalf("RenameUser(%s → %s): %v", from, to, err)
	}
}

// seedOwnedRows 在每张登记过的业务表里给 username 写一行。必填列按类型自动补值,
// 所以新登记的表会自动纳入测试。
func seedOwnedRows(t *testing.T, repo *TrafficRepository, username string) {
	t.Helper()
	for i, c := range userOwnedColumns {
		rows, err := repo.db.Query(fmt.Sprintf(`SELECT name, type, "notnull", dflt_value IS NOT NULL, pk FROM pragma_table_info('%s')`, c.table))
		if err != nil {
			t.Fatal(err)
		}
		cols, args := []string{c.column}, []any{username}
		for rows.Next() {
			var name, typ string
			var notNull, hasDefault bool
			var pk int
			if err := rows.Scan(&name, &typ, &notNull, &hasDefault, &pk); err != nil {
				t.Fatal(err)
			}
			if name == c.column || hasDefault || (name == "id" && strings.EqualFold(typ, "INTEGER")) || (!notNull && pk == 0) {
				continue
			}
			var v any = fmt.Sprintf("%s-%s-%d", username, name, i)
			switch strings.ToUpper(typ) {
			case "INTEGER":
				v = 1
			case "TIMESTAMP", "DATETIME":
				v = time.Now()
			}
			cols, args = append(cols, name), append(args, v)
		}
		rows.Close()
		mustExec(t, repo, fmt.Sprintf(`INSERT INTO %s(%s) VALUES(%s)`, c.table, strings.Join(cols, ","),
			strings.TrimSuffix(strings.Repeat("?,", len(cols)), ",")), args...)
	}
}

func TestRenameUserMovesEverythingOwned(t *testing.T) {
	repo := newTestRepo(t)
	defer repo.Close()
	mustCreateUser(t, repo, "boss", RoleAdmin)
	mustCreateUser(t, repo, "alice", RoleUser)
	mustCreateUser(t, repo, "bob", RoleUser)
	seedOwnedRows(t, repo, "alice")
	seedOwnedRows(t, repo, "bob")

	mustRename(t, repo, "alice", "Alicia")

	for _, c := range userOwnedColumns {
		for name, want := range map[string]int{"alice": 0, "Alicia": 1, "bob": 1} {
			if got := countRows(t, repo, fmt.Sprintf(`SELECT COUNT(*) FROM %s WHERE %s = ?`, c.table, c.column), name); got != want {
				t.Errorf("%s.%s 归属 %s 的行数 = %d, 期望 %d", c.table, c.column, name, got, want)
			}
		}
	}
}

// 带用户名列的表如果没有登记进 userOwnedColumns,改名就会丢数据。新增表时此测试会提醒。
func TestUserOwnedColumnsCoverSchema(t *testing.T) {
	repo := newTestRepo(t)
	defer repo.Close()
	known := map[string]bool{
		"users.username": true, "retired_usernames.username": true, "mesh_identities.username": true, // 由改名事务单独处理
		"sr_routing.owner": true, "sr_routing_history.owner": true, // users 表上的触发器跟随
		"rule_versions.created_by": true, "notifications.created_by": true, "speed_testers.created_by": true, "security_events.username": true, // 历史记录,只作展示
	}
	for _, c := range userOwnedColumns {
		known[c.table+"."+c.column] = true
	}
	rows, err := repo.db.Query(`SELECT m.name, p.name FROM sqlite_master m JOIN pragma_table_info(m.name) p
		WHERE m.type = 'table' AND p.name IN ('username', 'owner', 'created_by')`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var table, column string
		if err := rows.Scan(&table, &column); err != nil {
			t.Fatal(err)
		}
		if !known[table+"."+column] {
			t.Errorf("%s.%s 按用户名归属,但没有登记到 userOwnedColumns", table, column)
		}
	}
}

func TestUsernameRenamesAlwaysPointToCurrentName(t *testing.T) {
	repo := newTestRepo(t)
	defer repo.Close()
	ctx := context.Background()
	mustCreateUser(t, repo, "boss", RoleAdmin)
	mustCreateUser(t, repo, "a1", RoleUser)

	check := func(want map[string]string) {
		t.Helper()
		got, err := repo.UsernameRenames(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if fmt.Sprint(got) != fmt.Sprint(want) {
			t.Fatalf("username_renames = %v, 期望 %v", got, want)
		}
		for old, current := range want {
			if name, err := repo.ResolveUsername(ctx, old); err != nil || name != current {
				t.Fatalf("ResolveUsername(%s) = %s, %v", old, name, err)
			}
		}
	}
	mustRename(t, repo, "a1", "a2")
	check(map[string]string{"a1": "a2"})
	mustRename(t, repo, "a2", "a3")
	check(map[string]string{"a1": "a3", "a2": "a3"})
	// 改回自己的旧名:那一行必须消失,否则成环。
	mustRename(t, repo, "a3", "a1")
	check(map[string]string{"a2": "a1", "a3": "a1"})
	mustRename(t, repo, "a1", "A1")
	check(map[string]string{"a1": "A1", "a2": "A1", "a3": "A1"})
	if countRows(t, repo, `SELECT COUNT(*) FROM username_renames WHERE renamed_at <= 0`) != 0 {
		t.Fatal("renamed_at 必须是时间戳")
	}
}

func TestUsernameCannotBeTakenOver(t *testing.T) {
	repo := newTestRepo(t)
	defer repo.Close()
	ctx := context.Background()
	mustCreateUser(t, repo, "boss", RoleAdmin)
	mustCreateUser(t, repo, "alice", RoleUser)
	mustCreateUser(t, repo, "bob", RoleUser)
	mustCreateUser(t, repo, "gone", RoleUser)
	mustRename(t, repo, "alice", "alicia")
	if err := repo.DeleteUser(ctx, "gone"); err != nil {
		t.Fatal(err)
	}

	// 改名失败必须整体回滚。
	for name, want := range map[string]error{
		"alice": ErrUsernameReserved, "ALICE": ErrUsernameReserved, // 别人的旧名
		"Alicia": ErrUserExists, "boss": ErrUserExists, "BOSS": ErrUserExists,
		"gone": ErrUsernameReserved, "Gone": ErrUsernameReserved, // 已删除账号
	} {
		if err := repo.RenameUser(ctx, "bob", name); !errors.Is(err, want) {
			t.Errorf("bob 改名为 %s: err = %v, 期望 %v", name, err, want)
		}
	}
	if _, err := repo.GetUser(ctx, "bob"); err != nil {
		t.Fatalf("改名失败后原账号应保持不变: %v", err)
	}
	for name, want := range map[string]error{
		"alice": ErrUsernameReserved, "Alice": ErrUsernameReserved,
		"ALICIA": ErrUserExists, "Bob": ErrUserExists,
	} {
		if err := repo.CreateUser(ctx, name, "", "", "h", RoleUser, ""); !errors.Is(err, want) {
			t.Errorf("新建 %s: err = %v, 期望 %v", name, err, want)
		}
	}
	// 管理员可以重新启用已删除账号的名字;本人可以改回自己的旧名。
	mustCreateUser(t, repo, "gone", RoleUser)
	mustRename(t, repo, "alicia", "alice")

	// 改过名的账号删除后,它的全部名字都不能再分配。
	mustRename(t, repo, "alice", "alice2")
	if err := repo.DeleteUser(ctx, "alice2"); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"alice", "alicia", "alice2"} {
		if err := repo.CreateUser(ctx, name, "", "", "h", RoleUser, ""); !errors.Is(err, ErrUsernameReserved) {
			t.Errorf("新建 %s: err = %v, 期望 ErrUsernameReserved", name, err)
		}
	}
	if err := repo.RenameUser(ctx, "nobody", "someone"); !errors.Is(err, ErrUserNotFound) {
		t.Fatalf("不存在的用户改名: %v", err)
	}
}

// 旧版本改名不迁移手机和节点,残留在旧名下的数据属于改名者,不能被后来者继承。
func TestUsernameWithLeftoverDataIsRefused(t *testing.T) {
	ctx := context.Background()
	for what, stmt := range map[string]string{
		"手机":   `INSERT INTO mobile_devices(id, fid, owner, token) VALUES('m-1', 1, 'ghost', 'tok')`,
		"节点":   `INSERT INTO nodes(username, raw_url, node_name, protocol, parsed_config, clash_config) VALUES('ghost', '', 'n', 'ss', '{}', '{}')`,
		"外部订阅": `INSERT INTO external_subscriptions(username, name, url) VALUES('ghost', 'n', 'https://airport.example/x')`,
	} {
		t.Run(what, func(t *testing.T) {
			repo := newTestRepo(t)
			defer repo.Close()
			mustCreateUser(t, repo, "boss", RoleAdmin)
			mustCreateUser(t, repo, "bob", RoleUser)
			mustExec(t, repo, stmt)
			if err := repo.CreateUser(ctx, "ghost", "", "", "h", RoleUser, ""); !errors.Is(err, ErrUsernameHasData) {
				t.Errorf("新建: %v", err)
			}
			if err := repo.RenameUser(ctx, "bob", "ghost"); !errors.Is(err, ErrUsernameHasData) {
				t.Errorf("改名: %v", err)
			}
		})
	}
}

func TestExistingCaseVariantAccountsKeepWorking(t *testing.T) {
	repo := newTestRepo(t)
	defer repo.Close()
	ctx := context.Background()
	mustCreateUser(t, repo, "wei", RoleAdmin)
	// 旧版本允许建出仅大小写不同的账号
	mustExec(t, repo, `INSERT INTO users(username, password_hash, role, is_active) VALUES('Wei', 'hash-Wei', 'user', 1)`)
	if err := repo.migrateUserIdentity(ctx); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"wei", "Wei"} {
		u, err := repo.GetUser(ctx, name)
		if err != nil || u.Username != name || u.PasswordHash != "hash-"+name {
			t.Fatalf("GetUser(%s) = %+v, %v", name, u, err)
		}
	}
	mustRename(t, repo, "Wei", "weiwei")
	if u, err := repo.GetUser(ctx, "wei"); err != nil || u.Role != RoleAdmin {
		t.Fatalf("另一个账号不应受影响: %+v, %v", u, err)
	}
}

func TestDeleteUserCleansUp(t *testing.T) {
	repo := newTestRepo(t)
	defer repo.Close()
	ctx := context.Background()
	mustCreateUser(t, repo, "boss", RoleAdmin)
	mustCreateUser(t, repo, "alice", RoleUser)
	mustCreateUser(t, repo, "bob", RoleUser)
	seedOwnedRows(t, repo, "alice")
	seedOwnedRows(t, repo, "bob")
	phone, err := repo.CreateMobileDevice(ctx, MobileDeviceCreate{FID: 1, Owner: "alice", Label: "p", Platform: "ios"})
	if err != nil {
		t.Fatal(err)
	}
	if err := repo.DeleteUser(ctx, "alice"); err != nil {
		t.Fatal(err)
	}
	for _, c := range userOwnedColumns {
		if c.table == "mobile_devices" {
			continue
		}
		for name, want := range map[string]int{"alice": 0, "bob": 1} {
			if got := countRows(t, repo, fmt.Sprintf(`SELECT COUNT(*) FROM %s WHERE %s = ?`, c.table, c.column), name); got != want {
				t.Errorf("%s 归属 %s 的行数 = %d, 期望 %d", c.table, name, got, want)
			}
		}
	}
	if _, err := repo.GetMobileDeviceByToken(ctx, phone.Token); !errors.Is(err, ErrMobileDeviceRevoked) {
		t.Fatalf("已删除用户的手机链接应被吊销: %v", err)
	}
	if n := countRows(t, repo, `SELECT COUNT(*) FROM mobile_devices WHERE owner = 'bob' AND revoked = 0`); n != 1 {
		t.Fatalf("其他用户的手机不应受影响: %d", n)
	}
	if err := repo.DeleteUser(ctx, "alice"); !errors.Is(err, ErrUserNotFound) {
		t.Fatalf("重复删除: %v", err)
	}
}

func meshNamespace(t *testing.T, repo *TrafficRepository, username string) string {
	t.Helper()
	ns, err := repo.MeshNamespace(context.Background(), username)
	if err != nil {
		t.Fatalf("MeshNamespace(%s): %v", username, err)
	}
	return ns
}

func TestMeshNamespaceFollowsUserNotName(t *testing.T) {
	repo := newTestRepo(t)
	defer repo.Close()
	ctx := context.Background()
	mustCreateUser(t, repo, "wei", RoleAdmin)
	mustCreateUser(t, repo, "lei", RoleUser)
	mustCreateUser(t, repo, "小王", RoleUser)
	if ns := meshNamespace(t, repo, "wei"); ns != "wei" {
		t.Fatalf("首次使用应沿用规范化后的用户名, 得到 %q", ns)
	}
	if ns := meshNamespace(t, repo, "小王"); ns != "" {
		t.Fatalf("无法规范化的用户名应返回空串, 得到 %q", ns)
	}
	// 能规范化成别人成员名的新名字:成员名保持不变。
	for _, name := range []string{"wei_", "Wei."} {
		mustRename(t, repo, "lei", name)
		if ns := meshNamespace(t, repo, name); ns != "lei" {
			t.Fatalf("改名为 %s 后成员名 = %q, 期望 lei", name, ns)
		}
		mustRename(t, repo, name, "lei")
	}
	// 没有成员名的用户也不能靠改名认领别人的。
	mustRename(t, repo, "小王", "wei-")
	if ns := meshNamespace(t, repo, "wei-"); ns == "" || ns == "wei" {
		t.Fatalf("改名后不能得到别人的成员名: %q", ns)
	}
	// 管理员新建的账号与现有成员名冲突时单独分配。
	mustCreateUser(t, repo, "_wei", RoleUser)
	if ns := meshNamespace(t, repo, "_wei"); ns == "wei" || !strings.HasPrefix(ns, "wei-") {
		t.Fatalf("冲突时应加后缀: %q", ns)
	}
	// 删除账号后同名重建,不能接手旧账号在 Headscale 里的设备。
	if err := repo.DeleteUser(ctx, "lei"); err != nil {
		t.Fatal(err)
	}
	if err := repo.CreateUser(ctx, "lei.", "", "", "h", RoleUser, ""); err != nil {
		t.Fatal(err)
	}
	if ns := meshNamespace(t, repo, "lei."); ns == "lei" {
		t.Fatal("已删除账号的成员名不能再分配")
	}
}

// 模拟升级前已在使用的数据库:没有新表、带旧触发器,并且有会冲突的存量数据。
func TestUpgradePopulatedDatabase(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "old.db")
	open := func() *TrafficRepository {
		t.Helper()
		repo, err := NewTrafficRepository(dbPath)
		if err != nil {
			t.Fatalf("打开数据库: %v", err)
		}
		return repo
	}
	repo := open()
	mustExec(t, repo, `DROP TABLE username_renames`)
	mustExec(t, repo, `DROP TABLE retired_usernames`)
	mustExec(t, repo, `DROP TABLE mesh_identities`)
	mustExec(t, repo, `DROP TABLE rule_template_owners`)
	mustExec(t, repo, `DROP INDEX idx_subscription_visits_ip`)
	mustExec(t, repo, `CREATE TRIGGER limit_subscription_visits AFTER INSERT ON subscription_visits
		BEGIN DELETE FROM subscription_visits WHERE fid=NEW.fid AND id <= (
			SELECT id FROM subscription_visits WHERE fid=NEW.fid ORDER BY id DESC LIMIT 1 OFFSET 30); END`)
	for i, name := range []string{"Wei", "wei", "lei_", "lei.", "小王"} {
		mustExec(t, repo, `INSERT INTO users(username, password_hash, role, is_active, created_at) VALUES(?, 'h', 'user', 1, ?)`,
			name, fmt.Sprintf("2026-01-0%d 00:00:00", i+1))
	}
	mustExec(t, repo, `INSERT INTO subscribe_files(id, name, url, type, filename) VALUES(1, 's1', '', 'create', 's1.yaml'), (2, 's2', '', 'create', 's2.yaml')`)
	mustExec(t, repo, `INSERT INTO user_subscriptions(username, subscription_id) VALUES('Wei', 1), ('wei', 1), ('Wei', 2)`)
	mustExec(t, repo, `INSERT INTO user_tokens(username, token) VALUES('Wei', 'keep-this-token')`)
	mustExec(t, repo, `INSERT INTO mobile_devices(id, fid, owner, label, platform, client, pull_count, token) VALUES
		('auto-1-android-v2rayng', 1, 'Wei', '共用', 'android', 'v2rayng', 9, ''),
		('auto-2-ios-shadowrocket', 2, 'Wei', '我的手机', 'ios', 'shadowrocket', 7, ''),
		('m-real', 1, 'wei', '真手机', 'ios', '', 3, 'device-token')`)
	for i := 0; i < 30; i++ {
		mustExec(t, repo, `INSERT INTO subscription_visits(fid, username, source_ip, client, visited) VALUES(1, 'Wei', ?, 'c', ?)`,
			fmt.Sprintf("198.51.100.%d", i), time.Now().Unix())
	}
	repo.Close()

	var autoID string
	namespaces := map[string]string{}
	for boot := 1; boot <= 3; boot++ {
		repo := open()
		ctx := context.Background()
		for name, want := range map[string]string{"wei": "wei", "Wei": "wei-", "lei_": "lei", "lei.": "lei-", "小王": ""} {
			ns := meshNamespace(t, repo, name)
			// 成员名与用户名完全一致的优先,其余按注册先后;冲突者得到带后缀的独立名字。
			if strings.HasSuffix(want, "-") {
				if !strings.HasPrefix(ns, want) {
					t.Fatalf("第 %d 次启动: %s 的成员名 = %q", boot, name, ns)
				}
			} else if ns != want {
				t.Fatalf("第 %d 次启动: %s 的成员名 = %q, 期望 %q", boot, name, ns, want)
			}
			if prev, ok := namespaces[name]; ok && prev != ns {
				t.Fatalf("重启后成员名变了: %s %q → %q", name, prev, ns)
			}
			namespaces[name] = ns
		}
		if n := countRows(t, repo, `SELECT COUNT(*) FROM mobile_devices WHERE fid = 1 AND id LIKE 'auto-%'`); n != 0 {
			t.Fatal("多人共用订阅的旧自动记录应删除")
		}
		var id, label string
		if err := repo.db.QueryRow(`SELECT id, label FROM mobile_devices WHERE fid = 2`).Scan(&id, &label); err != nil || label != "我的手机" {
			t.Fatalf("单人订阅的自动记录应保留: %s %v", label, err)
		}
		if id == "auto-2-ios-shadowrocket" || (autoID != "" && autoID != id) {
			t.Fatalf("自动记录 id 应只换一次: %q → %q", autoID, id)
		}
		autoID = id
		if d, err := repo.GetMobileDeviceByToken(ctx, "device-token"); err != nil || d.Label != "真手机" {
			t.Fatalf("已登记手机不应受影响: %+v %v", d, err)
		}
		if tok, err := repo.UserToken(ctx, "Wei"); err != nil || tok != "keep-this-token" {
			t.Fatalf("用户 token 不应变化: %q %v", tok, err)
		}
		// 旧触发器必须已删除,第 31 条不能再挤掉最早的一条。
		if err := repo.AddSubscriptionVisit(ctx, SubscriptionVisit{FID: 1, Username: "Wei", IP: "203.0.113.1", Visited: time.Now().Unix()}); err != nil {
			t.Fatal(err)
		}
		if n := countRows(t, repo, `SELECT COUNT(*) FROM subscription_visits WHERE fid = 1`); n != 30+boot {
			t.Fatalf("第 %d 次启动后访问记录 = %d 条, 期望 %d", boot, n, 30+boot)
		}
		repo.Close()
	}
}
