package photos

import (
	"bytes"
	"errors"
	"io"
	"testing"
	"time"
)

// Stop the expiry pass between selecting its candidates and deleting them.
// Restore and Trash can both commit in this gap, even with commitMu held.
func TestPurgeSkipsANewTrashPeriod(t *testing.T) {
	ctx := t.Context()
	s := idleService(t)
	now := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	s.now = func() time.Time { return now }
	p := Principal{UserID: "user:alice", Username: "alice"}
	data := syntheticPNG(t, 1)
	asset, err := s.Import(ctx, p, ImportRequest{LibraryID: s.sharedLibraryID, Name: "first.png", Content: bytes.NewReader(data)})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Trash(ctx, p, asset.ID); err != nil {
		t.Fatal(err)
	}
	now = now.Add(DefaultTrashRetention)
	s.commitMu.Lock()
	defer s.commitMu.Unlock()
	expired, err := s.queryAssets(ctx, s.db, "WHERE a.purge_after <= ?", formatTime(now))
	if err != nil || len(expired) != 1 {
		t.Fatalf("expired candidates = %+v, %v", expired, err)
	}
	if _, err := s.Restore(ctx, p, asset.ID); err != nil {
		t.Fatal(err)
	}
	again, err := s.Trash(ctx, p, asset.ID)
	if err != nil || again.Trash == nil || !again.Trash.PurgeAfter.After(now) {
		t.Fatalf("second trash = %+v, %v", again, err)
	}
	if n, err := s.purge(ctx, "system", "photo.purged.retention", expired); err != nil || n != 0 {
		t.Fatalf("old expiry pass purged %d, %v; want 0", n, err)
	}
	if n, err := s.purge(ctx, p.UserID, confirmedPurge, expired); !errors.Is(err, ErrTrashChanged) || n != 0 {
		t.Fatalf("stale user confirmation purged %d, %v; want a conflict", n, err)
	}
	if _, err := s.Restore(ctx, p, asset.ID); err != nil {
		t.Fatal(err)
	}
	content, err := s.Open(ctx, p, asset.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = content.Reader.Close() }()
	if got, err := io.ReadAll(content.Reader); err != nil || !bytes.Equal(got, data) {
		t.Fatalf("original after restore: %d bytes, %v", len(got), err)
	}
}
