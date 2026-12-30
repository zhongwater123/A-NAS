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
// the members' inboxes until background ends. The function it returns
// forgets a deleted account, by name, whether the cloak is on now or only
// kept files once.
func configuredCloak(background context.Context, config Config, stateDirectory string,
	logger *slog.Logger) (*cloakapi.API, func(context.Context, string) error, error) {
	dir := filepath.Join(stateDirectory, "cloak")
	if !config.CloakEnabled {
		return cloakapi.New(nil, logger), func(_ context.Context, username string) error {
			return cloak.RemoveAccountFiles(dir, username)
		}, nil
	}
	service, err := cloak.New(cloak.Options{Dir: dir, Logger: logger})
	if err != nil {
		return nil, nil, err
	}
	go service.Run(background, cloakPoll)
	return cloakapi.New(service, logger), func(_ context.Context, username string) error {
		return service.RemoveAccount(username)
	}, nil
}
