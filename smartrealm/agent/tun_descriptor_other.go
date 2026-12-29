//go:build !darwin

package main

// tunUsesDescriptor: only macOS has a launcher that hands the interface to the engine.
var tunUsesDescriptor = func() bool { return false }
