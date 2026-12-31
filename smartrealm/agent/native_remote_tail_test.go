package main

import (
	"testing"
	"time"
)

// 连续滚动时不能在两帧之间补重复画面，单次变化则要尽快补。
func TestRemoteTailPolicy(t *testing.T) {
	for _, c := range []struct {
		gap  time.Duration
		want uint32
	}{{0, 8}, {17 * time.Millisecond, 45}, {31 * time.Millisecond, 45}, {200 * time.Millisecond, 8}, {time.Hour, 8}} {
		if got := remoteTailWaitMs(c.gap); got != c.want {
			t.Errorf("间隔 %v 等待 %dms，应为 %dms", c.gap, got, c.want)
		}
	}
	for unsent, want := range map[int]int{0: 0, 1: 2, 2: 3, 9: 3} {
		if got := remoteTailFrames(unsent); got != want {
			t.Errorf("压着 %d 帧时补 %d 帧，应为 %d 帧", unsent, got, want)
		}
	}
}

// 只能重建才能改码率的编码器：升降都要跟上，但小波动和刚重建过时不能动。
func TestRemoteRateRebuildDue(t *testing.T) {
	for _, c := range []struct {
		cur, target int
		since       time.Duration
		want        bool
	}{
		{6000, 28000, 5 * time.Second, true}, {28000, 2000, 5 * time.Second, true},
		{6000, 28000, time.Second, false}, {10000, 12000, time.Minute, false}, {10000, 10000, time.Minute, false},
	} {
		if got := remoteRateRebuildDue(c.cur, c.target, c.since); got != c.want {
			t.Errorf("%d→%d 距上次 %v 得 %v，应为 %v", c.cur, c.target, c.since, got, c.want)
		}
	}
}

// 线路干净时码率不低于下限；有丢包迹象、估计本来就高、没启用保护时都原样返回估计。
func TestRemoteEffectiveBWEKbps(t *testing.T) {
	const floor = 6000
	long, short := remoteCleanWindow+time.Second, remoteCleanWindow-time.Second
	for _, c := range []struct {
		name       string
		raw, floor int
		sinceLoss  time.Duration
		want       int
	}{
		{"估计塌到下限、线路干净：抬到下限", 1200, floor, long, floor},
		{"刚有丢包：完全听估计", 1200, floor, short, 1200},
		{"估计本来就高：原样", 20000, floor, long, 20000},
		{"没启用保护（旧行为）", 1200, 0, long, 1200},
		{"恰好等于窗口：视为干净", 1200, floor, remoteCleanWindow, floor},
	} {
		if got := remoteEffectiveBWEKbps(c.raw, c.floor, c.sinceLoss); got != c.want {
			t.Errorf("%s：得到 %d，应为 %d", c.name, got, c.want)
		}
	}
}

// 对端的有效码率：收到重传请求后立刻听估计的，窗口过去后回到下限。
func TestPeerEffectiveBWEFollowsLoss(t *testing.T) {
	p := &nativeWebRTCPeer{bweKbps: 1200, cleanFloorKbps: 6000}
	if got := p.CurrentBWEKbps(); got != 6000 {
		t.Fatalf("从未丢包时应抬到下限，得到 %d", got)
	}
	p.quality.lossAt.Store(time.Now().UnixNano())
	if got := p.CurrentBWEKbps(); got != 1200 {
		t.Fatalf("刚丢包时应听估计，得到 %d", got)
	}
	p.quality.lossAt.Store(time.Now().Add(-remoteCleanWindow - time.Second).UnixNano())
	if got := p.CurrentBWEKbps(); got != 6000 {
		t.Fatalf("窗口过去后应回到下限，得到 %d", got)
	}
	if got := p.rawBWEKbps(); got != 1200 {
		t.Fatalf("原始估计不该被改动，得到 %d", got)
	}
}
