package storage

import "context"

// 设备可以由管理员代激活。能登录网页的公钥必须另经账号本人验证；
// 这张表不替代设备登记表，每次登录仍要在线核对当前公钥和归属人。
const desktopLoginSchema = `
CREATE TABLE IF NOT EXISTS desktop_login_keys (
    username TEXT NOT NULL,
    public_key TEXT NOT NULL,
    PRIMARY KEY (username, public_key)
);
CREATE TRIGGER IF NOT EXISTS clear_desktop_login_keys
AFTER UPDATE OF password_hash, is_active, role, totp_secret, totp_enabled ON users
WHEN NEW.password_hash <> OLD.password_hash OR NEW.is_active = 0 OR NEW.role <> OLD.role
     OR NEW.totp_secret <> OLD.totp_secret OR NEW.totp_enabled <> OLD.totp_enabled
BEGIN
    DELETE FROM desktop_login_keys WHERE username = OLD.username;
END;
`

func (r *TrafficRepository) RememberDesktopLoginKey(ctx context.Context, user User, public string) error {
	// 密码等在验证后发生变化时不能重新写入旧授权。
	_, err := r.db.ExecContext(ctx, `INSERT OR IGNORE INTO desktop_login_keys (username, public_key)
		SELECT username, ? FROM users WHERE username=? AND is_active=1 AND password_hash=?
		  AND role=? AND totp_secret=? AND totp_enabled=?`,
		public, user.Username, user.PasswordHash, user.Role, user.TOTPSecret, user.TOTPEnabled)
	return err
}

func (r *TrafficRepository) DesktopLoginKeyKnown(ctx context.Context, username, public string) (bool, error) {
	var known bool
	err := r.db.QueryRowContext(ctx,
		`SELECT EXISTS (SELECT 1 FROM desktop_login_keys WHERE username=? AND public_key=?)`,
		username, public).Scan(&known)
	return known, err
}
