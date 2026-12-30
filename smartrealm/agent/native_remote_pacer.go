package main

import (
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/rtp"
)

// 远程桌面发送节奏控制（pacer）。
//
// 为什么要有它：原来 GCC 配的是 NoOpPacer，编码器吐出一帧就把几十上百个 RTP 包在同一瞬间
// 全部写进 UDP。关键帧动辄一两百 KB，等于在一两毫秒里灌出几十 Mbps 的突发，家用路由、
// 企业出口和运营商的小缓冲直接丢包；丢包又触发 NACK/PLI，再来一个关键帧，越卡越丢。
// pacer 把每帧的包均匀摊开发送，让线路看到的是平滑的码率而不是脉冲。
//
// 为什么不用 pion 自带的 LeakyBucketPacer：
//   - 它按「距上次发送的时长」累计预算，空闲一会儿后预算很大，照样一口气突发；
//   - 它的队列无上限，带宽骤降时延迟会无限堆积，对交互式远程桌面不可接受；
//   - 它用独立 goroutine 定时发送，额外引入最多一个 tick 的固定延迟。
//
// 这里的做法是同步令牌桶（token bucket）：
//   - 在调用方（视频 writeLoop）的 goroutine 里直接短暂等待，不另起队列，包序天然保持；
//   - 令牌速率 = GCC 目标码率 × remotePacingFactor，留足余量让单帧尽快发完，只削掉瞬时尖峰；
//   - 桶容量只有约 remotePacerBurstWindow 的数据量，空闲再久也攒不出大突发；
//   - 每帧开始前由 BeginFrame 告知大小：整帧最多摊开 remotePacerMaxFrameSpread，积压越多摊得越短。
//     低带宽遇到大关键帧时临时提速，避免 frameCh 溢出后又请求关键帧；
//   - 允许欠账（令牌为负），欠账上限只兜底码率骤降时遗留的旧欠账，单包等待不超过
//     remotePacerMaxQueueDelay；
//   - 小包（音频、RTCP 级别的小 RTP）从不等待，只扣令牌，避免声音被视频帧拖慢。
//
// 包装顺序说明：GCC 的 SendSideBWE 在包真正写出时才记录发送时间（feedbackAdapter.OnSent），
// 所以经过 pacer 等待后 GCC 看到的是真实发送时刻，延迟梯度估计不受影响。NACK 重传由更内层的
// responder 拦截器直接写出，不经过这里，重传不会被排在新帧后面。
const (
	// remotePacingFactor 令牌速率相对 GCC 目标码率的倍数。2.5 与 WebRTC 原生实现的默认值一致：
	// 平均码率远低于令牌速率，正常帧几乎不等待；只有关键帧和大运动帧才会被摊开。
	remotePacingFactor = 2.5
	// remotePacerBurstWindow 桶容量对应的时长：最多允许这么多时间的数据量瞬时发出。
	remotePacerBurstWindow = 10 * time.Millisecond
	// remotePacerMinBurstBytes 桶容量下限，保证低码率时一个完整的小帧仍可一次发完。
	remotePacerMinBurstBytes = 15000
	// remotePacerMaxQueueDelay 单包最长等待；欠账超过它对应的数据量就不再继续累计。
	remotePacerMaxQueueDelay = 100 * time.Millisecond
	// remotePacerMaxFrameSpread 没有积压时单帧最长摊开时长；有 n 帧积压时缩短为 1/(n+1)。
	remotePacerMaxFrameSpread = 100 * time.Millisecond
	// remotePacerWireOverhead 帧数据打成 RTP 包后的头部开销余量，换算整帧所需速率时使用。
	remotePacerWireOverhead = 1.05
	// remotePacerSmallPacketBytes 小于它的包（含 RTP 头）视为音频等小包，从不等待。
	remotePacerSmallPacketBytes = 400
	// remotePacerMinSleep 等待不足这个时长就直接发，避免频繁的亚毫秒级 sleep 空耗调度。
	remotePacerMinSleep = time.Millisecond
	// remotePacerFloorBps 目标码率下限，防御 GCC 给出 0 或异常小值导致除零或无限等待。
	remotePacerFloorBps = 300_000
)

var errRemotePacerClosed = errors.New("remote pacer closed")

// remotePacer 实现 gcc.Pacer 接口（RTPWriter + AddStream + SetTargetBitrate + Close）。
// 每个 PeerConnection 一个实例，由 GCC 工厂在创建 SendSideBWE 时构造。
type remotePacer struct {
	mu      sync.Mutex
	writers map[uint32]interceptor.RTPWriter

	targetRate      float64   // GCC 目标对应的令牌速率（字节/秒），已乘 remotePacingFactor
	frameRate       float64   // 当前帧按时发完所需的最低速率（字节/秒）
	rateBytesPerSec float64   // 实际令牌速率，取以上两者较大值
	tokens          float64   // 当前令牌（字节），可为负表示欠账
	lastRefill      time.Time // 上次补充令牌的时刻

	// now / sleep 可在测试中替换为假时钟；sleep 返回 false 表示 pacer 已关闭、应放弃发送。
	now   func() time.Time
	sleep func(d time.Duration) bool

	closed    chan struct{}
	closeOnce sync.Once
}

// newRemotePacer 以 GCC 的初始码率创建 pacer。SendSideBWE 只在码率变化时才调用
// SetTargetBitrate，因此初始速率必须在构造时给定，否则首个关键帧会按下限速率被拖慢。
func newRemotePacer(initialBps int) *remotePacer {
	p := &remotePacer{
		writers: map[uint32]interceptor.RTPWriter{},
		now:     time.Now,
		closed:  make(chan struct{}),
	}
	p.sleep = p.realSleep
	p.targetRate = pacerRateBytes(initialBps)
	p.rateBytesPerSec = p.targetRate
	p.tokens = p.burstBytes()
	p.lastRefill = p.now()
	return p
}

