//go:build !darwin && !windows

package main

import (
	"context"
	"os/exec"
)

func privilegedCorePaths() []string { return nil }

func wipePrivilegedEngineHome() {}

func (m *CoreManager) ensureProtectedEngine(context.Context) error { return nil }

func (m *CoreManager) enginePath() string { return m.binaryPath() }

func (m *CoreManager) engineHome() string { return m.coreDir() }

func (m *CoreManager) engineTool(ctx context.Context, engine string, args ...string) *exec.Cmd {
	return exec.CommandContext(ctx, engine, args...)
}

func (m *CoreManager) coreUpdateBlocked(bool) string { return "" }

func (m *CoreManager) coreCommand(bool) (*exec.Cmd, error) {
	return exec.Command(m.binaryPath(), "-d", m.coreDir(), "-f", m.configYAMLPath()), nil
}

func (m *CoreManager) ensureCoreTUNPrivilege(context.Context, bool) error {
	return ensureTUNPrivilege(m.binaryPath())
}
