//go:build darwin || windows

package main

import "testing"

func TestComputeTrayStatusMode(t *testing.T) {
	cases := []struct {
		name string
		st   trayState
		want int
	}{
		{
			name: "standby when nothing running",
			st:   trayState{},
			want: 0,
		},
		{
			name: "blue when only mesh running",
			st:   trayState{Mesh: trayMeshState{Running: true}},
			want: 1,
		},
		{
			name: "green when proxy online",
			st:   trayState{Online: true},
			want: 2,
		},
		{
			name: "green when both proxy and mesh online",
			st:   trayState{Online: true, Mesh: trayMeshState{Running: true}},
			want: 2,
		},
		{
			name: "red alert overrides all when actively controlled",
			st: trayState{
				Online: true,
				Mesh:   trayMeshState{Running: true},
				Remote: remoteAssistStatus{Running: true, ActiveSessions: 1},
			},
			want: 3,
		},
		{
			name: "remote running without active viewer does not trigger red",
			st: trayState{
				Mesh:   trayMeshState{Running: true},
				Remote: remoteAssistStatus{Running: true, ActiveSessions: 0},
			},
			want: 1,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := computeTrayStatusMode(tc.st); got != tc.want {
				t.Fatalf("computeTrayStatusMode() = %d, want %d", got, tc.want)
			}
		})
	}
}
