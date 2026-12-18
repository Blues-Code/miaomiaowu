package storage

import "context"

type SubscriptionVisit struct {
	ID       int64  `json:"id"`
	FID      int64  `json:"fid"`
	Name     string `json:"name"`
	Username string `json:"username"`
	IP       string `json:"ip"`
	Client   string `json:"client"`
	Visited  int64  `json:"visited"`
}

func (r *TrafficRepository) AddSubscriptionVisit(ctx context.Context, v SubscriptionVisit) error {
	_, err := r.db.ExecContext(ctx, "INSERT INTO subscription_visits(fid,username,source_ip,client,visited) VALUES(?,?,?,?,?)", v.FID, v.Username, v.IP, v.Client, v.Visited)
	return err
}
func (r *TrafficRepository) SubscriptionVisits(ctx context.Context) ([]SubscriptionVisit, error) {
	rows, err := r.db.QueryContext(ctx, `SELECT v.id,v.fid,f.name,v.username,v.source_ip,v.client,v.visited
 FROM subscription_visits v JOIN subscribe_files f ON f.id=v.fid ORDER BY v.id DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	visits := []SubscriptionVisit{}
	for rows.Next() {
		var v SubscriptionVisit
		if err := rows.Scan(&v.ID, &v.FID, &v.Name, &v.Username, &v.IP, &v.Client, &v.Visited); err != nil {
			return nil, err
		}
		visits = append(visits, v)
	}
	return visits, rows.Err()
}
