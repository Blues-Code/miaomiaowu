package storage

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/netip"
	"strings"
	"time"
)

const (
	SubAuthModeMonitored = "monitored"
	SubAuthModeStrict    = "strict"

	DefaultMaxDevices = 5
	DefaultMaxIPs24h  = 3
)

// UserSubscriptionPolicy controls how a user's subscriptions may be fetched and how many devices may bind.
type UserSubscriptionPolicy struct {
	Username        string `json:"username"`
	SubAuthMode     string `json:"sub_auth_mode"`               // monitored | strict
	MaxDevices      int    `json:"max_devices"`                 // 0 = unlimited
	MaxIPs24h       int    `json:"max_ips_24h"`                 // 0 = unlimited
	AutoBlockExcess bool   `json:"auto_block_excess"`           // block new IP when 24h distinct IPs exceed MaxIPs24h
	NakedAllowUntil int64  `json:"naked_allow_until,omitempty"` // unix sec: temporary bypass for naked links in strict mode
}

// UserVisitStats24h summarizes recent subscription pull telemetry for anomaly detection.
type UserVisitStats24h struct {
	UniqueIPs       []string `json:"unique_ips"`
	UniqueIPCount   int      `json:"unique_ip_count"`
	TotalPulls      int      `json:"total_pulls"`
	UnverifiedPulls int      `json:"unverified_pulls"`
	BlockedPulls    int      `json:"blocked_pulls"`
	AlertPulls      int      `json:"alert_pulls"`
	LastPull        int64    `json:"last_pull"`
}

func NormalizeSubAuthMode(mode string) string {
	if strings.EqualFold(strings.TrimSpace(mode), SubAuthModeStrict) {
		return SubAuthModeStrict
	}
	return SubAuthModeMonitored
}

func defaultUserSubscriptionPolicy(username string) UserSubscriptionPolicy {
	return UserSubscriptionPolicy{
		Username:        username,
		SubAuthMode:     SubAuthModeMonitored,
		MaxDevices:      DefaultMaxDevices,
		MaxIPs24h:       DefaultMaxIPs24h,
		AutoBlockExcess: false,
	}
}

func (r *TrafficRepository) ensureTableColumn(table, column, definition string) error {
	rows, err := r.db.Query(fmt.Sprintf(`PRAGMA table_info(%s)`, table))
	if err != nil {
		return fmt.Errorf("table_info(%s): %w", table, err)
	}
	defer rows.Close()
	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull, pk int
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk); err != nil {
			return err
		}
		if strings.EqualFold(name, column) {
			return nil
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	_, err = r.db.Exec(fmt.Sprintf(`ALTER TABLE %s ADD COLUMN %s %s`, table, column, definition))
	if err != nil {
		return fmt.Errorf("alter %s add %s: %w", table, column, err)
	}
	return nil
}

// ensureSubscriptionSecuritySchema migrates users & subscription_visits with additive security columns.
func (r *TrafficRepository) ensureSubscriptionSecuritySchema() error {
	userCols := []struct{ name, def string }{
		{"sub_auth_mode", "TEXT NOT NULL DEFAULT 'monitored'"},
		{"max_devices", fmt.Sprintf("INTEGER NOT NULL DEFAULT %d", DefaultMaxDevices)},
		{"max_ips_24h", fmt.Sprintf("INTEGER NOT NULL DEFAULT %d", DefaultMaxIPs24h)},
		{"auto_block_excess", "INTEGER NOT NULL DEFAULT 0"},
		{"naked_allow_until", "INTEGER NOT NULL DEFAULT 0"},
	}
	for _, c := range userCols {
		if err := r.ensureUserColumn(c.name, c.def); err != nil {
			return err
		}
	}

	visitCols := []struct{ name, def string }{
		{"auth_kind", "TEXT NOT NULL DEFAULT 'user_token'"},
		{"device_id", "TEXT NOT NULL DEFAULT ''"},
		{"device_label", "TEXT NOT NULL DEFAULT ''"},
		{"user_agent", "TEXT NOT NULL DEFAULT ''"},
		{"status", "TEXT NOT NULL DEFAULT 'ok'"},
		{"reason", "TEXT NOT NULL DEFAULT ''"},
	}
	for _, c := range visitCols {
		if err := r.ensureTableColumn("subscription_visits", c.name, c.def); err != nil {
			return err
		}
	}

	_, _ = r.db.Exec(`CREATE INDEX IF NOT EXISTS idx_subscription_visits_user_time ON subscription_visits(username, visited DESC);`)
	// 清理访问记录时按"同一用户同一 IP 是否有更新记录"判断,见 pruneSubscriptionVisits。
	_, _ = r.db.Exec(`CREATE INDEX IF NOT EXISTS idx_subscription_visits_ip ON subscription_visits(fid, username, source_ip, id);`)
	return nil
}

