package main

import "time"

// 远程桌面编码器的起步码率与关键帧间隔策略，Windows（Media Foundation）和 macOS（VideoToolbox）共用。
//
// 起步码率：原来编码器一开始就按用户上限（默认 24~28 Mbps）出流，而 GCC 起步估计只有 6~12 Mbps，
// 头几秒编码器持续超发，线路缓冲被灌满后丢包、触发 PLI、再出关键帧，形成卡顿循环。现在编码器和
// GCC 都从 remoteStartMbpsCap 起步，之后完全跟随 GCC 的带宽估计上调，上限仍是用户设定的 MaxMbps。
//
// 关键帧间隔：原来每 2 秒一个周期关键帧，关键帧体积是普通帧的 10~30 倍，每 2 秒一次突发。
// 丢包恢复本来就走「接收端 PLI/FIR → 主机按需出关键帧」，周期关键帧只是兜底（例如 PLI 自己也丢了），
// 所以放宽到 remoteKeyFrameIntervalSec 秒一次。
const (
	// remoteStartMbpsCap 编码器与 GCC 的起步码率上限（Mbps）。
	remoteStartMbpsCap = 6
	// remoteKeyFrameIntervalSec 周期兜底关键帧间隔（秒）；其余关键帧只在接收端请求时产生。
	remoteKeyFrameIntervalSec = 10
	// remoteNoFeedbackMbpsCap 观看端不支持 TWCC 时的固定码率上限（Mbps）。没有带宽反馈就无法自动上调，
	// 停在起步码率会一直模糊，按用户上限硬发又没有任何降速手段，因此取折中值。
	remoteNoFeedbackMbpsCap = 12
	// remoteRTCGrace 采集启动后等待 WebRTC 建连的时长，期间保持起步码率。
	remoteRTCGrace = 5 * time.Second
	// remoteAdaptDebounce 两次下发编码码率的最短间隔，避免编码器被频繁重配。
	remoteAdaptDebounce = 600 * time.Millisecond
)

// remoteInitialPeerKbps 返回新 WebRTC 会话的初始码率：有 TWCC 时从起步码率开始由 GCC 上调，
// 没有时直接使用固定上限。
func remoteInitialPeerKbps(maxMbps int, hasFeedback bool) int {
	if hasFeedback {
		return remoteStartBitrateKbps(maxMbps)
	}
	if maxMbps <= 0 || maxMbps > remoteNoFeedbackMbpsCap {
		maxMbps = remoteNoFeedbackMbpsCap
	}
	return maxMbps * 1000
}

// remoteStartBitrateKbps 返回编码器起步码率：用户上限与 remoteStartMbpsCap 取小。
// maxMbps <= 0 表示未设置，由调用方先填默认上限，这里兜底按起步上限处理。
func remoteStartBitrateKbps(maxMbps int) int {
	if maxMbps <= 0 || maxMbps > remoteStartMbpsCap {
		maxMbps = remoteStartMbpsCap
	}
	return maxMbps * 1000
}

// remoteCappedBitrateKbps 用户中途调整码率上限时使用：保留当前自适应码率，只在超过新上限时压下来。
// 不能直接设成新上限，否则每次改设置都会让编码器瞬间跳到满码率，重演起步超发的问题；
// 调高上限后由 GCC 的估计逐步把码率带上去。current <= 0 表示还没有自适应码率，按起步码率处理。
func remoteCappedBitrateKbps(current, maxMbps int) int {
	if current <= 0 {
		return remoteStartBitrateKbps(maxMbps)
	}
	if maxMbps > 0 && current > maxMbps*1000 {
		return maxMbps * 1000
	}
	return current
}

// remoteGOPFrames 按帧率换算周期关键帧间隔（帧数）；fps 非法时按 60 帧处理。
func remoteGOPFrames(fps int) int {
	if fps <= 0 {
		fps = 60
	}
	return fps * remoteKeyFrameIntervalSec
}

const (
	// remoteTailQuickWaitMs 单次变化（打字、点按钮）后很快就补帧，否则那一下要等很久才显示。
	remoteTailQuickWaitMs uint32 = 8
	// remoteTailMotionWaitMs 连续变化时等满一个画面间隔再判断是否停下。没接显示器的 Windows 桌面只有约 33 帧
	// （间隔约 30ms），等得更短会在两帧之间插进重复画面，白占编码器和带宽。
	remoteTailMotionWaitMs uint32 = 45
	remoteTailMotionGap           = 60 * time.Millisecond
	remoteTailMaxFrames           = 3
)

// remoteTailWaitMs 编码器还压着画面时，等多久没有新画面才补帧。gap 是最近两次画面变化的间隔。
func remoteTailWaitMs(gap time.Duration) uint32 {
	if gap > 0 && gap < remoteTailMotionGap {
		return remoteTailMotionWaitMs
	}
	return remoteTailQuickWaitMs
}

// remoteTailFrames 静止后要补几帧：压着几帧补几帧，再多一帧兜底，封顶 remoteTailMaxFrames。
func remoteTailFrames(unsent int) int {
	if unsent <= 0 {
		return 0
	}
	return min(unsent+1, remoteTailMaxFrames)
}

const (
	// remoteMaxBitrateKbps 编码码率上限，与界面自定义码率的最大值一致。
	remoteMaxBitrateKbps = 50000
	// remoteRateRebuildGap 靠重建编码器改码率的最短间隔。重建会顿约 0.1 秒并多一个关键帧，不能太频繁。
	remoteRateRebuildGap = 4 * time.Second
)

// remoteRateRebuildDue 运行中改不动码率的编码器，只在目标与当前相差超过四分之一、且距上次重建够久时才重建。
func remoteRateRebuildDue(curKbps, targetKbps int, since time.Duration) bool {
	diff := targetKbps - curKbps
	if diff < 0 {
		diff = -diff
	}
	return since >= remoteRateRebuildGap && diff*4 > curKbps
}

const (
	// remoteCleanWindow 最近这么久没有收到过重传请求，才认为线路是干净的。
	remoteCleanWindow = 15 * time.Second
	// remoteCleanFloorKbps 线路干净时编码码率的下限，与起步码率一致。
	remoteCleanFloorKbps = remoteStartMbpsCap * 1000
	// remoteAdaptTick 周期性重新计算编码码率的间隔：下限是否生效随时间变化，而 GCC 估计稳定后不再回调。
	remoteAdaptTick = 2 * time.Second
)

// remoteEffectiveBWEKbps 在带宽估计之上加一道保护，返回交给编码器的码率。
//
// 为什么要有它：GCC 在发送端没发满时（屏幕内容静止、滚动停下后输出很少）把「接收到的码率」当成链路容量，
// 一次轻微的排队就能把估计压到下限 1.2 Mbps，之后又因为发得少而长时间升不回来，画面一直很糊。
// 实测局域网里没有丢包、延迟正常，估计却在 1.2 Mbps 停了半分钟以上。
// 所以：最近 remoteCleanWindow 内没有丢包迹象（重传请求）时，码率不低于 floor；一旦有丢包，立即完全听估计的。
// floor <= 0 表示不启用保护（旧行为）；估计本来就高于 floor 时原样返回。
func remoteEffectiveBWEKbps(raw, floor int, sinceLoss time.Duration) int {
	if floor <= 0 || raw >= floor || sinceLoss < remoteCleanWindow {
		return raw
	}
	return floor
}
