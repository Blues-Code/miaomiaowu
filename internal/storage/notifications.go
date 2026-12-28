package storage

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
)

// Notification represents a unified in-app & desktop announcement/alert record.
type Notification struct {
	ID        int64  `json:"id"`
	Username  string `json:"username,omitempty"` // "" = broadcast to all users
	Category  string `json:"category"`           // announcement | security | device | update | system
	Level     string `json:"level"`              // info | warn | critical
	Title     string `json:"title"`
	Body      string `json:"body"`
	ActionURL string `json:"action_url,omitempty"`
	CreatedBy string `json:"created_by"`
	CreatedAt int64  `json:"created_at"`
	Read      bool   `json:"read"`
	ReadAt    int64  `json:"read_at,omitempty"`
}

func (r *TrafficRepository) ensureNotificationsSchema() error {
	const ddl = `
CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT 'announcement',
    level TEXT NOT NULL DEFAULT 'info',
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    action_url TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL DEFAULT 'system',
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notifications_user_time ON notifications(username, created_at DESC);
CREATE TABLE IF NOT EXISTS notification_reads (
    notification_id INTEGER NOT NULL,
    username TEXT NOT NULL,
    read_at INTEGER NOT NULL,
    PRIMARY KEY (notification_id, username)
);
CREATE INDEX IF NOT EXISTS idx_notification_reads_user ON notification_reads(username, notification_id);
`
	if _, err := r.db.Exec(ddl); err != nil {
		return fmt.Errorf("migrate notifications: %w", err)
	}
	return nil
}

func normalizeNotifyCategory(cat string) string {
	switch strings.ToLower(strings.TrimSpace(cat)) {
	case "announcement", "security", "device", "update", "system":
		return strings.ToLower(strings.TrimSpace(cat))
	default:
		return "announcement"
	}
}

func normalizeNotifyLevel(lv string) string {
	switch strings.ToLower(strings.TrimSpace(lv)) {
	case "info", "warn", "critical":
		return strings.ToLower(strings.TrimSpace(lv))
	default:
		return "info"
	}
}

