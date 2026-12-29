package main

import (
	"os"
	"time"
)

type competingTarget struct {
	pid  int
	name string
}

// competingProcOps abstracts the OS so the escalation order can be tested without real processes.
type competingProcOps struct {
	alive   func(competingTarget) bool // still running AND still classified as the same competing proxy
	quitApp func(pid int) bool         // ask a GUI app to quit normally (restores its own proxy/TUN settings)
	term    func(pid int) error
	kill    func(pid int) error
	sleep   func(time.Duration)
}

// stopCompetingProcs escalates quit -> terminate -> kill. Identity is re-checked before every signal, so a
// PID reused in between is never hit. It returns the targets that are still alive at the end.
func stopCompetingProcs(targets []competingTarget, ops competingProcOps) []competingTarget {
	survivors := func(list []competingTarget) []competingTarget {
		var out []competingTarget
		for _, t := range list {
			if ops.alive(t) {
				out = append(out, t)
			}
		}
		return out
	}
	waitGone := func(list []competingTarget, max time.Duration) []competingTarget {
		const step = 250 * time.Millisecond
		for waited := time.Duration(0); len(list) > 0 && waited < max; waited += step {
			ops.sleep(step)
			list = survivors(list)
		}
		return list
	}

	left := survivors(targets)
	asked := false
	for _, t := range left {
		asked = ops.quitApp(t.pid) || asked
	}
	if asked {
		left = waitGone(left, 3*time.Second)
	}
	for _, t := range left {
		_ = ops.term(t.pid)
	}
	left = waitGone(left, 1500*time.Millisecond)
	for _, t := range left {
		_ = ops.kill(t.pid)
	}
	return waitGone(left, 500*time.Millisecond)
}

func killPID(pid int) error {
	proc, err := os.FindProcess(pid)
	if err != nil {
		return err
	}
	return proc.Kill()
}
