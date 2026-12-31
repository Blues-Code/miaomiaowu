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
