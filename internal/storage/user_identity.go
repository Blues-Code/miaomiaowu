package storage

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"
)

// 用户名既是登录名,也是各业务表和外部系统(灵域桌面设备登记、Headscale 组网)认人的依据。
// 这里集中处理"名字变了、人没变"的三件事:
//   - username_renames  旧名 → 当前名。Python 侧只读此表,把旧名登记的桌面设备归到改名后的账号;
//     旧名从此保留,别人不能再占用,否则会连同名下设备一起继承;
//   - retired_usernames 已删除账号的名字。只有管理员能重新启用,普通用户不能靠改名顶上去;
//   - mesh_identities   用户 → Headscale 成员名。首次分配后不变,改名只改 username 列。

const userIdentitySchema = `
CREATE TABLE IF NOT EXISTS username_renames (
    old_username TEXT PRIMARY KEY,
    new_username TEXT NOT NULL,
    renamed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_username_renames_new ON username_renames(new_username);
CREATE TABLE IF NOT EXISTS retired_usernames (
    username TEXT PRIMARY KEY,
    retired_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mesh_identities (
    namespace TEXT PRIMARY KEY,
    username TEXT,
    created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mesh_identities_username ON mesh_identities(username) WHERE username IS NOT NULL;
`

var (
	// ErrUsernameReserved 表示名字是别人用过的旧名,或属于已删除的账号。
	ErrUsernameReserved = errors.New("该用户名曾被其他账号使用，已保留，请换一个用户名")
	// ErrUsernameHasData 表示库里还有挂在这个名字下的手机或节点(旧版本改名时没有跟着迁移)。
	ErrUsernameHasData = errors.New("该用户名下仍有未归属的手机设备或节点，不能分配给新账号，请换一个用户名")
)

// userOwnedColumns 是所有"按用户名归属"的列。改名时整体迁移,删号时整体清理;
// 新增带用户名的业务表必须登记到这里。操作日志、安全事件是历史记录,不改写。
// sr_routing 由 users 表上的触发器跟随,见 routing_policy.go。
var userOwnedColumns = []struct{ table, column string }{
	{"sessions", "username"},
	{"user_tokens", "username"},
	{"user_subscriptions", "username"},
	{"user_settings", "username"},
	{"webauthn_credentials", "username"},
	{"desktop_login_keys", "username"},
	{"nodes", "username"},
	{"external_subscriptions", "username"},
	{"proxy_provider_configs", "username"},
	{"override_scripts", "username"},
	{"follow_devices", "username"},
	{"subscription_visits", "username"},
	{"mobile_devices", "owner"},
	{"notifications", "username"},
	{"notification_reads", "username"},
	{"rule_template_owners", "created_by"},
}

func (r *TrafficRepository) migrateUserIdentity(ctx context.Context) error {
	if _, err := r.db.ExecContext(ctx, userIdentitySchema); err != nil {
		return fmt.Errorf("migrate user identity: %w", err)
	}
	// 此表原本在首次使用时才建,改名事务要写它,必须先存在。
	if err := r.ensureRuleTemplateOwnersTable(ctx); err != nil {
		return fmt.Errorf("migrate rule_template_owners: %w", err)
	}
	return r.seedMeshIdentities(ctx)
}

// seedMeshIdentities 给还没有映射的存量用户登记组网成员名,沿用此前"规范化后的用户名"。
// 必须在启动时做完而不是等用户首次访问:否则有人可以先改名成会规范化出同一结果的名字,抢走别人的成员名。
// 存量用户规范化后重名时,用户名与成员名完全一致的优先,其次是注册更早的;其余的人分配独立名字。
func (r *TrafficRepository) seedMeshIdentities(ctx context.Context) error {
	return r.inTx(ctx, "seed mesh identities", func(tx *sql.Tx) error {
		names, err := queryStrings(ctx, tx, `SELECT username FROM users
			WHERE username NOT IN (SELECT username FROM mesh_identities WHERE username IS NOT NULL)
			ORDER BY created_at, username`)
		if err != nil {
			return err
		}
		for _, exact := range []bool{true, false} {
			for _, name := range names {
				if (name == SanitizeMeshUsername(name)) != exact {
					continue
				}
				if _, err := ensureMeshIdentity(ctx, tx, name, false); err != nil {
					return err
				}
			}
		}
		return nil
	})
}

