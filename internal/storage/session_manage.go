package storage

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"
)

// SessionMeta holds optional client context for a persisted login session.
type SessionMeta struct {
	SessionID   string
	IP          string
	UserAgent   string
	DeviceLabel string
	LastSeen    time.Time
}

func derivePersistedSessionID(token string) string {
	sum := sha256.Sum256([]byte("sr-sess-id:" + token))
	return hex.EncodeToString(sum[:8])
}

// ensureSessionsMetaSchema adds session metadata columns to the sessions table additively.
func (r *TrafficRepository) ensureSessionsMetaSchema() error {
	cols := []struct{ name, def string }{
		{"session_id", "TEXT NOT NULL DEFAULT ''"},
		{"ip", "TEXT NOT NULL DEFAULT ''"},
		{"user_agent", "TEXT NOT NULL DEFAULT ''"},
		{"device_label", "TEXT NOT NULL DEFAULT ''"},
		{"last_seen", "DATETIME"},
	}
	for _, c := range cols {
		if err := r.ensureTableColumn("sessions", c.name, c.def); err != nil {
			return err
		}
	}
	return nil
}

// CreateSessionWithMeta persists a new login session along with IP / device metadata.
func (r *TrafficRepository) CreateSessionWithMeta(ctx context.Context, token, username string, expiresAt time.Time, meta SessionMeta) error {
	if r == nil || r.db == nil {
		return errors.New("traffic repository not initialized")
	}
	token = strings.TrimSpace(token)
	username = strings.TrimSpace(username)
	if token == "" {
		return errors.New("token is required")
	}
	if username == "" {
		return errors.New("username is required")
	}
	sid := strings.TrimSpace(meta.SessionID)
	if sid == "" {
		sid = derivePersistedSessionID(token)
	}
	lastSeen := meta.LastSeen
	if lastSeen.IsZero() {
		lastSeen = time.Now()
	}
	const stmt = `INSERT INTO sessions (token, username, expires_at, session_id, ip, user_agent, device_label, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
	if _, err := r.db.ExecContext(ctx, stmt, token, username, expiresAt, sid, strings.TrimSpace(meta.IP), strings.TrimSpace(meta.UserAgent), strings.TrimSpace(meta.DeviceLabel), lastSeen); err != nil {
		return fmt.Errorf("create session with meta: %w", err)
	}
	return nil
}
