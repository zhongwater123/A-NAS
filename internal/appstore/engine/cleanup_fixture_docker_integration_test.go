//go:build dockerintegration

package engine

import (
	"context"
	"net/netip"
)

// CleanupIntegrationDocker permits the networks of the local test daemon, which
// uses Docker's built-in pools, without changing the shared daemon's
// configuration; actual network creation, observation and removal still use
// Docker and Compose. It is exported for the tagged tests in engine_test.
type CleanupIntegrationDocker struct{ DockerInspector }

func (CleanupIntegrationDocker) AddressPools(context.Context) ([]netip.Prefix, error) {
	return []netip.Prefix{netip.MustParsePrefix("0.0.0.0/0")}, nil
}
