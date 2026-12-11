//go:build linux

package storeservice

import "time"

// SetShutdownGrace shortens the grace for a test that waits it out, and
// returns what puts it back.
func SetShutdownGrace(grace time.Duration) (restore func()) {
	before := shutdownGrace
	shutdownGrace = grace
	return func() { shutdownGrace = before }
}
