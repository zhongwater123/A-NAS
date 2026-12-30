package main

import (
	"context"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

// Deleting an account reaches the cloak's files even while the cloak is off,
// for what it kept when it was on.
func TestAccountDeletionForgetsTheCloak(t *testing.T) {
	var names []string
	for _, step := range accountDeletionSteps(Config{}, &accounts.Service{}, nil, nil, nil, nil, nil, nil, nil, nil, nil, nil) {
		names = append(names, step.Name)
	}
	if !slices.Contains(names, "cloak") {
		t.Fatalf("deletion steps %v have no cloak", names)
	}

	state := t.TempDir()
	mailbox := filepath.Join(state, "cloak", "mailboxes", "ava.json")
	if err := os.MkdirAll(filepath.Dir(mailbox), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(mailbox, []byte(`{"address":"ava@mail.test"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	_, remove, err := configuredCloak(context.Background(), Config{}, state, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	if err := remove(context.Background(), "ava"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(mailbox); !os.IsNotExist(err) {
		t.Fatalf("the mailbox of a deleted account is still kept: %v", err)
	}
}
