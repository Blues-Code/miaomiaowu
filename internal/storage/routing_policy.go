package storage

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

// The global row has an empty owner. Personal rows follow the account lifecycle.
const routingSchema = `
CREATE TABLE IF NOT EXISTS sr_routing(
 owner TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL, rules TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS sr_routing_remove AFTER DELETE ON users
 WHEN OLD.username <> '' BEGIN DELETE FROM sr_routing WHERE owner=OLD.username; END;
CREATE TRIGGER IF NOT EXISTS sr_routing_rename AFTER UPDATE OF username ON users
 WHEN OLD.username <> '' BEGIN UPDATE sr_routing SET owner=NEW.username WHERE owner=OLD.username; END;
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
	res, err := r.db.ExecContext(ctx, `INSERT INTO sr_routing(owner,revision,rules)
 SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM users WHERE username=? AND is_active=1 AND (?=0 OR role='admin'))
 AND COALESCE((SELECT revision FROM sr_routing WHERE owner=?),0)=?
 ON CONFLICT(owner) DO UPDATE SET revision=excluded.revision,rules=excluded.rules`,
		owner, p.Revision+1, string(data), user, global, owner, p.Revision)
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
	return nil
}
