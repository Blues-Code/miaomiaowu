package main

import "time"

// Shared types for the built-in native remote desktop engine (macOS & Windows).

const (
	remoteCodecH264     uint8 = 1 // Annex-B H.264 NAL units (SPS/PPS + IDR on keyframes)
	remoteCodecJPEG     uint8 = 2 // Full-frame JPEG
	remoteCodecTileJPEG uint8 = 3 // Dirty-tile JPEG batch: [u16 x, u16 y, u16 w, u16 h, u32 len, jpeg]...
	remoteCodecH265     uint8 = 4 // Annex-B H.265/HEVC NAL units (VPS/SPS/PPS + IRAP on keyframes)
)

type nativeDisplay struct {
	ID          string   `json:"id"`
	Name        string   `json:"name"`
	Width       int      `json:"width"`
	Height      int      `json:"height"`
	PixelWidth  int      `json:"pixelWidth,omitempty"`
	PixelHeight int      `json:"pixelHeight,omitempty"`
	Scale       float64  `json:"scale"`
	RefreshHz   int      `json:"refreshHz"`
	RefreshRate int      `json:"refreshRate,omitempty"`
	IsPrimary   bool     `json:"isPrimary"`
	IsVirtual   bool     `json:"isVirtual"`
	X           int      `json:"x"`
	Y           int      `json:"y"`
	LogWidth    int      `json:"logWidth,omitempty"`
	LogHeight   int      `json:"logHeight,omitempty"`
	OrigWidth   int      `json:"origWidth,omitempty"`
	OrigHeight  int      `json:"origHeight,omitempty"`
	Modes       [][3]int `json:"modes,omitempty"`
}

type nativeDisplayMode struct {
	Width     int  `json:"width"`
	Height    int  `json:"height"`
	RefreshHz int  `json:"refreshHz"`
	HiDPI     bool `json:"hiDPI"`
}

type nativePermStatus struct {
	ScreenRecording bool
	Accessibility   bool
}

type nativeCaptureConfig struct {
	DisplayID string
	FPS       int
	MaxMbps   int
	Codec     string // "h265", "h264", or "jpeg"
	Quality   int    // 50..95 for JPEG
	MaxWidth  int
	MaxHeight int
}

type nativeFrame struct {
	Codec       uint8
	IsKey       bool
	Width       int
	Height      int
	TileCount   uint16
	TimestampUs uint64
	Data        []byte
}

type nativeAudioFrame struct {
	Data     []byte
	Duration time.Duration
}

type nativeMouseEvent struct {
	Kind   string  `json:"ev"`  // move | down | up
	NX     float64 `json:"nx"`  // normalized 0..1 within active display
	NY     float64 `json:"ny"`  // normalized 0..1 within active display
	Button int     `json:"btn"` // 0=left, 1=middle, 2=right
}

type nativeWheelEvent struct {
	NX float64 `json:"nx"`
	NY float64 `json:"ny"`
	DX float64 `json:"dx"`
	DY float64 `json:"dy"`
}

type nativeKeyEvent struct {
	Kind  string `json:"ev"` // down | up
	Code  string `json:"code"`
	Key   string `json:"key"`
	Shift bool   `json:"shift"`
	Ctrl  bool   `json:"ctrl"`
	Alt   bool   `json:"alt"`
	Meta  bool   `json:"meta"`
}

type nativeRemoteDriver interface {
	Platform() string
	SupportsH264() bool
	SupportsH265() bool
	CheckPermissions() nativePermStatus
	RequestPermission(kind string)
	ListDisplays() []nativeDisplay
	ListDisplayModes(displayID string) []nativeDisplayMode
	SetDisplayMode(displayID string, width, height, refreshHz int, hiDPI bool) error
	CreateVirtualDisplay(logW, logH, refreshHz int, hiDPI, mirror bool, origDispID string) (string, error)
	DestroyVirtualDisplay() error
	StartCapture(cfg nativeCaptureConfig, onFrame func(nativeFrame)) error
	UpdateCapture(cfg nativeCaptureConfig) error
	SetBitrateKbps(kbps int)
	ForceKeyFrame()
	StopCapture()
	StartAudio(onAudio func(nativeAudioFrame)) error
	StopAudio()
	InjectMouse(displayID string, ev nativeMouseEvent)
	InjectWheel(displayID string, ev nativeWheelEvent)
	InjectKey(ev nativeKeyEvent)
	InjectText(text string)
	ReleaseAllInputs()
	GetClipboard() string
	SetClipboard(text string)
	CanLockScreen() bool
	LockScreen() error
	SetHostMuted(muted bool) error
	RestoreHostMute() error
}
