//go:build !darwin && !windows

package main

import "errors"

type stubRemoteDriver struct{}

func newNativeRemoteDriver() nativeRemoteDriver { return &stubRemoteDriver{} }

func (d *stubRemoteDriver) Platform() string                         { return "linux" }
func (d *stubRemoteDriver) SupportsH264() bool                       { return false }
func (d *stubRemoteDriver) SupportsH265() bool                       { return false }
func (d *stubRemoteDriver) CheckPermissions() nativePermStatus       { return nativePermStatus{} }
func (d *stubRemoteDriver) RequestPermission(string)                 {}
func (d *stubRemoteDriver) ListDisplays() []nativeDisplay            { return nil }
func (d *stubRemoteDriver) ListDisplayModes(string) []nativeDisplayMode { return nil }
func (d *stubRemoteDriver) SetDisplayMode(string, int, int, int, bool) error {
	return errors.New("当前平台暂不支持原生远程被控")
}
func (d *stubRemoteDriver) CreateVirtualDisplay(int, int, int, bool, bool, string) (string, error) {
	return "", errors.New("当前平台暂不支持虚拟超级屏")
}
func (d *stubRemoteDriver) DestroyVirtualDisplay() error { return nil }
func (d *stubRemoteDriver) StartCapture(nativeCaptureConfig, func(nativeFrame)) error {
	return errors.New("当前平台暂不支持原生远程被控")
}
func (d *stubRemoteDriver) UpdateCapture(nativeCaptureConfig) error  { return nil }
func (d *stubRemoteDriver) SetBitrateKbps(int)                       {}
func (d *stubRemoteDriver) ForceKeyFrame()                           {}
func (d *stubRemoteDriver) StopCapture()                             {}
func (d *stubRemoteDriver) StartAudio(func(nativeAudioFrame)) error  { return nil }
func (d *stubRemoteDriver) StopAudio()                               {}
func (d *stubRemoteDriver) InjectMouse(string, nativeMouseEvent)    {}
func (d *stubRemoteDriver) InjectWheel(string, nativeWheelEvent)    {}
func (d *stubRemoteDriver) InjectKey(nativeKeyEvent)                {}
func (d *stubRemoteDriver) InjectText(string)                       {}
func (d *stubRemoteDriver) ReleaseAllInputs()                       {}
func readLocalSystemClipboard() string     { return "" }
func writeLocalSystemClipboard(string)     {}
func (d *stubRemoteDriver) GetClipboard() string                    { return "" }
func (d *stubRemoteDriver) SetClipboard(string)                     {}
func (d *stubRemoteDriver) CanLockScreen() bool { return false }

func (d *stubRemoteDriver) LockScreen() error                       { return errors.New("当前平台暂不支持远程锁屏") }
func (d *stubRemoteDriver) SetHostMuted(bool) error                 { return errors.New("当前平台暂不支持远端静音") }
func (d *stubRemoteDriver) RestoreHostMute() error                  { return nil }
