package main

import (
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/interceptor/pkg/gcc"
	"github.com/pion/rtp"
)

// 编译期确认 remotePacer 满足 GCC 对 pacer 的接口要求。
var _ gcc.Pacer = (*remotePacer)(nil)

// fakePacerClock 假时钟：sleep 直接推进时间，让测试精确断言「发送被摊开了多久」而不真的等待。
type fakePacerClock struct {
	t     time.Time
	slept []time.Duration
}

func (c *fakePacerClock) now() time.Time { return c.t }
func (c *fakePacerClock) sleep(d time.Duration) bool {
	c.slept = append(c.slept, d)
	c.t = c.t.Add(d)
	return true
}

// sentPacket 记录下游实际写出的包和写出时刻。
type sentPacket struct {
	seq  uint16
	size int
	at   time.Time
}

func newTestPacer(bps int) (*remotePacer, *fakePacerClock, *[]sentPacket) {
	clk := &fakePacerClock{t: time.Unix(1_700_000_000, 0)}
	p := newRemotePacer(bps)
	p.now = clk.now
	p.sleep = clk.sleep
	p.lastRefill = clk.t
	sent := &[]sentPacket{}
	writer := interceptor.RTPWriterFunc(func(h *rtp.Header, payload []byte, _ interceptor.Attributes) (int, error) {
		*sent = append(*sent, sentPacket{seq: h.SequenceNumber, size: h.MarshalSize() + len(payload), at: clk.t})
		return len(payload), nil
	})
	p.AddStream(1, writer)
	p.AddStream(2, writer)
	return p, clk, sent
}

// writeFrame 模拟编码器一帧被打成 n 个 payload 字节的 RTP 包后连续写入。
func writeFrame(t *testing.T, p *remotePacer, ssrc uint32, seqStart uint16, n, payload int) {
	t.Helper()
	for i := 0; i < n; i++ {
		h := &rtp.Header{Version: 2, SSRC: ssrc, SequenceNumber: seqStart + uint16(i)}
		if _, err := p.Write(h, make([]byte, payload), nil); err != nil {
			t.Fatalf("写第 %d 个包失败: %v", i, err)
		}
	}
}

// 关键帧（约 120KB）在 4 Mbps 目标下应被摊开：令牌速率 4M×2.5/8=1.25MB/s，
// 扣掉 15000B 起始桶容量后剩余约 105KB，需要约 84ms 才发完；且包序不变。
func TestRemotePacerSpreadsLargeFrame(t *testing.T) {
	p, clk, sent := newTestPacer(4_000_000)
	start := clk.t
	writeFrame(t, p, 1, 0, 100, 1200)

	if len(*sent) != 100 {
		t.Fatalf("应写出 100 个包，实际 %d", len(*sent))
	}
	for i, s := range *sent {
		if s.seq != uint16(i) {
			t.Fatalf("包序被打乱：第 %d 个包是 seq=%d", i, s.seq)
		}
	}
	total := 0
	for _, s := range *sent {
		total += s.size
	}
	want := time.Duration(float64(total-remotePacerMinBurstBytes) / (4_000_000 * remotePacingFactor / 8) * float64(time.Second))
	spread := (*sent)[len(*sent)-1].at.Sub(start)
	if spread < want-3*time.Millisecond || spread > want+3*time.Millisecond {
		t.Fatalf("关键帧摊开时长 %v，应约为 %v", spread, want)
	}
	// 起始桶容量内的包应立即发出，不应每个包都等待。
	if (*sent)[5].at != start {
		t.Fatalf("桶容量内的前几个包不应等待，第 6 个包在 %v 后才发", (*sent)[5].at.Sub(start))
	}
}

// 空闲再久，令牌也只会攒到桶容量：第二个大帧仍要被同样摊开，不会因为闲了 1 秒就一口气突发。
func TestRemotePacerIdleDoesNotAccumulateBurst(t *testing.T) {
	p, clk, sent := newTestPacer(4_000_000)
	writeFrame(t, p, 1, 0, 100, 1200)
	clk.t = clk.t.Add(time.Second)
	idleEnd := clk.t
	*sent = (*sent)[:0]
	writeFrame(t, p, 1, 100, 100, 1200)
	spread := (*sent)[len(*sent)-1].at.Sub(idleEnd)
	if spread < 70*time.Millisecond {
		t.Fatalf("空闲后第二个关键帧只用了 %v 就发完，说明空闲期间攒出了大突发", spread)
	}
}

