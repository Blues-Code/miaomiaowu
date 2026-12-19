package storage

import (
	"context"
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
	if err := repo.RevokeMobileDevice(ctx, "auto-1-android-v2rayng"); err != nil {
		t.Fatal(err)
	}
	if _, err := repo.GetMobileDevice(ctx, "auto-1-android-v2rayng"); err != ErrMobileDeviceNotFound {
		t.Fatalf("自动发现记录吊销后应被删除, err=%v", err)
	}
}
