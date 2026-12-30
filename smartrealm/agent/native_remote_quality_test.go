package main

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
	"time"

	"github.com/pion/rtcp"
)

// 查看端的报告按帧数加权合并：两份 10 秒窗口合成 20 秒，计数相加、耗时加权平均、时延取最差。
func TestViewerQualityAccMergesWindows(t *testing.T) {
	var a viewerQualityAcc
	if _, ok := a.take(); ok {
		t.Fatal("没收到报告时不能当成有数据")
	}
	a.add(viewerQualityReport{WindowMs: 10_000, Frames: 300, Dropped: 2, Freezes: 1, FreezeMs: 400, Nack: 10, Pli: 1, Packets: 9000, Lost: 90, DecodeMs: 2, BufferMs: 40, RttMs: 30, Kbps: 6000})
	a.add(viewerQualityReport{WindowMs: 10_000, Frames: 100, Dropped: 0, Freezes: 2, FreezeMs: 600, Nack: 5, Pli: 2, Packets: 3000, Lost: 10, DecodeMs: 6, BufferMs: 120, RttMs: 80, Kbps: 2000})
	// 坏报告直接丢掉，不能把合计带歪
	a.add(viewerQualityReport{WindowMs: 0, Frames: 1e6})
	a.add(viewerQualityReport{WindowMs: 10_000_000, Frames: 1e6})
	a.add(viewerQualityReport{WindowMs: 1000, Frames: -5, FreezeMs: math.NaN(), DecodeMs: math.Inf(1), RttMs: -1})

	s, ok := a.take()
	if !ok {
		t.Fatal("应有合计")
	}
	if s.WindowMs != 21_000 || s.Frames != 400 || s.Dropped != 2 || s.Freezes != 3 || s.FreezeMs != 1000 || s.Nack != 15 || s.Pli != 3 || s.Packets != 12000 || s.Lost != 100 || s.RttMs != 80 {
		t.Fatalf("计数合并不对: %+v", s)
	}
	if s.DecodeMs != 3 || s.BufferMs != 60 {
		t.Fatalf("耗时应按帧数加权: decode=%v buffer=%v", s.DecodeMs, s.BufferMs)
	}
	if s.Kbps != 3809 { // (6000×10 + 2000×10 + 0×1) / 21
		t.Fatalf("码率应按窗口时长加权: %d", s.Kbps)
	}
	if _, ok := a.take(); ok {
		t.Fatal("取走之后应清零")
	}
}

// 查看端回传的 JSON 字段名要和 remote-viewer/quality.ts 对上，否则被控端永远收不到数据。
func TestViewerQualityReportJSONMatchesViewer(t *testing.T) {
	raw := `{"windowMs":10000,"frames":300,"dropped":1,"freezes":2,"freezeMs":350.5,"nack":4,"pli":1,"packets":900,"lost":9,"decodeMs":2.5,"bufferMs":45,"rttMs":33,"kbps":5200}`
	var r viewerQualityReport
	if err := json.Unmarshal([]byte(raw), &r); err != nil {
		t.Fatal(err)
	}
	want := viewerQualityReport{WindowMs: 10000, Frames: 300, Dropped: 1, Freezes: 2, FreezeMs: 350.5, Nack: 4, Pli: 1, Packets: 900, Lost: 9, DecodeMs: 2.5, BufferMs: 45, RttMs: 33, Kbps: 5200}
	if r != want {
		t.Fatalf("字段没对上: %+v", r)
	}
}

func TestPeerQualityObservesRTCP(t *testing.T) {
	var q peerQuality
	// PacketID 一个 + 位图里再 3 个 = 4 个丢包
	q.observeRTCP(&rtcp.TransportLayerNack{Nacks: []rtcp.NackPair{{PacketID: 100, LostPackets: 0b1011}}})
	q.observeRTCP(&rtcp.PictureLossIndication{})
	q.observeRTCP(&rtcp.FullIntraRequest{})
	q.observeRTCP(&rtcp.ReceiverReport{Reports: []rtcp.ReceptionReport{{FractionLost: 64, Jitter: 900}}})
	q.observeRTCP(&rtcp.ReceiverReport{Reports: []rtcp.ReceptionReport{{FractionLost: 13, Jitter: 90}}})
	if q.nack.Load() != 4 || q.pli.Load() != 2 {
		t.Fatalf("nack=%d pli=%d", q.nack.Load(), q.pli.Load())
	}
	// 64/256 = 25%，取周期内最差值；抖动 900 个 90kHz 时钟 = 10ms
	if q.rrLossMax.Load() != 250 || q.rrJitMax.Load() != 10 {
		t.Fatalf("rrLoss=%d‰ rrJitter=%dms", q.rrLossMax.Load(), q.rrJitMax.Load())
	}
}

// 一行日志要带齐 AC1 列出的字段：带宽估计、实际码率、延迟、丢包率、重传和关键帧请求、查看端帧率和每帧延迟、卡顿。
func TestFormatRemoteQualityFields(t *testing.T) {
	h := hostQualitySample{
		Sid: "ns-1", Net: "UDP P2P 直连", Local: "host:10.61.8.20", Remote: "srflx:203.0.113.5", Codec: "h265",
		Elapsed: 30 * time.Second, BWEKbps: 6000, Bytes: 22_500_000, Frames: 900, Nack: 12, Pli: 3, RRLossPm: 15, RRJitMs: 4, RttMs: 28,
	}
	v := viewerQualityReport{WindowMs: 30_000, Frames: 870, Dropped: 5, Freezes: 2, FreezeMs: 640, Nack: 12, Pli: 3, Packets: 19_800, Lost: 200, DecodeMs: 3.2, BufferMs: 85, RttMs: 31, Kbps: 5900}
	line := formatRemoteQuality(h, v, true)
	for _, want := range []string{
		"native-remote: quality sid=ns-1", `net="UDP P2P 直连"`, "local=host:10.61.8.20", "remote=srflx:203.0.113.5", "codec=h265",
		"bwe=6000kbps", "sent=6000kbps", "fps=30.0", "rrLoss=1.5%", "rrJitter=4ms", "nack=12", "pli=3", "rtt=28ms",
		"| viewer fps=29.0", "kbps=5900", "decode=3.2ms", "buffer=85ms", "loss=1.0%", "freeze=2/640ms", "drop=5", "rtt=31ms",
	} {
		if !strings.Contains(line, want) {
			t.Errorf("缺 %q：%s", want, line)
		}
	}
	// 旧版查看端不回传数据时，被控端照样记自己这一半，并写明没有查看端数据
	h.RttMs = -1
	if line := formatRemoteQuality(h, viewerQualityReport{}, false); !strings.HasSuffix(line, "rtt=- viewer=none") {
		t.Errorf("没有查看端数据时：%s", line)
	}
}