// 音频等小包从不等待：即使视频把令牌欠到上限，小包也立刻发出。
func TestRemotePacerSmallPacketsNeverWait(t *testing.T) {
	p, clk, sent := newTestPacer(2_000_000)
	// 先用大包把令牌打成欠账（不推进时钟，等待交给 sleep 记录）。
	for i := 0; i < 20; i++ {
		h := &rtp.Header{Version: 2, SSRC: 1, SequenceNumber: uint16(i)}
		_, _ = p.Write(h, make([]byte, 1200), nil)
	}
	p.mu.Lock()
	p.tokens = -p.maxDebtBytes()
	p.mu.Unlock()
	before := len(clk.slept)
	h := &rtp.Header{Version: 2, SSRC: 2, SequenceNumber: 9}
	if _, err := p.Write(h, make([]byte, 160), nil); err != nil {
		t.Fatalf("小包写入失败: %v", err)
	}
	if len(clk.slept) != before {
		t.Fatalf("小包不应等待，却等待了 %v", clk.slept[len(clk.slept)-1])
	}
	if last := (*sent)[len(*sent)-1]; last.seq != 9 {
		t.Fatalf("小包没有写出")
	}
}

// 单包等待不超过 remotePacerMaxQueueDelay：带宽骤降时宁可让 GCC 降码率，也不在本机无限排队。
func TestRemotePacerBoundsQueueDelay(t *testing.T) {
	p, clk, _ := newTestPacer(remotePacerFloorBps)
	writeFrame(t, p, 1, 0, 400, 1200) // 480KB 远超低速率能承受的量
	for i, d := range clk.slept {
		if d > remotePacerMaxQueueDelay {
			t.Fatalf("第 %d 次等待 %v 超过上限 %v", i, d, remotePacerMaxQueueDelay)
		}
	}
}

// GCC 下限码率遇到 150KB 关键帧：不提速要约 400ms，会撑爆 12 帧队列。整帧应在 100ms 左右发完，
// 有积压时更短；随后的小帧回到 GCC 目标速率。
func TestRemotePacerBoundsWholeFrame(t *testing.T) {
	for _, c := range []struct {
		queued int
		max    time.Duration
	}{{0, 105 * time.Millisecond}, {4, 25 * time.Millisecond}} {
		p, clk, sent := newTestPacer(1_200_000)
		start := clk.t
		p.BeginFrame(125*1200, c.queued)
		writeFrame(t, p, 1, 0, 125, 1200)
		spread := (*sent)[len(*sent)-1].at.Sub(start)
		if spread > c.max || spread < c.max/2 {
			t.Errorf("积压 %d 帧时关键帧用了 %v，应接近且不超过 %v", c.queued, spread, c.max)
		}
		p.BeginFrame(1000, 0)
		if p.rateBytesPerSec != p.targetRate {
			t.Errorf("小帧应回到目标速率 %.0f，实际 %.0f", p.targetRate, p.rateBytesPerSec)
		}
	}
}

// 视频、音频和 GCC 回调来自不同 goroutine，配合 -race 检查并发安全，且不丢包。
func TestRemotePacerConcurrentWrites(t *testing.T) {
	p := newRemotePacer(20_000_000)
	defer p.Close()
	var mu sync.Mutex
	got := map[uint32]int{}
	w := interceptor.RTPWriterFunc(func(h *rtp.Header, payload []byte, _ interceptor.Attributes) (int, error) {
		mu.Lock()
		got[h.SSRC]++
		mu.Unlock()
		return len(payload), nil
	})
	p.AddStream(1, w)
	p.AddStream(2, w)
	var wg sync.WaitGroup
	run := func(f func(i int)) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 200; i++ {
				f(i)
			}
		}()
	}
	run(func(i int) {
		p.BeginFrame(1200, i%3)
		_, _ = p.Write(&rtp.Header{SSRC: 1}, make([]byte, 1200), nil)
	})
	run(func(int) { _, _ = p.Write(&rtp.Header{SSRC: 2}, make([]byte, 160), nil) })
	run(func(i int) { p.SetTargetBitrate(10_000_000 + i*10_000) })
	wg.Wait()
	if got[1] != 200 || got[2] != 200 {
		t.Fatalf("并发写入丢包：视频 %d 音频 %d，应各为 200", got[1], got[2])
	}
}

