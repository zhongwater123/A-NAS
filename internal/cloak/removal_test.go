package cloak

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// Deleting an account forgets what the cloak kept for it: its profile and the
// minor it alone looks after, their ledgers and evidence, its mailbox, how far
// its inbox was read and its cards. Another member's profile stays, and a
// minor with a second guardian stays with that guardian.
func TestRemoveAccountForgetsItsFiles(t *testing.T) {
	ctx := context.Background()
	fake := newFakeMail(t)
	s, _ := newTestService(t, fake.transport())
	ava := saveSelf(t, s, "ava", "Ava Sample", "TX")
	ben := saveSelf(t, s, "ben", "Ben Sample", "TX")
	for _, name := range []string{"Cleo Sample", "Dora Sample"} {
		confirm(t, s, "ava", ToolSaveProfile, map[string]any{"who": "child", "name": name, "state": "TX"}, nil)
	}
	cleo, _ := s.profileFor("ava", "Cleo Sample")
	dora, _ := s.profileFor("ava", "Dora Sample")
	dora.Guardians = append(dora.Guardians, "ben")
	if err := s.saveProfile(dora); err != nil {
		t.Fatal(err)
	}
	for account, address := range map[string]string{"ava": "ava@mail.test", "ben": "ben@mail.test"} {
		if _, err := s.SetMailbox(account, fake.mailbox(address, "")); err != nil {
			t.Fatal(err)
		}
	}
	confirm(t, s, "ava", ToolSendLetters, map[string]any{"profile": cleo.ID, "brokers": []string{"truthfinder"}}, nil)
	confirm(t, s, "ava", ToolSendLetters, map[string]any{"profile": dora.ID, "brokers": []string{"truthfinder"}}, nil)
	confirm(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"truthfinder"}}, nil)
	if err := s.PollMail(ctx); err != nil {
		t.Fatal(err)
	}
	raw := mustJSON(t, map[string]any{"profile": "self", "brokers": []string{"whitepages"}})
	card, err := s.Prepare(ctx, "ava", ToolSendLetters, raw)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Decide("ava", card.ID, Approve); err != nil {
		t.Fatal(err)
	}

	for _, account := range []string{"ava", "ben"} {
		if err := os.MkdirAll(filepath.Dir(s.noticesPath(account)), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(s.noticesPath(account), []byte(`{"seen":["mailbox"]}`), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	gone := []string{s.profilePath(ava.ID), s.profilePath(cleo.ID), filepath.Join(s.dir, "ledger", cleo.ID),
		filepath.Join(s.dir, "evidence", cleo.ID), s.mailboxPath("ava"), s.inboxStatePath("ava"), s.noticesPath("ava")}
	kept := []string{s.profilePath(ben.ID), s.profilePath(dora.ID), filepath.Join(s.dir, "ledger", ben.ID),
		filepath.Join(s.dir, "evidence", dora.ID), s.mailboxPath("ben"), s.inboxStatePath("ben"), s.noticesPath("ben")}
	for _, path := range append(slices.Clone(gone), kept...) {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("before the deletion: %v", err)
		}
	}
	for range 2 {
		if err := s.RemoveAccount("ava"); err != nil {
			t.Fatal(err)
		}
	}
	for _, path := range gone {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Errorf("%s is still there (%v)", path, err)
		}
	}
	for _, path := range kept {
		if _, err := os.Stat(path); err != nil {
			t.Errorf("%s went too: %v", path, err)
		}
	}
	if left, _ := s.profiles("ava"); len(left) != 0 {
		t.Errorf("ava still sees %d profiles", len(left))
	}
	if p, err := s.profileFor("ben", dora.ID); err != nil || !slices.Equal(p.Guardians, []string{"ben"}) {
		t.Errorf("Dora did not stay with Ben: %+v, %v", p, err)
	}
	if result := s.Apply(ctx, "ava", ToolSendLetters, raw, nil); !strings.HasPrefix(result, "没有执行") {
		t.Errorf("ava's card still applies: %s", result)
	}
	if err := RemoveAccountFiles(t.TempDir(), "nobody"); err != nil {
		t.Errorf("a cloak that never knew the account: %v", err)
	}
}
