//go:build !darwin

package main

import "context"

func privilegedCorePath() string { return "" }

func (m *CoreManager) coreLaunchPath(bool) string { return m.binaryPath() }

func (m *CoreManager) ensureCoreTUNPrivilege(context.Context) error {
	return ensureTUNPrivilege(m.binaryPath())
}