// pacerRateBytes 把 GCC 目标码率（bit/s）换算为令牌速率（字节/秒）。
func pacerRateBytes(bps int) float64 {
	if bps < remotePacerFloorBps {
		bps = remotePacerFloorBps
	}
	return float64(bps) * remotePacingFactor / 8
}

// burstBytes 桶容量：remotePacerBurstWindow 内的令牌量，且不低于 remotePacerMinBurstBytes。
func (p *remotePacer) burstBytes() float64 {
	b := p.rateBytesPerSec * remotePacerBurstWindow.Seconds()
	if b < remotePacerMinBurstBytes {
		b = remotePacerMinBurstBytes
	}
	return b
}

// maxDebtBytes 欠账上限：令牌最低只能到 -maxDebtBytes，对应单包最长等待 remotePacerMaxQueueDelay。
func (p *remotePacer) maxDebtBytes() float64 {
	return p.rateBytesPerSec * remotePacerMaxQueueDelay.Seconds()
}

// refillLocked 按流逝时间补充令牌，封顶为桶容量。调用方需持有 mu。
func (p *remotePacer) refillLocked(now time.Time) {
	if elapsed := now.Sub(p.lastRefill); elapsed > 0 {
		p.tokens += elapsed.Seconds() * p.rateBytesPerSec
		if burst := p.burstBytes(); p.tokens > burst {
			p.tokens = burst
		}
	}
	p.lastRefill = now
}

// SetTargetBitrate 由 GCC 在目标码率变化时调用。
func (p *remotePacer) SetTargetBitrate(bps int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.setRatesLocked(pacerRateBytes(bps), p.frameRate)
}

// BeginFrame 在写入一帧视频前调用。frameBytes 是编码后大小，queued 是后面还在排队的帧数。
// 本帧的速率要求会保持到下一帧开始，后续小帧会自然回到 GCC 目标速率。
func (p *remotePacer) BeginFrame(frameBytes, queued int) {
	if queued < 0 {
		queued = 0
	}
	spread := remotePacerMaxFrameSpread.Seconds() / float64(queued+1)
	p.mu.Lock()
	defer p.mu.Unlock()
	p.setRatesLocked(p.targetRate, float64(frameBytes)*remotePacerWireOverhead/spread)
}

// setRatesLocked 先按旧速率结算已流逝的令牌，再换新速率，并把令牌夹回新速率下的合法区间，
// 避免沿用旧的大桶容量或旧欠账。调用方需持有 mu。
func (p *remotePacer) setRatesLocked(target, frame float64) {
	p.refillLocked(p.now())
	p.targetRate, p.frameRate = target, frame
	p.rateBytesPerSec = max(target, frame)
	p.tokens = max(min(p.tokens, p.burstBytes()), -p.maxDebtBytes())
}

// AddStream 登记某个 SSRC 的下游写入器（GCC 包装过的、会记录发送时刻的 writer）。
func (p *remotePacer) AddStream(ssrc uint32, writer interceptor.RTPWriter) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.writers[ssrc] = writer
}

// reserveLocked 为一个 size 字节的包预约令牌，返回需要等待的时长（0 表示立即发送）。
// 等待时长按「欠账回到 0 所需时间」计算：先扣令牌再等，后续包会基于新的欠账继续排在后面，
// 这样同一帧的包被均匀地摊开，而锁只在计算时持有、等待期间不持锁。
func (p *remotePacer) reserveLocked(size int, now time.Time) time.Duration {
	p.refillLocked(now)
	var wait time.Duration
	if size >= remotePacerSmallPacketBytes && p.tokens < 0 {
		wait = time.Duration(-p.tokens / p.rateBytesPerSec * float64(time.Second))
	}
	p.tokens -= float64(size)
	if debt := p.maxDebtBytes(); p.tokens < -debt {
		// 欠账封顶：超出上限的部分不再记账（包照样发出），保证单包等待有界。
		// 整帧和积压的时长由 BeginFrame 控制，这里只兜底多个 goroutine 同时写入的情况。
		p.tokens = -debt
	}
	if wait > remotePacerMaxQueueDelay {
		wait = remotePacerMaxQueueDelay
	}
	return wait
}

// Write 实现 interceptor.RTPWriter：预约令牌、必要时短暂等待，然后交给对应 SSRC 的下游写入器。
func (p *remotePacer) Write(header *rtp.Header, payload []byte, attributes interceptor.Attributes) (int, error) {
	select {
	case <-p.closed:
		return 0, errRemotePacerClosed
	default:
	}
	p.mu.Lock()
	w, ok := p.writers[header.SSRC]
	if !ok {
		p.mu.Unlock()
		return 0, fmt.Errorf("remote pacer: unknown ssrc %d", header.SSRC)
	}
	wait := p.reserveLocked(header.MarshalSize()+len(payload), p.now())
	p.mu.Unlock()

	if wait >= remotePacerMinSleep && !p.sleep(wait) {
		return 0, errRemotePacerClosed
	}
	return w.Write(header, payload, attributes)
}

// realSleep 可被 Close 打断的等待，保证会话关闭时 writeLoop 不会卡在 pacer 里。
func (p *remotePacer) realSleep(d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return true
	case <-p.closed:
		return false
	}
}

// Close 唤醒所有等待中的 Write 并拒绝后续写入；可重复调用。
func (p *remotePacer) Close() error {
	p.closeOnce.Do(func() { close(p.closed) })
	return nil
}
