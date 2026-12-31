package main

import (
	"os"
	"testing"

	"golang.org/x/sys/windows"
)

func TestPublishedTransferIsVisible(t *testing.T) {
	dir := t.TempDir()
	f, err := os.CreateTemp(dir, ".sr-upload-*.tmp")
	if err != nil {
		t.Fatal(err)
	}
	if err = f.Close(); err != nil {
		t.Fatal(err)
	}
	if err = setRemoteTempHidden(f.Name(), true); err != nil {
		t.Fatal(err)
	}
	final, _, err := commitUploadedTempFile(f.Name(), dir, "visible.txt")
	if err != nil {
		t.Fatal(err)
	}
	p, err := windows.UTF16PtrFromString(final)
	if err != nil {
		t.Fatal(err)
	}
	attrs, err := windows.GetFileAttributes(p)
	if err != nil || attrs&windows.FILE_ATTRIBUTE_HIDDEN != 0 {
		t.Fatalf("published file attributes: %x, %v", attrs, err)
	}
}
