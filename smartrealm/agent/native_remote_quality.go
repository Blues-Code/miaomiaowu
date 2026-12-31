package main

import (
	"fmt"
	"log"
	"math"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/rtcp"
	"github.com/pion/webrtc/v4"
)

// 远程桌面会话质量日志。
//
// 「卡」可能卡在三处：被控端出图慢、网络丢包或排队、查看端解码或缓冲。只看一端分不清是哪一处，所以每 30 秒把两端的数据合成一行：
//   - 被控端自己能看到的：拥塞控制给出的带宽估计、实际发出的码率和帧数、查看端 RTCP 回报的丢包率和抖动、
//     收到的重传请求（NACK）和关键帧请求（PLI/FIR）、ICE 往返时延，以及选中线路两端的地址。
//     本端地址若是内核 TUN 的 198.18.x 而不是物理网卡地址，说明远程桌面的流量被吸进了代理内核。
//   - 查看端每 10 秒经 sr-ctrl 回传的：解码帧数、解码耗时、抖动缓冲延迟、丢包、卡顿（浏览器判定的 freeze）、丢帧。
//
// 统计只用原子计数和一把小锁，发包热路径上只多一次原子加法。
const remoteQualityInterval = 30 * time.Second

// peerQuality 挂在每个 WebRTC 对端上，生命周期与对端一致。
type peerQuality struct {
	bytes     atomic.Int64 // 本周期发出的视频字节
	frames    atomic.Int64 // 本周期发出的视频帧
	nack      atomic.Int64 // 查看端请求重传的包数
	pli       atomic.Int64 // 查看端请求关键帧的次数（含被 250ms 防抖合并掉的）
	rrLossMax atomic.Int32 // 本周期 RTCP 回报里最差的丢包率，千分比
	rrJitMax  atomic.Int32 // 本周期 RTCP 回报里最大的到达抖动，毫秒
	lossAt    atomic.Int64 // 最近一次收到重传请求的时刻（UnixNano），0 表示从未收到；不随统计周期清零

	viewer viewerQualityAcc
	once   sync.Once
}

// viewerQualityReport 是查看端一个统计窗口的增量，字段与 remote-viewer/quality.ts 一一对应。
type viewerQualityReport struct {
	WindowMs int     `json:"windowMs"`
	Frames   int     `json:"frames"`   // 解码出的帧
	Dropped  int     `json:"dropped"`  // 解码后被丢弃、没显示的帧
	Freezes  int     `json:"freezes"`  // 浏览器判定的画面冻结次数
	FreezeMs float64 `json:"freezeMs"` // 冻结总时长
	Nack     int     `json:"nack"`
	Pli      int     `json:"pli"`
	Packets  int     `json:"packets"`
	Lost     int     `json:"lost"`
	DecodeMs float64 `json:"decodeMs"` // 每帧平均解码耗时
	BufferMs float64 `json:"bufferMs"` // 每帧平均在抖动缓冲里等待的时间
	RttMs    int     `json:"rttMs"`
	Kbps     int     `json:"kbps"`
}

// viewerQualityAcc 把一个日志周期内收到的若干份查看端报告合并。计数类相加，耗时类按帧数加权，时延取最大值。
// 数据单独放在 viewerQualitySum 里，清零时只清它，不能连锁一起清掉。
type viewerQualityAcc struct {
	mu sync.Mutex
	d  viewerQualitySum
}

type viewerQualitySum struct {
	n       int
	sum     viewerQualityReport
	decodeW float64 // 解码耗时 × 帧数
	bufferW float64 // 缓冲时间 × 帧数
	kbpsW   float64 // 码率 × 窗口时长
}

