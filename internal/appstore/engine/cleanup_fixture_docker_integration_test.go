//go:build dockerintegration

package engine

import (
	"context"
	"net/netip"
)

// CleanupIntegrationDocker shares the disposable composition's inspector with
// the external lifecycle-contract test. It exists only in the tagged tests.
type CleanupIntegrationDocker = cleanupIntegrationDocker

// The local test daemon uses Docker's built-in pools. Permit its allocation
// in this fixture without changing the shared daemon's configuration; actual
// network creation, observation and removal still use Docker and Compose.
type cleanupIntegrationDocker struct{ DockerInspector }

func (cleanupIntegrationDocker) AddressPools(context.Context) ([]netip.Prefix, error) {
	return []netip.Prefix{netip.MustParsePrefix("0.0.0.0/0")}, nil
}
