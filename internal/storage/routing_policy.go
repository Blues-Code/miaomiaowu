package storage

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"
)

// The global row has an empty owner. Personal rows follow the account lifecycle.
const routingSchema = `
CREATE TABLE IF NOT EXISTS sr_routing(
 owner TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL, rules TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sr_routing_history(
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 owner TEXT NOT NULL,
 revision INTEGER NOT NULL,
 actor TEXT NOT NULL,
 saved_at INTEGER NOT NULL,
 rules TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sr_routing_history_owner ON sr_routing_history(owner, revision DESC, id DESC);
CREATE TRIGGER IF NOT EXISTS sr_routing_remove AFTER DELETE ON users
 WHEN OLD.username <> '' BEGIN
  DELETE FROM sr_routing WHERE owner=OLD.username;
  DELETE FROM sr_routing_history WHERE owner=OLD.username;
 END;
CREATE TRIGGER IF NOT EXISTS sr_routing_rename AFTER UPDATE OF username ON users
 WHEN OLD.username <> '' BEGIN
  UPDATE sr_routing SET owner=NEW.username WHERE owner=OLD.username;
  UPDATE sr_routing_history SET owner=NEW.username WHERE owner=OLD.username;
 END;
`

type RoutingRule struct {
	Kind    string `json:"kind"`
	Value   string `json:"value"`
	Action  string `json:"action"`
	Enabled bool   `json:"enabled"`
}
type RoutingPolicy struct {
	Revision int64         `json:"revision"`
	Rules    []RoutingRule `json:"rules"`
}
type RoutingSnapshot struct {
	Revision int64         `json:"revision"`
	Actor    string        `json:"actor"`
	SavedAt  int64         `json:"savedAt"`
	Rules    []RoutingRule `json:"rules"`
}
type RouteSet struct {
	Personal RoutingPolicy `json:"personal"`
	Global   RoutingPolicy `json:"global"`
}

func (r *TrafficRepository) Routes(ctx context.Context, username string) (RouteSet, error) {
	var set RouteSet
	set.Global.Rules = []RoutingRule{}
	set.Personal.Rules = []RoutingRule{}
	rows, err := r.db.QueryContext(ctx, "SELECT owner,revision,rules FROM sr_routing WHERE owner IN ('',?)", username)
	if err != nil {
		return set, err
	}
	defer rows.Close()
	for rows.Next() {
		var owner, raw string
		var revision int64
		if err = rows.Scan(&owner, &revision, &raw); err != nil {
			return set, err
		}
		p := &set.Personal
		if owner == "" {
			p = &set.Global
		}
		p.Revision = revision
		if err = json.Unmarshal([]byte(raw), &p.Rules); err != nil {
			return set, err
		}
	}
	return set, rows.Err()
}

var ErrRouteConflict = errors.New("规则已被更新，请重新加载")

func (r *TrafficRepository) SaveRoutes(ctx context.Context, user string, global bool, p RoutingPolicy) error {
	if user == "" {
		return sql.ErrNoRows
	}
	owner := user
	if global {
		owner = ""
	}
	data, err := json.Marshal(p.Rules)
	if err != nil {
		return err
	}
	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	// Seed previous revision into history once if upgrading from a pre-history DB
	var prevRev int64
	var prevRules string
	if err := tx.QueryRowContext(ctx, "SELECT revision,rules FROM sr_routing WHERE owner=?", owner).Scan(&prevRev, &prevRules); err == nil && prevRev > 0 {
		var exists int
		_ = tx.QueryRowContext(ctx, "SELECT COUNT(1) FROM sr_routing_history WHERE owner=? AND revision=?", owner, prevRev).Scan(&exists)
		if exists == 0 {
			_, _ = tx.ExecContext(ctx,
				"INSERT INTO sr_routing_history(owner,revision,actor,saved_at,rules) VALUES(?,?,?,?,?)",
				owner, prevRev, user, time.Now().Unix(), prevRules,
			)
		}
	}

	nextRev := p.Revision + 1
	res, err := tx.ExecContext(ctx, `INSERT INTO sr_routing(owner,revision,rules)
 SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM users WHERE username=? AND is_active=1 AND (?=0 OR role='admin'))
 AND COALESCE((SELECT revision FROM sr_routing WHERE owner=?),0)=?
 ON CONFLICT(owner) DO UPDATE SET revision=excluded.revision,rules=excluded.rules`,
		owner, nextRev, string(data), user, global, owner, p.Revision)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return ErrRouteConflict
	}

	if _, err = tx.ExecContext(ctx,
		"INSERT INTO sr_routing_history(owner,revision,actor,saved_at,rules) VALUES(?,?,?,?,?)",
		owner, nextRev, user, time.Now().Unix(), string(data),
	); err != nil {
		return err
	}
	// Keep the latest 15 revisions per owner
	_, _ = tx.ExecContext(ctx, `DELETE FROM sr_routing_history WHERE owner=? AND id NOT IN (
 SELECT id FROM sr_routing_history WHERE owner=? ORDER BY revision DESC, id DESC LIMIT 15
)`, owner, owner)

	return tx.Commit()
}

func (r *TrafficRepository) RouteHistory(ctx context.Context, username string, global bool) ([]RoutingSnapshot, error) {
	owner := username
	if global {
		owner = ""
	}
	rows, err := r.db.QueryContext(ctx,
		"SELECT revision,actor,saved_at,rules FROM sr_routing_history WHERE owner=? ORDER BY revision DESC, id DESC LIMIT 15",
		owner,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []RoutingSnapshot{}
	for rows.Next() {
		var snap RoutingSnapshot
		var raw string
		if err = rows.Scan(&snap.Revision, &snap.Actor, &snap.SavedAt, &raw); err != nil {
			return nil, err
		}
		if err = json.Unmarshal([]byte(raw), &snap.Rules); err != nil {
			snap.Rules = []RoutingRule{}
		}
		out = append(out, snap)
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	// If no history rows exist yet, synthesize the current live policy as the initial snapshot
	if len(out) == 0 {
		var rev int64
		var raw string
		if err2 := r.db.QueryRowContext(ctx, "SELECT revision,rules FROM sr_routing WHERE owner=?", owner).Scan(&rev, &raw); err2 == nil && rev > 0 {
			var rules []RoutingRule
			if json.Unmarshal([]byte(raw), &rules) == nil {
				out = append(out, RoutingSnapshot{
					Revision: rev,
					Actor:    username,
					SavedAt:  0,
					Rules:    rules,
				})
			}
		}
	}
	return out, nil
}
