package main

import (
	"context"
	"log/slog"
	"path/filepath"
	"time"

	"github.com/zhongwater123/A-NAS/internal/cloak"
	"github.com/zhongwater123/A-NAS/internal/cloakapi"
)

// cloakPoll is how often members' inboxes are read for brokers' replies.
const cloakPoll = 10 * time.Minute

// configuredCloak returns the cloak (docs/architecture/cloak.md). While
// ANAS_CLOAK_ENABLED is off it has no service: its web operations answer
// cloak_unavailable, as the contract says, and the assistants get no cloak.
// Its profiles, ledgers and evidence stay in the state directory; it reads
// the members' inboxes until background ends.
func configuredCloak(background context.Context, config Config, stateDirectory string, logger *slog.Logger) (*cloakapi.API, error) {
	if !config.CloakEnabled {
		return cloakapi.New(nil, logger), nil
	}
	service, err := cloak.New(cloak.Options{Dir: filepath.Join(stateDirectory, "cloak"), Logger: logger})
	if err != nil {
		return nil, err
	}
	go service.Run(background, cloakPoll)
	return cloakapi.New(service, logger), nil
}