func (a *viewerQualityAcc) add(r viewerQualityReport) {
	// 查看端是不受信任的输入：负数、NaN 一律当 0，窗口时长限定在合理范围，免得一条坏报告把整行数据带歪。
	clampInt := func(v int) int { return max(0, v) }
	clampF := func(v float64) float64 {
		if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
			return 0
		}
		return v
	}
	if r.WindowMs <= 0 || r.WindowMs > 120_000 {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	d := &a.d
	d.n++
	d.sum.WindowMs += r.WindowMs
	d.sum.Frames += clampInt(r.Frames)
	d.sum.Dropped += clampInt(r.Dropped)
	d.sum.Freezes += clampInt(r.Freezes)
	d.sum.FreezeMs += clampF(r.FreezeMs)
	d.sum.Nack += clampInt(r.Nack)
	d.sum.Pli += clampInt(r.Pli)
	d.sum.Packets += clampInt(r.Packets)
	d.sum.Lost += clampInt(r.Lost)
	d.sum.RttMs = max(d.sum.RttMs, clampInt(r.RttMs))
	d.decodeW += clampF(r.DecodeMs) * float64(clampInt(r.Frames))
	d.bufferW += clampF(r.BufferMs) * float64(clampInt(r.Frames))
	d.kbpsW += float64(clampInt(r.Kbps)) * float64(r.WindowMs)
}

// take 取出本周期的合计并清零；本周期没收到报告（旧版查看端、或刚连上）时 ok 为 false。
func (a *viewerQualityAcc) take() (s viewerQualityReport, ok bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	d := a.d
	a.d = viewerQualitySum{}
	if d.n == 0 {
		return s, false
	}
	s = d.sum
	if s.Frames > 0 {
		s.DecodeMs = d.decodeW / float64(s.Frames)
		s.BufferMs = d.bufferW / float64(s.Frames)
	}
	if s.WindowMs > 0 {
		s.Kbps = int(d.kbpsW / float64(s.WindowMs))
	}
	return s, true
}

// hostQualitySample 是被控端一个日志周期的快照，和查看端合计一起交给 formatRemoteQuality。
type hostQualitySample struct {
	Sid      string
	Net      string // 线路类型，同 detectSelectedNetLabel
	Local    string // 选中线路的本端候选，类型:地址
	Remote   string // 选中线路的对端候选，类型:地址
	Codec    string
	Elapsed  time.Duration
	BWEKbps  int // 交给编码器的码率
	GCCKbps  int // GCC 的原始估计；与 BWEKbps 不同说明下限保护生效了，0 表示不显示
	Bytes    int64
	Frames   int64
	Nack     int64
	Pli      int64
	RRLossPm int32 // 千分比
	RRJitMs  int32
	RttMs    int // ICE 往返时延，拿不到为 -1
}

// formatRemoteQuality 生成一行日志。字段用英文键值，便于经组网 SSH 拉日志后直接 grep 和比较修改前后。
func formatRemoteQuality(h hostQualitySample, v viewerQualityReport, hasViewer bool) string {
	secs := max(h.Elapsed.Seconds(), 1)
	var b strings.Builder
	fmt.Fprintf(&b, "native-remote: quality sid=%s net=%q local=%s remote=%s codec=%s bwe=%dkbps sent=%dkbps fps=%.1f rrLoss=%.1f%% rrJitter=%dms nack=%d pli=%d",
		h.Sid, h.Net, orDash(h.Local), orDash(h.Remote), h.Codec, h.BWEKbps,
		int(float64(h.Bytes)*8/1000/secs), float64(h.Frames)/secs,
		float64(h.RRLossPm)/10, h.RRJitMs, h.Nack, h.Pli)
	if h.GCCKbps > 0 && h.GCCKbps != h.BWEKbps {
		fmt.Fprintf(&b, " gcc=%dkbps", h.GCCKbps)
	}
	if h.RttMs >= 0 {
		fmt.Fprintf(&b, " rtt=%dms", h.RttMs)
	} else {
		b.WriteString(" rtt=-")
	}
	if !hasViewer {
		b.WriteString(" viewer=none")
		return b.String()
	}
	vsecs := max(float64(v.WindowMs)/1000, 1)
	lossPct := 0.0
	if v.Packets+v.Lost > 0 {
		lossPct = float64(v.Lost) * 100 / float64(v.Packets+v.Lost)
	}
	fmt.Fprintf(&b, " | viewer fps=%.1f kbps=%d decode=%.1fms buffer=%.0fms loss=%.1f%% freeze=%d/%.0fms drop=%d nack=%d pli=%d rtt=%dms",
		float64(v.Frames)/vsecs, v.Kbps, v.DecodeMs, v.BufferMs, lossPct, v.Freezes, v.FreezeMs, v.Dropped, v.Nack, v.Pli, v.RttMs)
	return b.String()
}

