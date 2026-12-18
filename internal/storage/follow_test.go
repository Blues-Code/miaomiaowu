package storage

import (
	"math"
	"path/filepath"
	"testing"
)

func TestFollowSnapshotsSurviveRestart(t *testing.T) {
	ctx := t.Context()
	db := filepath.Join(t.TempDir(), "test.db")
	r, err := NewTrafficRepository(db)
	if err != nil {
		t.Fatal(err)
	}
	f, err := r.CreateSubscribeFile(ctx, SubscribeFile{Name: "lab", Filename: "lab.yaml", Type: SubscribeTypeCreate})
	if err != nil {
		t.Fatal(err)
	}
	d := FollowDevice{ID: "test-device", FID: f.ID, User: "lab", Pin: "JMS-HK01"}
	for i := 0; i < 55; i++ {
		e := FollowEvent{After: d, Actor: "test"}
		if i > 0 {
			e.Before = d
			e.After.Enabled = !d.Enabled
		}
		if err = r.SaveFollow(ctx, e); err != nil {
			t.Fatal(err)
		}
		d = e.After
		d.Revision++
	}
	if err = r.Close(); err != nil {
		t.Fatal(err)
	}
	r, err = NewTrafficRepository(db)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	got, err := r.FollowDevice(ctx, d.ID)
	if err != nil || got != d {
		t.Fatal(got, err)
	}
	recent, err := r.FollowJournal(ctx, math.MaxInt64)
	if err != nil || len(recent) != 50 || recent[0].After != d {
		t.Fatal(err)
	}
	first, err := r.FollowJournal(ctx, recent[49].Seq)
	if err != nil || len(first) != 5 || first[4].Before.Revision != 0 {
		t.Fatal(err)
	}
	if _, err = r.db.Exec("CREATE TRIGGER deny_snapshot BEFORE INSERT ON follow_journal BEGIN SELECT RAISE(ABORT,'read-only'); END;"); err != nil {
		t.Fatal(err)
	}
	next := d
	next.Enabled = !d.Enabled
	if r.SaveFollow(ctx, FollowEvent{Before: d, After: next}) == nil {
		t.Fatal("failed journal accepted")
	}
	got, err = r.FollowDevice(ctx, d.ID)
	if err != nil || got != d {
		t.Fatal("orphan toggle", err)
	}
}
