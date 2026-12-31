package main

/*
#cgo LDFLAGS: -framework Carbon
*/
import "C"

//export srRegisterEmergencyResult
func srRegisterEmergencyResult(ok C.int) { emergencyKeyReady.Store(ok != 0) }

//export srRemoteEmergency
func srRemoteEmergency() {
	if g := emergencyGuard.Load(); g != nil {
		go g.emergency()
	}
}
