package storage

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"
)

type FollowDevice struct {
	ID       string `json:"id"`
	FID      int64  `json:"fid"`
	User     string `json:"user"`
	Label    string `json:"label"`
	Enabled  bool   `json:"enabled"`
	Pin      string `json:"pin"`
	IP       string `json:"ip"`
	Client   string `json:"client"`
	Seen     int64  `json:"seen"`
	Revision int64  `json:"revision"`
}

type NetworkBest struct {
	Probe  string `json:"probe,omitempty"`
	Source string `json:"source,omitempty"`
	Node   string `json:"node,omitempty"`
	MS     int    `json:"ms,omitempty"`
	Stamp  int64  `json:"stamp,omitempty"`
}

type FollowEvent struct {
	Seq    int64        `json:"seq"`
	Time   int64        `json:"time"`
	Actor  string       `json:"actor"`
	Reason string       `json:"reason"`
	Before FollowDevice `json:"before"`
	After  FollowDevice `json:"after"`
	Sample NetworkBest  `json:"sample"`
	Target string       `json:"target"`
}

const followSelect = "SELECT device,fid,username,label,enabled,pin,ip,client,seen,revision FROM follow_devices"

func scanFollow(row interface{ Scan(...any) error }) (FollowDevice, error) {
	var d FollowDevice
	err := row.Scan(&d.ID, &d.FID, &d.User, &d.Label, &d.Enabled, &d.Pin, &d.IP, &d.Client, &d.Seen, &d.Revision)
	return d, err
}
func (r *TrafficRepository) FollowDevice(ctx context.Context, id string) (FollowDevice, error) {
	return scanFollow(r.db.QueryRowContext(ctx, followSelect+" WHERE device=?", id))
}
func (r *TrafficRepository) FollowDevices(ctx context.Context) ([]FollowDevice, error) {
	rows, err := r.db.QueryContext(ctx, followSelect+" ORDER BY seen DESC,device")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []FollowDevice{}
	for rows.Next() {
		d, e := scanFollow(rows)
		if e != nil {
			return nil, e
		}
		list = append(list, d)
	}
	return list, rows.Err()
}

var ErrFollowConflict = errors.New("device changed or enrollment limit reached")

// State and append-only audit snapshots must commit together. Never include
// subscription URLs, public/private key material, or raw client headers.
func (r *TrafficRepository) SaveFollow(ctx context.Context, e FollowEvent) error {
	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	d := e.After
	var result sql.Result
	if e.Before.Revision == 0 {
		result, err = tx.ExecContext(ctx, `INSERT INTO follow_devices(device,fid,username,label,pin,ip,client,seen)
 SELECT ?,?,?,?,?,?,?,? WHERE (SELECT count(*) FROM follow_devices WHERE fid=? AND username=?)<12`,
			d.ID, d.FID, d.User, d.Label, d.Pin, d.IP, d.Client, d.Seen, d.FID, d.User)
	} else {
		result, err = tx.ExecContext(ctx, `UPDATE follow_devices SET enabled=?,pin=?,ip=?,client=?,seen=?,revision=revision+1
 WHERE device=? AND revision=? AND fid=? AND username=?`, d.Enabled, d.Pin, d.IP, d.Client, d.Seen, d.ID, e.Before.Revision, d.FID, d.User)
	}
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return ErrFollowConflict
	}
	e.After.Revision = e.Before.Revision + 1
	e.Time = time.Now().Unix()
	if err = appendFollow(ctx, tx, e); err != nil {
		return err
	}
	return tx.Commit()
}
func (r *TrafficRepository) LogFollowFailure(ctx context.Context, e FollowEvent) error {
	e.Time = time.Now().Unix()
	return appendFollow(ctx, r.db, e)
}
func appendFollow(ctx context.Context, tx interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}, e FollowEvent) error {
	raw, err := json.Marshal(e)
	if err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, "INSERT INTO follow_journal(stamp,device,snapshot) VALUES(?,?,?)", e.Time, e.After.ID, string(raw)); err != nil {
		return err
	}
	return nil
}
func (r *TrafficRepository) FollowJournal(ctx context.Context, before int64) ([]FollowEvent, error) {
	rows, err := r.db.QueryContext(ctx, "SELECT id,snapshot FROM follow_journal WHERE id<? ORDER BY id DESC LIMIT 50", before)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	events := []FollowEvent{}
	for rows.Next() {
		var e FollowEvent
		var id int64
		var raw string
		if err = rows.Scan(&id, &raw); err != nil {
			return nil, err
		}
		if err = json.Unmarshal([]byte(raw), &e); err != nil {
			return nil, err
		}
		e.Seq = id
		events = append(events, e)
	}
	return events, rows.Err()
}