func (r *TrafficRepository) GetUserSubscriptionPolicy(ctx context.Context, username string) (UserSubscriptionPolicy, error) {
	p := defaultUserSubscriptionPolicy(username)
	if r == nil || strings.TrimSpace(username) == "" {
		return p, nil
	}
	var mode sql.NullString
	var maxDev, maxIPs, autoBlock int
	var nakedUntil int64
	err := r.db.QueryRowContext(ctx,
		`SELECT COALESCE(sub_auth_mode,'monitored'), COALESCE(max_devices,5), COALESCE(max_ips_24h,3), COALESCE(auto_block_excess,0), COALESCE(naked_allow_until,0)
		 FROM users WHERE username = ?`,
		username,
	).Scan(&mode, &maxDev, &maxIPs, &autoBlock, &nakedUntil)
	if errors.Is(err, sql.ErrNoRows) {
		return p, ErrUserNotFound
	}
	if err != nil {
		return p, err
	}
	p.SubAuthMode = NormalizeSubAuthMode(mode.String)
	if maxDev < 0 {
		maxDev = DefaultMaxDevices
	}
	if maxIPs < 0 {
		maxIPs = DefaultMaxIPs24h
	}
	p.MaxDevices = maxDev
	p.MaxIPs24h = maxIPs
	p.AutoBlockExcess = autoBlock != 0
	if nakedUntil > time.Now().Unix() {
		p.NakedAllowUntil = nakedUntil
	}
	return p, nil
}

func (r *TrafficRepository) ListUserSubscriptionPolicies(ctx context.Context) (map[string]UserSubscriptionPolicy, error) {
	out := make(map[string]UserSubscriptionPolicy)
	rows, err := r.db.QueryContext(ctx,
		`SELECT username, COALESCE(sub_auth_mode,'monitored'), COALESCE(max_devices,5), COALESCE(max_ips_24h,3), COALESCE(auto_block_excess,0), COALESCE(naked_allow_until,0) FROM users`,
	)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	now := time.Now().Unix()
	for rows.Next() {
		var u string
		var mode sql.NullString
		var maxDev, maxIPs, autoBlock int
		var nakedUntil int64
		if err := rows.Scan(&u, &mode, &maxDev, &maxIPs, &autoBlock, &nakedUntil); err != nil {
			return out, err
		}
		if maxDev < 0 {
			maxDev = DefaultMaxDevices
		}
		if maxIPs < 0 {
			maxIPs = DefaultMaxIPs24h
		}
		if nakedUntil <= now {
			nakedUntil = 0
		}
		out[u] = UserSubscriptionPolicy{
			Username:        u,
			SubAuthMode:     NormalizeSubAuthMode(mode.String),
			MaxDevices:      maxDev,
			MaxIPs24h:       maxIPs,
			AutoBlockExcess: autoBlock != 0,
			NakedAllowUntil: nakedUntil,
		}
	}
	return out, rows.Err()
}