// SanitizeMeshUsername 把用户名规范化为 Headscale 成员名允许的字符。不同用户名可能得到相同结果,
// 因此只能作为分配映射时的候选值,不能直接当身份使用。
func SanitizeMeshUsername(username string) string {
	raw := strings.ToLower(strings.TrimSpace(username))
	var b strings.Builder
	for _, r := range raw {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' {
			b.WriteRune(r)
		} else if r == '_' || r == '.' || r == ' ' {
			b.WriteByte('-')
		}
		if b.Len() >= 48 {
			break
		}
	}
	return strings.Trim(b.String(), "-")
}

// MeshNamespace 返回用户固定的组网成员名,没有则分配。用户名无法转成成员名(如纯中文)时返回空串。
func (r *TrafficRepository) MeshNamespace(ctx context.Context, username string) (string, error) {
	if r == nil || r.db == nil {
		return "", errors.New("traffic repository not initialized")
	}
	var namespace string
	err := r.inTx(ctx, "mesh namespace", func(tx *sql.Tx) (err error) {
		namespace, err = ensureMeshIdentity(ctx, tx, strings.TrimSpace(username), false)
		return err
	})
	return namespace, err
}

// ensureMeshIdentity 读取或分配映射。候选名已被占用(包括已删除账号留下的)时加随机后缀。
// force=true 时,无法规范化的用户名也分配一个随机成员名。
func ensureMeshIdentity(ctx context.Context, tx *sql.Tx, username string, force bool) (string, error) {
	var namespace string
	err := tx.QueryRowContext(ctx, `SELECT namespace FROM mesh_identities WHERE username = ?`, username).Scan(&namespace)
	if err == nil || !errors.Is(err, sql.ErrNoRows) {
		return namespace, err
	}
	base := SanitizeMeshUsername(username)
	if base == "" && !force {
		return "", nil
	}
	namespace = base
	for {
		if namespace != "" {
			res, err := tx.ExecContext(ctx, `INSERT INTO mesh_identities(namespace, username, created_at)
				VALUES(?, ?, ?) ON CONFLICT(namespace) DO NOTHING`, namespace, username, time.Now().Unix())
			if err != nil {
				return "", fmt.Errorf("allocate mesh identity: %w", err)
			}
			if n, _ := res.RowsAffected(); n > 0 {
				return namespace, nil
			}
		}
		suffix := make([]byte, 4)
		if _, err := rand.Read(suffix); err != nil {
			return "", err
		}
		prefix := firstNonEmpty(base, "member")
		if len(prefix) > 39 {
			prefix = strings.TrimRight(prefix[:39], "-")
		}
		namespace = prefix + "-" + hex.EncodeToString(suffix)
	}
}

// ResolveUsername 把旧用户名换成当前用户名;没有改名记录时原样返回。
// 外部系统签发的凭证里可能仍是改名前的名字。
func (r *TrafficRepository) ResolveUsername(ctx context.Context, username string) (string, error) {
	if r == nil || r.db == nil {
		return username, nil
	}
	var current string
	err := r.db.QueryRowContext(ctx, `SELECT new_username FROM username_renames WHERE old_username = ?`, username).Scan(&current)
	if errors.Is(err, sql.ErrNoRows) {
		return username, nil
	}
	return current, err
}

// UsernameRenames 返回全部"旧名 → 当前名"。
func (r *TrafficRepository) UsernameRenames(ctx context.Context) (map[string]string, error) {
	rows, err := r.db.QueryContext(ctx, `SELECT old_username, new_username FROM username_renames`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var old, current string
		if err := rows.Scan(&old, &current); err != nil {
			return nil, err
		}
		out[old] = current
	}
	return out, rows.Err()
}

// inTx 在事务里执行 fn,出错回滚。数据库只有一个连接,fn 内只能用 tx,用 r.db 会死锁。
func (r *TrafficRepository) inTx(ctx context.Context, what string, fn func(tx *sql.Tx) error) error {
	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("%s begin tx: %w", what, err)
	}
	defer tx.Rollback()
	if err := fn(tx); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("%s commit: %w", what, err)
	}
	return nil
}

