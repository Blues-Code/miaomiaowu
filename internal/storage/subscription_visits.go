package storage

import "context"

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
	_, err := r.db.ExecContext(ctx,
		`INSERT INTO subscription_visits(fid,username,source_ip,client,visited,auth_kind,device_id,device_label,user_agent,status,reason)
		 VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
		v.FID, v.Username, v.IP, v.Client, v.Visited, authKind, v.DeviceID, v.DeviceLabel, v.UserAgent, status, v.Reason,
	)
	return err
}

func (r *TrafficRepository) SubscriptionVisits(ctx context.Context) ([]SubscriptionVisit, error) {
	rows, err := r.db.QueryContext(ctx,
		`SELECT v.id,v.fid,f.name,v.username,v.source_ip,v.client,v.visited,
		        COALESCE(v.auth_kind,'user_token'),COALESCE(v.device_id,''),COALESCE(v.device_label,''),
		        COALESCE(v.user_agent,''),COALESCE(v.status,'ok'),COALESCE(v.reason,'')
		 FROM subscription_visits v JOIN subscribe_files f ON f.id=v.fid ORDER BY v.id DESC LIMIT 300`,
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
