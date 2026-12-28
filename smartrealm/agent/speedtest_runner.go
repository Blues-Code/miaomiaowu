package main

import (
	"context"
	"sync"
)

const (
	speedTrackGuard = "guard"
	speedTrackFast  = "fast"

	// delayTimeout marks a node whose latest probe failed; UI renders it as「超时」.
	delayTimeout = -1
)

// isKnownDelay reports whether a cached delay is worth showing (a real latency or a timeout mark).
func isKnownDelay(d int) bool { return d > 0 || d == delayTimeout }

// runTraySpeedtest probes every node concurrently and streams each result into the tray state as
// soon as it completes, so the panel can show a per-node spinner and fill results in one by one.
// It returns ok=false without probing when a speedtest on the same track is already running.
// Probes interrupted by ctx cancellation are not marked as timeouts.
func runTraySpeedtest(ctx context.Context, track string, nodes []string, concurrency int, probe func(node string) int) (map[string]int, bool) {
	gen, ok := beginTraySpeedtest(track, nodes)
	if !ok {
		return nil, false
	}
	defer endTraySpeedtest(track, gen)

	if concurrency <= 0 {
		concurrency = 6
	}
	results := make(map[string]int, len(nodes))
	var mu sync.Mutex
	var wg sync.WaitGroup
	sem := make(chan struct{}, concurrency)
	for _, node := range nodes {
		if node == "" {
			continue
		}
		wg.Add(1)
		go func(n string) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
			case <-ctx.Done():
				return
			}
			defer func() { <-sem }()
			d := probe(n)
			if ctx.Err() != nil {
				return
			}
			mu.Lock()
			results[n] = d
			mu.Unlock()
			markTrayNodeTested(track, gen, n, d)
		}(node)
	}
	wg.Wait()
	return results, true
}
