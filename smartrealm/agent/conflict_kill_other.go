//go:build !darwin && !windows

package main

func quitGUIApp(int) bool { return false }
