package main

import "embed"

//go:embed all:tunlauncher_dist/arm64
var tunLauncherFS embed.FS