// 码率变化后按新速率摊开：同样的帧，码率翻倍后用时约减半。
func TestRemotePacerFollowsTargetBitrate(t *testing.T) {
	measure := func(bps int) time.Duration {
		p, clk, sent := newTestPacer(1_000_000)
		p.SetTargetBitrate(bps)
		start := clk.t
		writeFrame(t, p, 1, 0, 100, 1200)
		return (*sent)[len(*sent)-1].at.Sub(start)
	}
	slow, fast := measure(4_000_000), measure(8_000_000)
	ratio := float64(slow) / float64(fast)
	if ratio < 1.7 || ratio > 2.6 {
		t.Fatalf("码率翻倍后摊开时长应约减半：4M=%v 8M=%v 比值 %.2f", slow, fast, ratio)
	}
}

// 未登记的 SSRC 返回错误；Close 能打断正在等待的真实 sleep，且之后拒绝写入。
func TestRemotePacerUnknownSSRCAndClose(t *testing.T) {
	p := newRemotePacer(remotePacerFloorBps)
	p.AddStream(1, interceptor.RTPWriterFunc(func(_ *rtp.Header, payload []byte, _ interceptor.Attributes) (int, error) {
		return len(payload), nil
	}))
	if _, err := p.Write(&rtp.Header{SSRC: 99}, make([]byte, 10), nil); err == nil {
		t.Fatalf("未登记的 SSRC 应返回错误")
	}

	p.mu.Lock()
	p.tokens = -p.maxDebtBytes() // 下一个大包必然要等待接近 100ms
	p.mu.Unlock()
	// 等 Write 确实进入 sleep 再关闭，保证测到的是「唤醒等待者」而不是入口处的关闭检查。
	sleeping := make(chan struct{})
	p.sleep = func(d time.Duration) bool {
		close(sleeping)
		return p.realSleep(d)
	}
	done := make(chan error, 1)
	go func() {
		_, err := p.Write(&rtp.Header{SSRC: 1}, make([]byte, 1200), nil)
		done <- err
	}()
	<-sleeping
	_ = p.Close()
	select {
	case err := <-done:
		if !errors.Is(err, errRemotePacerClosed) {
			t.Fatalf("Close 打断等待后应返回 errRemotePacerClosed，实际 %v", err)
		}
	case <-time.After(time.Second):
		t.Fatalf("Close 没有唤醒等待中的 Write")
	}
	if _, err := p.Write(&rtp.Header{SSRC: 1}, make([]byte, 10), nil); !errors.Is(err, errRemotePacerClosed) {
		t.Fatalf("关闭后写入应返回 errRemotePacerClosed，实际 %v", err)
	}
	_ = p.Close() // 重复关闭不应 panic
}

// AC3 参数：起步码率不超过 6 Mbps、改上限不跳满码率、周期关键帧 10 秒一次。
func TestRemoteEncoderPolicy(t *testing.T) {
	startCases := []struct{ maxMbps, want int }{
		{28, 6000}, {24, 6000}, {6, 6000}, {4, 4000}, {0, 6000}, {-1, 6000},
	}
	for _, c := range startCases {
		if got := remoteStartBitrateKbps(c.maxMbps); got != c.want {
			t.Errorf("remoteStartBitrateKbps(%d)=%d，应为 %d", c.maxMbps, got, c.want)
		}
	}
	capCases := []struct{ current, maxMbps, want int }{
		{9000, 28, 9000}, // 调高上限：保留当前自适应码率，由 GCC 逐步上调
		{9000, 5, 5000},  // 调低上限：压到新上限
		{0, 28, 6000},    // 还没有自适应码率：按起步码率
	}
	for _, c := range capCases {
		if got := remoteCappedBitrateKbps(c.current, c.maxMbps); got != c.want {
			t.Errorf("remoteCappedBitrateKbps(%d,%d)=%d，应为 %d", c.current, c.maxMbps, got, c.want)
		}
	}
	gopCases := []struct{ fps, want int }{{30, 300}, {60, 600}, {0, 600}}
	for _, c := range gopCases {
		if got := remoteGOPFrames(c.fps); got != c.want {
			t.Errorf("remoteGOPFrames(%d)=%d，应为 %d", c.fps, got, c.want)
		}
	}
}

