package storage

import (
	"context"
	"database/sql"
	"strconv"
	"strings"
	"time"
)

const mobileDevicesSchema = `
CREATE TABLE IF NOT EXISTS mobile_devices (
	id TEXT PRIMARY KEY,
	fid INTEGER NOT NULL,
	owner TEXT NOT NULL DEFAULT '',
	label TEXT NOT NULL DEFAULT '',
	platform TEXT NOT NULL DEFAULT 'android',
	client_hint TEXT NOT NULL DEFAULT 'auto',
	client TEXT NOT NULL DEFAULT '',
	user_agent TEXT NOT NULL DEFAULT '',
	last_ip TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL DEFAULT 0,
	last_seen INTEGER NOT NULL DEFAULT 0,
	pull_count INTEGER NOT NULL DEFAULT 0,
	revoked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_mobile_devices_fid ON mobile_devices(fid);
`

// TouchMobileDevice validates a per-phone sr_m device ID on subscription pull.
// Returns allowed=false when the device has been revoked or belongs to a different subscription.
func (r *TrafficRepository) TouchMobileDevice(ctx context.Context, id string, fid int64, ip, client, ua string) (bool, string, error) {
	if r == nil || r.db == nil {
		return true, "", nil
	}
	id = strings.TrimSpace(id)
	if id == "" || len(id) > 64 {
		return true, "", nil
	}
	if _, err := r.db.ExecContext(ctx, mobileDevicesSchema); err != nil {
		return true, "", err
	}
	var rowFID int64
	var label string
	var revoked int
	err := r.db.QueryRowContext(ctx, `SELECT fid, label, revoked FROM mobile_devices WHERE id=?`, id).Scan(&rowFID, &label, &revoked)
	if err == sql.ErrNoRows {
		return true, "", nil
	}
	if err != nil {
		return true, "", err
	}
	if revoked != 0 || (fid > 0 && rowFID != fid) {
		return false, "", nil
	}
	if len(ua) > 180 {
		ua = ua[:180]
	}
	now := time.Now().Unix()
	_, _ = r.db.ExecContext(ctx,
		`UPDATE mobile_devices SET last_seen=?, last_ip=?, client=CASE WHEN ?!='' THEN ? ELSE client END, user_agent=?, pull_count=pull_count+1 WHERE id=?`,
		now, strings.TrimSpace(ip), strings.TrimSpace(client), strings.TrimSpace(client), ua, id,
	)
	return true, label, nil
}

// TouchAutoMobileDevice automatically registers/updates a discovered mobile VPN
// client (e.g. v2rayNG, Shadowrocket, Stash, ClashMetaForAndroid) even when the
// user pulled the standard subscription URL without an explicit sr_m parameter.
func (r *TrafficRepository) TouchAutoMobileDevice(ctx context.Context, fid int64, owner, platform, client, defaultLabel, ip, ua string) {
	if r == nil || r.db == nil || fid <= 0 || client == "" {
		return
	}
	if _, err := r.db.ExecContext(ctx, mobileDevicesSchema); err != nil {
		return
	}
	if platform != "ios" {
		platform = "android"
	}
	autoID := "auto-" + strings.TrimSpace(strconv.FormatInt(fid, 10)) + "-" + platform + "-" + strings.ToLower(strings.TrimSpace(client))
	if len(ua) > 180 {
		ua = ua[:180]
	}
	now := time.Now().Unix()
	res, err := r.db.ExecContext(ctx,
		`UPDATE mobile_devices SET last_seen=?, last_ip=?, user_agent=?, pull_count=pull_count+1 WHERE id=? AND revoked=0`,
		now, strings.TrimSpace(ip), ua, autoID,
	)
	if err == nil {
		if n, _ := res.RowsAffected(); n > 0 {
			return
		}
	}
	_, _ = r.db.ExecContext(ctx,
		`INSERT OR IGNORE INTO mobile_devices(id, fid, owner, label, platform, client_hint, client, user_agent, last_ip, created_at, last_seen, pull_count, revoked)
		 VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0)`,
		autoID, fid, strings.TrimSpace(owner), strings.TrimSpace(defaultLabel), platform, client, client, ua, strings.TrimSpace(ip), now, now,
	)
}
