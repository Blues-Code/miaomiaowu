//go:build !windows

package main

import (
	"os"
	"path/filepath"
)

func remoteKnownDirs(home string) (desktop, downloads string) {
	if cand := filepath.Join(home, "Desktop"); cand != "" {
		if st, err := os.Stat(cand); err == nil && st.IsDir() {
			if resolved, rerr := filepath.EvalSymlinks(cand); rerr == nil && resolved != "" {
				desktop = filepath.Clean(resolved)
			} else {
				desktop = filepath.Clean(cand)
			}
		}
	}
	if cand := filepath.Join(home, "Downloads"); cand != "" {
		if st, err := os.Stat(cand); err == nil && st.IsDir() {
			if resolved, rerr := filepath.EvalSymlinks(cand); rerr == nil && resolved != "" {
				downloads = filepath.Clean(resolved)
			} else {
				downloads = filepath.Clean(cand)
			}
		}
	}
	return desktop, downloads
}

func setRemoteTempHidden(_ string, _ bool) error { return nil }