// 驱动每次启动或更新都会改动编码码率，而 GCC 估计稳定后不再回调，所以必须主动补发；
// 纯 WebSocket 会话在等待期内保持起步码率，过后恢复用户上限。
func TestRemoteBitrateReappliedAfterCaptureChange(t *testing.T) {
	newHost := func(peer *nativeWebRTCPeer) (*nativeRemoteHost, *mockRTCRemoteDriver, nativeCaptureConfig) {
		drv := &mockRTCRemoteDriver{}
		h := newNativeRemoteHost()
		h.driver = drv
		cfg := nativeCaptureConfig{Codec: "h264", MaxMbps: 28}
		h.capActive, h.capCfg = true, cfg
		sess := &nativeViewerSession{id: "s"}
		sess.rtcPeer = peer
		h.sessions["s"] = sess
		return h, drv, cfg
	}

	peer := &nativeWebRTCPeer{bweKbps: 20000}
	peer.connected.Store(true)
	h, drv, cfg := newHost(peer)
	h.lastAdaptKbps, h.lastAdaptAt = 20000, time.Now() // 估计已稳定，防抖本会拦下重复下发
	if err := h.startDriverCapture(cfg); err != nil {
		t.Fatal(err)
	}
	if got := drv.lastBitrate.Load(); got != 20000 {
		t.Errorf("采集重启后码率 %d，应恢复到 20000", got)
	}
	drv.lastBitrate.Store(0)
	_ = h.updateDriverCapture(cfg)
	if got := drv.lastBitrate.Load(); got != 20000 {
		t.Errorf("更新参数后码率 %d，应恢复到 20000", got)
	}

	h, drv, cfg = newHost(nil)
	if err := h.startDriverCapture(cfg); err != nil {
		t.Fatal(err)
	}
	if got := drv.lastBitrate.Load(); got != 0 {
		t.Errorf("等待 WebRTC 建连期间不应改码率，实际下发 %d", got)
	}
	h.mu.Lock()
	h.capStartedAt = time.Now().Add(-remoteRTCGrace)
	h.mu.Unlock()
	h.reapplyBitrate()
	if got := drv.lastBitrate.Load(); got != 28000 {
		t.Errorf("WebSocket 会话码率 %d，应为用户上限 28000", got)
	}
}

// 防抖窗口内的降速不能丢：GCC 稳定后不再回调，丢掉就会一直按旧码率超发。
func TestRemoteBitrateDebounceKeepsLastChange(t *testing.T) {
	drv := &mockRTCRemoteDriver{}
	h := newNativeRemoteHost()
	h.driver = drv
	h.capActive, h.capCfg = true, nativeCaptureConfig{Codec: "h264", MaxMbps: 28}
	peer := &nativeWebRTCPeer{host: h, ctx: t.Context()}
	peer.connected.Store(true)
	h.sessions["s"] = &nativeViewerSession{id: "s", rtcPeer: peer}

	peer.onGCCBitrateChange(20_000_000)
	peer.onGCCBitrateChange(8_000_000)
	peer.onGCCBitrateChange(3_000_000)
	if got := drv.lastBitrate.Load(); got != 20000 {
		t.Fatalf("窗口内不应立刻重配编码器，实际 %d", got)
	}
	for end := time.Now().Add(3 * time.Second); drv.lastBitrate.Load() != 3000; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("窗口结束后码率 %d，应为最后一次的 3000", drv.lastBitrate.Load())
		}
	}
}

// 用户上限低于 1.5 Mbps 时，带宽估计的起步值不能被抬高到 6 Mbps。
func TestRemoteLowCapIsRespected(t *testing.T) {
	p := newRemotePacer(6_000_000)
	api, err := newMediaWebRTCAPI(remoteCodecH264, true, 1_000_000, 1_200_000, 1_000_000, p, nil)
	if err != nil || api == nil {
		t.Fatalf("创建失败: %v", err)
	}
	if want := pacerRateBytes(1_000_000); p.targetRate != want {
		t.Fatalf("起步速率 %.0f，应为 %.0f（1 Mbps）", p.targetRate, want)
	}
}