// CreateNotification inserts a new notification (empty username = broadcast to all users) and prunes old rows.
func (r *TrafficRepository) CreateNotification(ctx context.Context, n Notification) (Notification, error) {
	if r == nil || r.db == nil {
		return Notification{}, errors.New("traffic repository not initialized")
	}
	n.Username = strings.TrimSpace(n.Username)
	n.Category = normalizeNotifyCategory(n.Category)
	n.Level = normalizeNotifyLevel(n.Level)
	n.Title = strings.TrimSpace(n.Title)
	n.Body = strings.TrimSpace(n.Body)
	n.ActionURL = strings.TrimSpace(n.ActionURL)
	n.CreatedBy = strings.TrimSpace(n.CreatedBy)
	if n.CreatedBy == "" {
		n.CreatedBy = "system"
	}
	if n.Title == "" {
		return Notification{}, errors.New("通知标题不能为空")
	}
	if n.CreatedAt <= 0 {
		n.CreatedAt = time.Now().Unix()
	}

	res, err := r.db.ExecContext(ctx,
		`INSERT INTO notifications (username, category, level, title, body, action_url, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		n.Username, n.Category, n.Level, n.Title, n.Body, n.ActionURL, n.CreatedBy, n.CreatedAt,
	)
	if err != nil {
		return Notification{}, fmt.Errorf("create notification: %w", err)
	}
	id, _ := res.LastInsertId()
	n.ID = id

	// Best-effort lightweight pruning: keep latest 200 entries per bucket and prune > 30d old rows.
	cutoff := time.Now().Add(-30 * 24 * time.Hour).Unix()
	_, _ = r.db.ExecContext(ctx, `DELETE FROM notifications WHERE created_at < ?`, cutoff)
	_, _ = r.db.ExecContext(ctx,
		`DELETE FROM notifications WHERE username = ? AND id NOT IN (SELECT id FROM notifications WHERE username = ? ORDER BY created_at DESC, id DESC LIMIT 200)`,
		n.Username, n.Username,
	)
	_, _ = r.db.ExecContext(ctx, `DELETE FROM notification_reads WHERE notification_id NOT IN (SELECT id FROM notifications)`)

	return n, nil
}

// ListNotificationsForUser returns merged global announcements + user-specific notifications with per-user read status.
func (r *TrafficRepository) ListNotificationsForUser(ctx context.Context, username string, limit int) ([]Notification, int, error) {
	if r == nil || r.db == nil {
		return nil, 0, errors.New("traffic repository not initialized")
	}
	username = strings.TrimSpace(username)
	if limit <= 0 || limit > 100 {
		limit = 40
	}

	const q = `
SELECT n.id, n.username, n.category, n.level, n.title, n.body, n.action_url, n.created_by, n.created_at,
       COALESCE(nr.read_at, 0)
FROM notifications n
LEFT JOIN notification_reads nr ON nr.notification_id = n.id AND nr.username = ?
WHERE n.username = '' OR n.username = ?
ORDER BY n.created_at DESC, n.id DESC
LIMIT ?`
	rows, err := r.db.QueryContext(ctx, q, username, username, limit)
	if err != nil {
		return nil, 0, fmt.Errorf("list notifications: %w", err)
	}
	defer rows.Close()

	items := make([]Notification, 0)
	for rows.Next() {
		var n Notification
		var readAt int64
		if err := rows.Scan(&n.ID, &n.Username, &n.Category, &n.Level, &n.Title, &n.Body, &n.ActionURL, &n.CreatedBy, &n.CreatedAt, &readAt); err != nil {
			return nil, 0, fmt.Errorf("scan notification: %w", err)
		}
		n.Read = readAt > 0
		n.ReadAt = readAt
		items = append(items, n)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}

	var unread int
	err = r.db.QueryRowContext(ctx, `
SELECT COUNT(*)
FROM notifications n
LEFT JOIN notification_reads nr ON nr.notification_id = n.id AND nr.username = ?
WHERE (n.username = '' OR n.username = ?) AND nr.notification_id IS NULL`,
		username, username,
	).Scan(&unread)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return items, 0, err
	}
	return items, unread, nil
}

// MarkNotificationRead marks one notification as read for username.
func (r *TrafficRepository) MarkNotificationRead(ctx context.Context, username string, id int64) error {
	if r == nil || r.db == nil {
		return errors.New("traffic repository not initialized")
	}
	username = strings.TrimSpace(username)
	if username == "" || id <= 0 {
		return errors.New("invalid username or notification id")
	}
	_, err := r.db.ExecContext(ctx,
		`INSERT OR REPLACE INTO notification_reads (notification_id, username, read_at) VALUES (?, ?, ?)`,
		id, username, time.Now().Unix(),
	)
	return err
}

// MarkAllNotificationsRead marks every visible notification for username as read.
func (r *TrafficRepository) MarkAllNotificationsRead(ctx context.Context, username string) error {
	if r == nil || r.db == nil {
		return errors.New("traffic repository not initialized")
	}
	username = strings.TrimSpace(username)
	if username == "" {
		return errors.New("username required")
	}
	now := time.Now().Unix()
	_, err := r.db.ExecContext(ctx, `
INSERT OR REPLACE INTO notification_reads (notification_id, username, read_at)
SELECT id, ?, ? FROM notifications WHERE username = '' OR username = ?`,
		username, now, username,
	)
	return err
}

// DeleteNotification deletes a notification (admin action).
func (r *TrafficRepository) DeleteNotification(ctx context.Context, id int64) error {
	if r == nil || r.db == nil {
		return errors.New("traffic repository not initialized")
	}
	if id <= 0 {
		return errors.New("invalid id")
	}
	_, err := r.db.ExecContext(ctx, `DELETE FROM notifications WHERE id = ?`, id)
	_, _ = r.db.ExecContext(ctx, `DELETE FROM notification_reads WHERE notification_id = ?`, id)
	return err
}
