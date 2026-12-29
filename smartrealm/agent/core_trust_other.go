//go:build !darwin

package main

import (
	"context"
	"os/exec"
)

func privilegedCorePaths() []string { return nil }

func wipePrivilegedEngineHome() {}

func (m *CoreManager) coreCommand(bool) (*exec.Cmd, error) {
	return exec.Command(m.binaryPath(), "-d", m.coreDir(), "-f", m.configYAMLPath()), nil
}

func (m *CoreManager) ensureCoreTUNPrivilege(context.Context, bool) error {
	return ensureTUNPrivilege(m.binaryPath())
}
