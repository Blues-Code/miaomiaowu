package storage

import (
	"context"
	"database/sql"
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
