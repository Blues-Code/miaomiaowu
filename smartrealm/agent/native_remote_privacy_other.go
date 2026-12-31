//go:build !darwin

package main

import "errors"

// 当前 Windows 后端有 DXGI、GDI 两条采集通路，尚不能保证遮罩在两者中均可排除。
func remotePrivacySupported() bool { return false }
func beginRemotePrivacy(func()) (func(), error) {
	return nil, errors.New("当前系统不支持隐私遮罩")
}