func queryStrings(ctx context.Context, tx *sql.Tx, query string, args ...any) ([]string, error) {
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

func containsFold(list []string, name string) bool {
	for _, item := range list {
		if strings.EqualFold(item, name) {
			return true
		}
	}
	return false
}

// checkUsernameAvailable 校验 name 能否分配。self 是改名者当前的用户名,管理员新建账号时为空。
// 比较不区分大小写;已经存在的、仅大小写不同的账号不受影响,只限制新名字。
func checkUsernameAvailable(ctx context.Context, tx *sql.Tx, name, self string) error {
	users, err := queryStrings(ctx, tx, `SELECT username FROM users WHERE username != ?`, self)
	if err != nil {
		return fmt.Errorf("check username: %w", err)
	}
	if containsFold(users, name) {
		return ErrUserExists
	}
	// 自己用过的旧名可以改回去。
	renamed, err := queryStrings(ctx, tx, `SELECT old_username FROM username_renames WHERE new_username != ?`, self)
	if err != nil {
		return fmt.Errorf("check username renames: %w", err)
	}
	// 已删除账号若有改名记录,它的最后一个名字也不能再分配:旧名仍指向它,新账号会一并继承。
	orphaned, err := queryStrings(ctx, tx, `SELECT new_username FROM username_renames
		WHERE new_username NOT IN (SELECT username FROM users)`)
	if err != nil {
		return fmt.Errorf("check username renames: %w", err)
	}
	if containsFold(renamed, name) || containsFold(orphaned, name) {
		return ErrUsernameReserved
	}
	if self != "" {
		retired, err := queryStrings(ctx, tx, `SELECT username FROM retired_usernames`)
		if err != nil {
			return fmt.Errorf("check retired usernames: %w", err)
		}
		if containsFold(retired, name) {
			return ErrUsernameReserved
		}
	}
	// 旧版本改名不迁移业务数据,名下残留的手机/节点其实属于某个改过名的账号,不能让后来者继承。
	var leftovers int
	if err := tx.QueryRowContext(ctx, `SELECT
		(SELECT COUNT(*) FROM mobile_devices WHERE owner = ? AND revoked = 0 AND id NOT LIKE 'auto-%') +
		(SELECT COUNT(*) FROM nodes WHERE username = ?) +
		(SELECT COUNT(*) FROM external_subscriptions WHERE username = ?)`, name, name, name).Scan(&leftovers); err != nil {
		return fmt.Errorf("check username leftovers: %w", err)
	}
	if leftovers > 0 {
		return ErrUsernameHasData
	}
	return nil
}

// purgeUserData 清掉某个用户名名下的全部业务数据。
func purgeUserData(ctx context.Context, tx *sql.Tx, username string) error {
	if _, err := tx.ExecContext(ctx, `DELETE FROM follow_journal WHERE device IN (SELECT device FROM follow_devices WHERE username = ?)`, username); err != nil {
		return fmt.Errorf("delete user follow journal: %w", err)
	}
	for _, c := range userOwnedColumns {
		stmt := fmt.Sprintf(`DELETE FROM %s WHERE %s = ?`, c.table, c.column)
		switch c.table {
		case "mobile_devices":
			// 带 token 的手机标记吊销而不是删除:链接此后返回 403,而不是 404 被计入暴力探测。
			if _, err := tx.ExecContext(ctx, `UPDATE mobile_devices SET revoked = 1 WHERE owner = ?`, username); err != nil {
				return fmt.Errorf("revoke user mobile devices: %w", err)
			}
			stmt = `DELETE FROM mobile_devices WHERE owner = ? AND id LIKE 'auto-%'`
		case "rule_template_owners":
			// 模板文件还在,归属清空后按管理员模板处理。
			stmt = `UPDATE rule_template_owners SET created_by = '' WHERE created_by = ?`
		}
		if _, err := tx.ExecContext(ctx, stmt, username); err != nil {
			return fmt.Errorf("delete user %s: %w", c.table, err)
		}
	}
	return nil
}

// DeleteUser removes a user and all related data (subscriptions, sessions, nodes, etc.)
func (r *TrafficRepository) DeleteUser(ctx context.Context, username string) error {
	if r == nil || r.db == nil {
		return errors.New("traffic repository not initialized")
	}

	username = strings.TrimSpace(username)
	if username == "" {
		return errors.New("username is required")
	}

	return r.inTx(ctx, "delete user", func(tx *sql.Tx) error {
		if err := purgeUserData(ctx, tx, username); err != nil {
			return err
		}
		res, err := tx.ExecContext(ctx, `DELETE FROM users WHERE username = ?`, username)
		if err != nil {
			return fmt.Errorf("delete user: %w", err)
		}
		affected, err := res.RowsAffected()
		if err != nil {
			return fmt.Errorf("delete user rows affected: %w", err)
		}
		if affected == 0 {
			return ErrUserNotFound
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO retired_usernames(username, retired_at) VALUES(?, ?)
			ON CONFLICT(username) DO UPDATE SET retired_at = excluded.retired_at`, username, time.Now().Unix()); err != nil {
			return fmt.Errorf("retire username: %w", err)
		}
		// 成员名保留但不再属于任何人:Headscale 里可能还有他的设备,同名新账号不能接手。
		if _, err := tx.ExecContext(ctx, `UPDATE mesh_identities SET username = NULL WHERE username = ?`, username); err != nil {
			return fmt.Errorf("release mesh identity: %w", err)
		}
		return nil
	})
}

// RenameUser changes a username, moves everything the user owns and records old → new.
func (r *TrafficRepository) RenameUser(ctx context.Context, oldUsername, newUsername string) error {
	if r == nil || r.db == nil {
		return errors.New("traffic repository not initialized")
	}

	oldUsername = strings.TrimSpace(oldUsername)
	newUsername = strings.TrimSpace(newUsername)
	if oldUsername == "" || newUsername == "" {
		return errors.New("usernames are required")
	}
	if oldUsername == newUsername {
		return nil
	}

	return r.inTx(ctx, "rename user", func(tx *sql.Tx) error {
		var exists int
		if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM users WHERE username = ?`, oldUsername).Scan(&exists); err != nil {
			return fmt.Errorf("rename user: %w", err)
		}
		if exists == 0 {
			return ErrUserNotFound
		}
		if err := checkUsernameAvailable(ctx, tx, newUsername, oldUsername); err != nil {
			return err
		}
		// 先按旧名固定组网成员名,否则改名后才首次访问会按自选的新名字去认领。
		if _, err := ensureMeshIdentity(ctx, tx, oldUsername, true); err != nil {
			return err
		}
		// 新名下可能有更早账号残留的设置、通知等,清掉以免混入(也避免主键冲突)。
		if err := purgeUserData(ctx, tx, newUsername); err != nil {
			return err
		}

		if _, err := tx.ExecContext(ctx, `UPDATE users SET username = ?, updated_at = CURRENT_TIMESTAMP WHERE username = ?`, newUsername, oldUsername); err != nil {
			return fmt.Errorf("rename user: %w", err)
		}
		for _, c := range userOwnedColumns {
			if _, err := tx.ExecContext(ctx, fmt.Sprintf(`UPDATE %s SET %s = ? WHERE %s = ?`, c.table, c.column, c.column), newUsername, oldUsername); err != nil {
				return fmt.Errorf("rename user %s: %w", c.table, err)
			}
		}
		if _, err := tx.ExecContext(ctx, `UPDATE mesh_identities SET username = ? WHERE username = ?`, newUsername, oldUsername); err != nil {
			return fmt.Errorf("rename user mesh identity: %w", err)
		}

		// 改回自己的旧名时先删掉那一行,保证不成环;其余历史名字一律指向当前名。
		if _, err := tx.ExecContext(ctx, `DELETE FROM username_renames WHERE old_username = ?`, newUsername); err != nil {
			return fmt.Errorf("record rename: %w", err)
		}
		if _, err := tx.ExecContext(ctx, `UPDATE username_renames SET new_username = ? WHERE new_username = ?`, newUsername, oldUsername); err != nil {
			return fmt.Errorf("record rename: %w", err)
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO username_renames(old_username, new_username, renamed_at) VALUES(?, ?, ?)
			ON CONFLICT(old_username) DO UPDATE SET new_username = excluded.new_username, renamed_at = excluded.renamed_at`,
			oldUsername, newUsername, time.Now().Unix()); err != nil {
			return fmt.Errorf("record rename: %w", err)
		}
		return nil
	})
}
