package storage

import (
	"context"
	"database/sql"
	"fmt"
)

// 访问记录按类别分别限量:24 小时来源 IP 配额靠裸链接的正常拉取(naked)计算,
// 被拦截的请求和设备专属链接的拉取再多,也不能把它们挤掉。
const (
	visitRetentionSeconds = 30 * 86400
	// 裸链接正常拉取:超过 visitKeepNaked 后只删"同一用户同一 IP 还有更新记录"的旧行,
	// 所以反复拉取也刷不掉别的 IP;visitMaxNaked 是防止无限增长的硬上限。
	visitKeepNaked = 500
	visitMaxNaked  = 5000
	visitKeepOther = 200

	visitIsBlocked = `status LIKE 'blocked!_%' ESCAPE '!'`
	visitIsDevice  = `auth_kind IN ('desktop_device','mobile_device')`
	visitClass     = `CASE WHEN ` + visitIsBlocked + ` THEN 'blocked' WHEN ` + visitIsDevice + ` THEN 'device' ELSE 'naked' END`
)

// isDeviceAuthKind 设备专属链接已经逐台授权,不参与裸链接的来源 IP 统计。
func isDeviceAuthKind(kind string) bool {
	return kind == "desktop_device" || kind == "mobile_device"
}

type SubscriptionVisit struct {
	ID          int64  `json:"id"`
	FID         int64  `json:"fid"`
	Name        string `json:"name"`
	Username    string `json:"username"`
	IP          string `json:"ip"`
	Client      string `json:"client"`
	Visited     int64  `json:"visited"`
	AuthKind    string `json:"authKind,omitempty"`
	DeviceID    string `json:"deviceId,omitempty"`
	DeviceLabel string `json:"deviceLabel,omitempty"`
	UserAgent   string `json:"userAgent,omitempty"`
	Status      string `json:"status,omitempty"`
	Reason      string `json:"reason,omitempty"`
}

func (r *TrafficRepository) AddSubscriptionVisit(ctx context.Context, v SubscriptionVisit) error {
	authKind := v.AuthKind
	if authKind == "" {
		authKind = "user_token"
	}
	status := v.Status
	if status == "" {
		status = "ok"
	}
	return r.inTx(ctx, "add subscription visit", func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO subscription_visits(fid,username,source_ip,client,visited,auth_kind,device_id,device_label,user_agent,status,reason)
			 VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
			v.FID, v.Username, v.IP, v.Client, v.Visited, authKind, v.DeviceID, v.DeviceLabel, v.UserAgent, status, v.Reason,
		); err != nil {
			return err
		}
		return pruneSubscriptionVisits(ctx, tx, v.FID, v.Visited)
	})
}

func pruneSubscriptionVisits(ctx context.Context, tx *sql.Tx, fid, now int64) error {
	if _, err := tx.ExecContext(ctx, `DELETE FROM subscription_visits WHERE fid = ? AND visited < ?`, fid, now-visitRetentionSeconds); err != nil {
		return fmt.Errorf("prune old visits: %w", err)
	}
	// 每个类别各自找到第 keep+1 新的记录,比它更旧(含)的都算超额。
	for _, p := range []struct {
		class string
		keep  int
		only  string
	}{
		{"blocked", visitKeepOther, ""},
		{"device", visitKeepOther, ""},
		{"naked", visitKeepNaked, ` AND EXISTS (SELECT 1 FROM subscription_visits n
			WHERE n.fid = subscription_visits.fid AND n.id > subscription_visits.id
			  AND n.username = subscription_visits.username AND n.source_ip = subscription_visits.source_ip
			  AND NOT (n.` + visitIsBlocked + `) AND NOT (n.` + visitIsDevice + `))`},
		{"naked", visitMaxNaked, ""},
	} {
		if _, err := tx.ExecContext(ctx, `DELETE FROM subscription_visits WHERE fid = ? AND `+visitClass+` = ? AND id <= (
			SELECT id FROM subscription_visits WHERE fid = ? AND `+visitClass+` = ? ORDER BY id DESC LIMIT 1 OFFSET ?)`+p.only,
			fid, p.class, fid, p.class, p.keep); err != nil {
			return fmt.Errorf("prune %s visits: %w", p.class, err)
		}
	}
	return nil
}

// SubscriptionVisits 返回最近的访问记录,每个订阅的每个类别最多 30 条,避免某一类刷屏盖住其他记录。
func (r *TrafficRepository) SubscriptionVisits(ctx context.Context) ([]SubscriptionVisit, error) {
	rows, err := r.db.QueryContext(ctx,
		`SELECT v.id,v.fid,f.name,v.username,v.source_ip,v.client,v.visited,
		        COALESCE(v.auth_kind,'user_token'),COALESCE(v.device_id,''),COALESCE(v.device_label,''),
		        COALESCE(v.user_agent,''),COALESCE(v.status,'ok'),COALESCE(v.reason,'')
		 FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY fid, `+visitClass+` ORDER BY id DESC) AS rn FROM subscription_visits) v
		 JOIN subscribe_files f ON f.id=v.fid WHERE v.rn <= 30 ORDER BY v.id DESC LIMIT 500`,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	visits := []SubscriptionVisit{}
	for rows.Next() {
		var v SubscriptionVisit
		if err := rows.Scan(
			&v.ID, &v.FID, &v.Name, &v.Username, &v.IP, &v.Client, &v.Visited,
			&v.AuthKind, &v.DeviceID, &v.DeviceLabel, &v.UserAgent, &v.Status, &v.Reason,
		); err != nil {
			return nil, err
		}
		visits = append(visits, v)
	}
	return visits, rows.Err()
}