func orDash(s string) string {
	if s == "" {
		return "-"
	}
	return s
}

// observeRTCP 从查看端发来的 RTCP 里记下重传请求、关键帧请求和接收端回报。
func (q *peerQuality) observeRTCP(pkt rtcp.Packet) {
	switch p := pkt.(type) {
	case *rtcp.TransportLayerNack:
		n := 0
		for _, pair := range p.Nacks {
			n += len(pair.PacketList())
		}
		q.nack.Add(int64(n))
		if n > 0 {
			q.lossAt.Store(time.Now().UnixNano())
		}
	case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
		q.pli.Add(1)
	case *rtcp.ReceiverReport:
		for _, r := range p.Reports {
			storeMax(&q.rrLossMax, int32(r.FractionLost)*1000/256)
			storeMax(&q.rrJitMax, int32(r.Jitter/90)) // 视频 RTP 时钟 90kHz
		}
	}
}

func storeMax(v *atomic.Int32, n int32) {
	for {
		old := v.Load()
		if n <= old || v.CompareAndSwap(old, n) {
			return
		}
	}
}

// startQualityLoop 在连上后启动，每个对端只启动一次，随对端的 ctx 结束。
func (p *nativeWebRTCPeer) startQualityLoop() {
	p.quality.once.Do(func() {
		// 下限保护是否生效随时间变化（15 秒没有丢包就生效），而 GCC 估计稳定后不再回调，所以要周期性重算一次。
		go func() {
			t := time.NewTicker(remoteAdaptTick)
			defer t.Stop()
			for {
				select {
				case <-p.ctx.Done():
					return
				case <-t.C:
					if p.host != nil {
						p.host.applyAdaptiveBitrateKbps()
					}
				}
			}
		}()
		go func() {
			t := time.NewTicker(remoteQualityInterval)
			defer t.Stop()
			last := time.Now()
			for {
				select {
				case <-p.ctx.Done():
					return
				case now := <-t.C:
					if p.connected.Load() {
						log.Print(p.qualityLine(now.Sub(last)))
					}
					last = now
				}
			}
		}()
	})
}

// qualityLine 取出本周期的计数并清零，拼成一行日志。
func (p *nativeWebRTCPeer) qualityLine(elapsed time.Duration) string {
	q := &p.quality
	h := hostQualitySample{
		Sid: p.sid, Codec: p.codecName(), Elapsed: elapsed, BWEKbps: p.CurrentBWEKbps(), GCCKbps: p.rawBWEKbps(), RttMs: -1,
		Bytes: q.bytes.Swap(0), Frames: q.frames.Swap(0), Nack: q.nack.Swap(0), Pli: q.pli.Swap(0),
		RRLossPm: q.rrLossMax.Swap(0), RRJitMs: q.rrJitMax.Swap(0),
	}
	h.Net = p.detectSelectedNetLabel()
	h.Local, h.Remote, h.RttMs = p.selectedPairInfo()
	v, ok := q.viewer.take()
	return formatRemoteQuality(h, v, ok)
}

// selectedPairInfo 返回选中线路两端「类型:地址」和 ICE 往返时延（毫秒，拿不到为 -1）。
func (p *nativeWebRTCPeer) selectedPairInfo() (local, remote string, rttMs int) {
	rttMs = -1
	if p.pc == nil || p.pc.SCTP() == nil || p.pc.SCTP().Transport() == nil || p.pc.SCTP().Transport().ICETransport() == nil {
		return
	}
	pair, err := p.pc.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
	if err != nil || pair == nil || pair.Local == nil || pair.Remote == nil {
		return
	}
	local = fmt.Sprintf("%s:%s", pair.Local.Typ, pair.Local.Address)
	remote = fmt.Sprintf("%s:%s", pair.Remote.Typ, pair.Remote.Address)
	for _, s := range p.pc.GetStats() {
		cp, ok := s.(webrtc.ICECandidatePairStats)
		if !ok || !cp.Nominated || cp.CurrentRoundTripTime <= 0 {
			continue
		}
		rttMs = int(cp.CurrentRoundTripTime * 1000)
		break
	}
	return
}
