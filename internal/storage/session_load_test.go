package storage

import (
	"context"
	"path/filepath"
	"testing"
	"time"
)

// 面板重启后，已登录的会话必须能原样加载回来，否则所有人都要重新登录。
func TestLoadSessionsAfterRestart(t *testing.T) {
	ctx := context.Background()
	db := filepath.Join(t.TempDir(), "traffic.db")
	r, err := NewTrafficRepository(db)
	if err != nil {
		t.Fatal(err)
	}
	if err := r.CreateUser(ctx, "alice", "", "", "hash", RoleUser, ""); err != nil {
		t.Fatal(err)
	}
	seen := time.Now().Add(-time.Hour)
	if err := r.CreateSessionWithMeta(ctx, "tok-new", "alice", time.Now().Add(24*time.Hour), SessionMeta{IP: "192.0.2.1", LastSeen: seen}); err != nil {
		t.Fatal(err)
	}
	// 旧版本写入的会话没有 last_seen
	if _, err := r.db.Exec(`INSERT INTO sessions (token, username, expires_at) VALUES ('tok-old', 'alice', ?)`, time.Now().Add(24*time.Hour)); err != nil {
		t.Fatal(err)
	}
	r.Close()

	if r, err = NewTrafficRepository(db); err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	sessions, err := r.LoadSessions(ctx)
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]Session{}
	for _, s := range sessions {
		got[s.Token] = s
	}
	if len(got) != 2 {
		t.Fatalf("加载到 %d 个会话，应为 2", len(got))
	}
	if d := got["tok-new"].LastSeen.Sub(seen); d < -time.Second || d > time.Second {
		t.Errorf("last_seen 相差 %v", d)
	}
	if s := got["tok-old"]; s.LastSeen.IsZero() || !s.LastSeen.Equal(s.CreatedAt) {
		t.Errorf("没有 last_seen 时应取 created_at：%v / %v", s.LastSeen, s.CreatedAt)
	}
}