func (r *TrafficRepository) SetUserSubscriptionPolicy(ctx context.Context, p UserSubscriptionPolicy) (UserSubscriptionPolicy, error) {
	mode := NormalizeSubAuthMode(p.SubAuthMode)
	if p.MaxDevices < 0 || p.MaxDevices > 100 {
		return UserSubscriptionPolicy{}, errors.New("max_devices 须在 0 到 100 之间")
	}
	if p.MaxIPs24h < 0 || p.MaxIPs24h > 100 {
		return UserSubscriptionPolicy{}, errors.New("max_ips_24h 须在 0 到 100 之间")
	}
	autoBlock := 0
	if p.AutoBlockExcess {
		autoBlock = 1
	}
	nakedUntil := p.NakedAllowUntil
	if nakedUntil < 0 {
		nakedUntil = 0
	}
	res, err := r.db.ExecContext(ctx,
		`UPDATE users SET sub_auth_mode=?, max_devices=?, max_ips_24h=?, auto_block_excess=?, naked_allow_until=? WHERE username=?`,
		mode, p.MaxDevices, p.MaxIPs24h, autoBlock, nakedUntil, p.Username,
	)
	if err != nil {
		return UserSubscriptionPolicy{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return UserSubscriptionPolicy{}, ErrUserNotFound
	}
	return r.GetUserSubscriptionPolicy(ctx, p.Username)
}

// CountActiveMobileDevicesForUser returns the number of verified (non-auto, non-revoked, non-expired) mobile devices owned by username.
func (r *TrafficRepository) CountActiveMobileDevicesForUser(ctx context.Context, username string) (int, error) {
	if r == nil || strings.TrimSpace(username) == "" {
		return 0, nil
	}
	return countActiveMobileDevices(ctx, r.db, username)
}

// countActiveMobileDevices 接受 *sql.DB 或 *sql.Tx,供创建设备的事务内复用。
func countActiveMobileDevices(ctx context.Context, q interface {
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
}, username string) (int, error) {
	var cnt int
	err := q.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM mobile_devices
		 WHERE owner = ? AND revoked = 0 AND id NOT LIKE 'auto-%'
		   AND (status != 'pending' OR expires_at = 0 OR expires_at > ?)`,
		username, time.Now().Unix(),
	).Scan(&cnt)
	return cnt, err
}

// CountActiveMobileDevicesByOwner returns verified mobile device counts keyed by owner username.
func (r *TrafficRepository) CountActiveMobileDevicesByOwner(ctx context.Context) (map[string]int, error) {
	out := make(map[string]int)
	now := time.Now().Unix()
	rows, err := r.db.QueryContext(ctx,
		`SELECT owner, COUNT(*) FROM mobile_devices
		 WHERE revoked = 0 AND id NOT LIKE 'auto-%'
		   AND (status != 'pending' OR expires_at = 0 OR expires_at > ?)
		 GROUP BY owner`,
		now,
	)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var owner string
		var cnt int
		if err := rows.Scan(&owner, &cnt); err != nil {
			return out, err
		}
		out[owner] = cnt
	}
	return out, rows.Err()
}

func isPublicTrackableIP(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" {
		return false
	}
	addr, err := netip.ParseAddr(s)
	if err != nil {
		return false
	}
	addr = addr.Unmap()
	return !addr.IsLoopback() && !addr.IsPrivate() && !addr.IsLinkLocalUnicast() && !addr.IsUnspecified()
}

// GetUserVisitStats24h computes distinct public IPs (from non-blocked, non-device naked fetches) and security counters since sinceUnix.
func (r *TrafficRepository) GetUserVisitStats24h(ctx context.Context, username string, sinceUnix int64) (UserVisitStats24h, error) {
	stats := UserVisitStats24h{UniqueIPs: []string{}}
	if r == nil || strings.TrimSpace(username) == "" {
		return stats, nil
	}
	rows, err := r.db.QueryContext(ctx,
		`SELECT source_ip, COALESCE(auth_kind,'user_token'), COALESCE(status,'ok'), visited
		 FROM subscription_visits
		 WHERE username = ? AND visited >= ?
		 ORDER BY visited DESC`,
		username, sinceUnix,
	)
	if err != nil {
		return stats, err
	}
	defer rows.Close()
	seenIPs := make(map[string]struct{})
	for rows.Next() {
		var ip, authKind, status string
		var visited int64
		if err := rows.Scan(&ip, &authKind, &status, &visited); err != nil {
			return stats, err
		}
		stats.TotalPulls++
		if visited > stats.LastPull {
			stats.LastPull = visited
		}
		isAuthDev := isDeviceAuthKind(authKind)
		if !isAuthDev {
			stats.UnverifiedPulls++
		}
		if strings.HasPrefix(status, "blocked_") {
			stats.BlockedPulls++
			continue
		}
		if status == "alert_multi_ip" {
			stats.AlertPulls++
		}
		// Track distinct public IPs across successful naked pulls for sharing detection; authorized devices roam freely.
		if !isAuthDev && isPublicTrackableIP(ip) {
			if _, ok := seenIPs[ip]; !ok {
				seenIPs[ip] = struct{}{}
				stats.UniqueIPs = append(stats.UniqueIPs, ip)
			}
		}
	}
	stats.UniqueIPCount = len(stats.UniqueIPs)
	return stats, rows.Err()
}

// ListUserVisitStats24h returns 24h visit stats grouped by username for admin dashboard.
func (r *TrafficRepository) ListUserVisitStats24h(ctx context.Context, sinceUnix int64) (map[string]UserVisitStats24h, error) {
	out := make(map[string]UserVisitStats24h)
	rows, err := r.db.QueryContext(ctx,
		`SELECT username, source_ip, COALESCE(auth_kind,'user_token'), COALESCE(status,'ok'), visited
		 FROM subscription_visits
		 WHERE visited >= ? AND username != ''
		 ORDER BY visited DESC`,
		sinceUnix,
	)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	seenPerUser := make(map[string]map[string]struct{})
	for rows.Next() {
		var username, ip, authKind, status string
		var visited int64
		if err := rows.Scan(&username, &ip, &authKind, &status, &visited); err != nil {
			return out, err
		}
		st, ok := out[username]
		if !ok {
			st = UserVisitStats24h{UniqueIPs: []string{}}
		}
		st.TotalPulls++
		if visited > st.LastPull {
			st.LastPull = visited
		}
		isAuthDev := isDeviceAuthKind(authKind)
		if !isAuthDev {
			st.UnverifiedPulls++
		}
		if strings.HasPrefix(status, "blocked_") {
			st.BlockedPulls++
			out[username] = st
			continue
		}
		if status == "alert_multi_ip" {
			st.AlertPulls++
		}
		if !isAuthDev && isPublicTrackableIP(ip) {
			m := seenPerUser[username]
			if m == nil {
				m = make(map[string]struct{})
				seenPerUser[username] = m
			}
			if _, exists := m[ip]; !exists {
				m[ip] = struct{}{}
				st.UniqueIPs = append(st.UniqueIPs, ip)
			}
		}
		st.UniqueIPCount = len(st.UniqueIPs)
		out[username] = st
	}
	return out, rows.Err()
}
