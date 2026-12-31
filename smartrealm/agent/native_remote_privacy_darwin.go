//go:build darwin

package main

/*
int sr_mac_privacy_show(void);
void sr_mac_privacy_hide(void);
*/
import "C"
import (
	"errors"
	"sync"
)

var privacyExit struct {
	sync.Mutex
	emergency func()
}

func remotePrivacySupported() bool { return remoteEmergencyShortcutAvailable() }

//export srMacPrivacyInterrupted
func srMacPrivacyInterrupted() {
	privacyExit.Lock()
	emergency := privacyExit.emergency
	privacyExit.Unlock()
	if emergency != nil {
		go emergency()
	}
}

func beginRemotePrivacy(emergency func()) (func(), error) {
	privacyExit.Lock()
	if privacyExit.emergency != nil {
		privacyExit.Unlock()
		return nil, errors.New("隐私遮罩已在使用")
	}
	privacyExit.emergency = emergency
	privacyExit.Unlock()
	restore := func() {
		privacyExit.Lock()
		privacyExit.emergency = nil
		privacyExit.Unlock()
		C.sr_mac_privacy_hide()
	}
	if C.sr_mac_privacy_show() == 0 {
		restore()
		return nil, errors.New("无法覆盖全部显示器")
	}
	return restore, nil
}
