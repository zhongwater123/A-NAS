package shares

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestShareListPageDoesNotIgnoreAnOffPageReadFailure(t *testing.T) {
	now := time.Date(2026, 12, 9, 0, 0, 0, 0, time.UTC)
	expires := now.Add(time.Hour)
	other := User{ID: "older-sender"}
	accountReadFailed := errors.New("account directory unavailable")
	s := &Store{
		records: map[string]*record{
			"new": {Share: Share{ID: "new", Sender: sender, Status: "published", CreatedAt: now, ExpiresAt: &expires, Recipients: []Recipient{{UserID: bob.ID}}}},
			"old": {Share: Share{ID: "old", Sender: other, Status: "published", CreatedAt: now.Add(-time.Minute), ExpiresAt: &expires, Recipients: []Recipient{{UserID: bob.ID}}}},
		},
		options: Options{
			Now: func() time.Time { return now },
			Active: func(_ context.Context, id string) (bool, error) {
				if id == other.ID {
					return false, accountReadFailed
				}
				return true, nil
			},
		},
	}
	page, err := s.ListPage(t.Context(), bob, "received", 0, 1)
	if !errors.Is(err, accountReadFailed) || len(page.Items) != 0 || page.NextOffset != 0 {
		t.Fatalf("page = %+v, %v; want no partial response on directory error", page, err)
	}
}
