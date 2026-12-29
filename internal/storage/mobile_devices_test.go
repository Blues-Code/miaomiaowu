package storage

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
)

// 旧版本(acfdf78 及之前)已经在线上库里建过只有 13 列的 mobile_devices 表,并写入了自动发现记录。
// 升级后启动迁移必须补齐新列、保留旧数据,旧记录被识别为"未验证"。
func TestMigrateMobileDevicesFromLegacySchema(t *testing.T) {
	repo, err := NewTrafficRepository(filepath.Join(t.TempDir(), "legacy.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer repo.Close()
	ctx := context.Background()

	// 还原成旧表结构并写一条旧版自动发现记录
	if _, err := repo.db.Exec(`DROP TABLE mobile_devices`); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.db.Exec(mobileDevicesSchema); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.db.Exec(`INSERT INTO mobile_devices(id, fid, owner, label, platform, client, created_at, last_seen, pull_count)
		VALUES ('auto-1-android-v2rayng', 1, 'boss', 'Android · v2rayNG', 'android', 'v2rayng', 1, 2, 5)`); err != nil {
		t.Fatal(err)
	}

	// 迁移应幂等:连跑两次都不报错
	for i := 0; i < 2; i++ {
		if err := repo.migrateMobileDevices(); err != nil {
			t.Fatalf("第 %d 次迁移失败: %v", i+1, err)
		}
	}
	cols, err := repo.tableColumns("mobile_devices")
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range mobileDeviceColumns {
		if !cols[c.name] {
			t.Fatalf("迁移后缺少列 %s", c.name)
		}
	}

	list, err := repo.ListMobileDevices(ctx, 0, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || list[0].PullCount != 5 || list[0].Verified || list[0].Status != MobileStatusActive {
		t.Fatalf("旧记录应保留且标记为未验证: %+v", list)
	}
	// details 列由迁移补上,默认 '{}':老记录读出来是空的扩展信息,而不是解析报错
	if list[0].Details.Product != "" || list[0].Details.ReportedAt != 0 {
		t.Fatalf("老记录的扩展信息应为空: %+v", list[0].Details)
	}

	// 自动发现记录没有凭证,"吊销"即删除
	if err := repo.RevokeMobileDevice(ctx, list[0].ID); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.GetMobileDevice(ctx, list[0].ID); err != ErrMobileDeviceNotFound {
		t.Fatalf("自动发现记录吊销后应被删除, err=%v", err)
	}
}

// 上限检查和写入在同一事务里,并发创建不能越过上限。
func TestCreateMobileDeviceQuotaUnderConcurrency(t *testing.T) {
	repo := newTestRepo(t)
	defer repo.Close()
	ctx := context.Background()
	in := MobileDeviceCreate{FID: 1, Owner: "alice", Label: "p", Platform: "ios", MaxDevices: 3, OtherDevices: 1}
	errs := make(chan error, 12)
	for i := 0; i < cap(errs); i++ {
		go func() {
			_, err := repo.CreateMobileDevice(ctx, in)
			errs <- err
		}()
	}
	created := 0
	for i := 0; i < cap(errs); i++ {
		switch err := <-errs; {
		case err == nil:
			created++
		case !errors.Is(err, ErrMobileDeviceQuota):
			t.Fatalf("意外错误: %v", err)
		}
	}
	if created != 2 {
		t.Fatalf("创建成功 %d 台, 期望 2(上限 3, 桌面占 1)", created)
	}
}

// 名额被自己的待扫码记录用满时,重新打开配对对话框仍要能拿到同一个二维码。
func TestPendingPairReusedAtQuota(t *testing.T) {
	repo := newTestRepo(t)
	defer repo.Close()
	ctx := context.Background()
	in := MobileDeviceCreate{FID: 1, Owner: "alice", Pair: true, MaxDevices: 1}
	first, err := repo.CreateMobileDevice(ctx, in)
	if err != nil {
		t.Fatal(err)
	}
	again, err := repo.CreateMobileDevice(ctx, in)
	if err != nil || again.ID != first.ID {
		t.Fatalf("应复用 %s, 得到 %s, %v", first.ID, again.ID, err)
	}
	in.FID = 2
	if _, err := repo.CreateMobileDevice(ctx, in); !errors.Is(err, ErrMobileDeviceQuota) {
		t.Fatalf("另一个订阅的新配对应受上限约束: %v", err)
	}
}

func TestCancelPendingNeverRevokesClaimedPhone(t *testing.T) {
	repo := newTestRepo(t)
	defer repo.Close()
	ctx := context.Background()
	d, err := repo.CreateMobileDevice(ctx, MobileDeviceCreate{FID: 1, Owner: "alice", Pair: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := repo.RecordMobileSighting(ctx, d.Token, MobileDeviceSighting{Platform: "ios", FromPage: true}); err != nil {
		t.Fatal(err)
	}
	if ok, err := repo.CancelPendingMobileDevice(ctx, d.ID); ok || err != nil {
		t.Fatalf("已认领的手机不能被取消: %v %v", ok, err)
	}
	if got, err := repo.GetMobileDeviceByToken(ctx, d.Token); err != nil || got.Revoked {
		t.Fatalf("手机应继续可用: %+v %v", got, err)
	}
	p, err := repo.CreateMobileDevice(ctx, MobileDeviceCreate{FID: 1, Owner: "alice", Pair: true})
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := repo.CancelPendingMobileDevice(ctx, p.ID); !ok || err != nil {
		t.Fatalf("待扫码记录应能取消: %v %v", ok, err)
	}
	if _, err := repo.RecordMobileSighting(ctx, p.Token, MobileDeviceSighting{Platform: "ios", FromPage: true}); !errors.Is(err, ErrMobileDeviceRevoked) {
		t.Fatalf("取消后的二维码不能再认领: %v", err)
	}
}

// 多人共用同一订阅时,自动发现的记录按归属人分开,不能互相覆盖 IP 和 UA。
func TestAutoMobileDevicesAreSeparatedByOwner(t *testing.T) {
	repo := newTestRepo(t)
	defer repo.Close()
	ctx := context.Background()
	repo.TouchAutoMobileDevice(ctx, 1, "alice", "android", "v2rayng", "Android · v2rayNG", "198.51.100.1", "ua-alice")
	repo.TouchAutoMobileDevice(ctx, 1, "bob", "android", "v2rayng", "Android · v2rayNG", "198.51.100.2", "ua-bob")
	repo.TouchAutoMobileDevice(ctx, 1, "alice", "android", "v2rayng", "Android · v2rayNG", "198.51.100.3", "ua-alice")
	for owner, want := range map[string]MobileDevice{
		"alice": {LastIP: "198.51.100.3", UserAgent: "ua-alice", PullCount: 2},
		"bob":   {LastIP: "198.51.100.2", UserAgent: "ua-bob", PullCount: 1},
	} {
		list, err := repo.ListMobileDevices(ctx, 1, owner)
		if err != nil || len(list) != 1 {
			t.Fatalf("%s: %d 台, %v", owner, len(list), err)
		}
		if d := list[0]; d.LastIP != want.LastIP || d.UserAgent != want.UserAgent || d.PullCount != want.PullCount || d.Verified {
			t.Errorf("%s: %+v", owner, d)
		}
	}
}
