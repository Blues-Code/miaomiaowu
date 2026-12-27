//go:build windows

package main

import (
	"testing"
	"unsafe"
)

// Compile-time + runtime ABI verification for Windows amd64 COM structs.
func TestWindowsCOMStructABIs(t *testing.T) {
	if got := unsafe.Sizeof(winGUID{}); got != 16 {
		t.Fatalf("winGUID size = %d, want 16", got)
	}
	if got := unsafe.Sizeof(winWAVEFORMATEXTENSIBLE{}); got != 40 {
		t.Fatalf("winWAVEFORMATEXTENSIBLE size = %d, want 40 (mmreg.h #pragma pack(1))", got)
	}
	if got := unsafe.Offsetof(winWAVEFORMATEXTENSIBLE{}.SubFormat); got != 24 {
		t.Fatalf("winWAVEFORMATEXTENSIBLE.SubFormat offset = %d, want 24", got)
	}
	if got := unsafe.Sizeof(winVARIANT{}); got != 24 {
		t.Fatalf("winVARIANT size = %d, want 24 on amd64", got)
	}
	if got := unsafe.Sizeof(mftOutputDataBuffer{}); got != 32 {
		t.Fatalf("mftOutputDataBuffer size = %d, want 32 on amd64", got)
	}
	if got := unsafe.Sizeof(dxgiOutduplFrameInfo{}); got != 48 {
		t.Fatalf("dxgiOutduplFrameInfo size = %d, want 48 on amd64", got)
	}
	if got := unsafe.Sizeof(winWindowPlacement{}); got != 44 {
		t.Fatalf("winWindowPlacement size = %d, want 44 on amd64", got)
	}
	if got := unsafe.Sizeof(winAudioClientActivationParams{}); got != 12 {
		t.Fatalf("winAudioClientActivationParams size = %d, want 12", got)
	}
	if got := unsafe.Sizeof(winPROPVARIANTBlob{}); got != 24 {
		t.Fatalf("winPROPVARIANTBlob size = %d, want 24 on amd64", got)
	}
	if got := unsafe.Offsetof(winPROPVARIANTBlob{}.PBlobData); got != 16 {
		t.Fatalf("winPROPVARIANTBlob.PBlobData offset = %d, want 16 on amd64", got)
	}
}
