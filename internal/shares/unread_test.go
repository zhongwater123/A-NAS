package shares

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// The share window marks list rows by the same rule as the counts; its test
// (web/src/shares/unread.test.ts) reads the same cases.
func TestUnreadMatchesTheShareWindow(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("testdata", "unread.json"))
	if err != nil {
		t.Fatal(err)
	}
	var sample struct {
		Cases []struct {
			Name   string `json:"name"`
			UserID string `json:"userId"`
			Unread bool   `json:"unread"`
			Share  Share  `json:"share"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &sample); err != nil {
		t.Fatal(err)
	}
	if len(sample.Cases) == 0 {
		t.Fatal("testdata/unread.json has no cases")
	}
	for _, c := range sample.Cases {
		if got := unread(c.Share, c.UserID, time.Now()); got != c.Unread {
			t.Errorf("%s: unread is %v, want %v", c.Name, got, c.Unread)
		}
	}
}

func TestUnreadCountsTheSharesWithNewsForEachMember(t *testing.T) {
	s, clock := setup(t, &testBackend{})
	ctx := context.Background()
	v := publish(t, s)
	want := func(u User, received, sent int) {
		t.Helper()
		got, err := s.Unread(ctx, u)
		if err != nil {
			t.Fatal(err)
		}
		if got != (UnreadCounts{Received: received, Sent: sent}) {
			t.Fatalf("%s has %+v, want %d received and %d sent", u.ID, got, received, sent)
		}
	}
	want(bob, 1, 0)
	want(sender, 0, 0)
	// Opened, the share still has the sender's note to read.
	if _, err := s.Get(ctx, bob, v.ID, true); err != nil {
		t.Fatal(err)
	}
	want(bob, 1, 0)
	if err := s.MarkRead(ctx, bob, v.ID, bob.ID, 1); err != nil {
		t.Fatal(err)
	}
	want(bob, 0, 0)
	// A reply is news for the sender, not for the one who wrote it.
	if _, err := s.SendMessage(ctx, bob, v.ID, bob.ID, "reply-1", "好的"); err != nil {
		t.Fatal(err)
	}
	want(bob, 0, 0)
	want(sender, 0, 1)
	// A share that ran out before it was opened is no longer news.
	if err := s.MarkRead(ctx, carol, v.ID, carol.ID, 1); err != nil {
		t.Fatal(err)
	}
	want(carol, 1, 0)
	clock.Advance(8 * 24 * time.Hour)
	want(carol, 0, 0)
	want(sender, 0, 1)
}
