package shares

import (
	"context"
	"fmt"
	"testing"
	"time"
)

func BenchmarkUnreadHistory(b *testing.B) {
	for _, fixture := range []struct{ shares, entries int }{{10, 4}, {500, 40}, {2000, 80}} {
		b.Run(fmt.Sprintf("%dx%d", fixture.shares, fixture.entries), func(b *testing.B) {
			ctx := context.Background()
			now := time.Date(2026, 12, 9, 0, 0, 0, 0, time.UTC)
			expires, expired := now.Add(time.Hour), now.Add(-time.Hour)
			s := &Store{
				records: make(map[string]*record, fixture.shares),
				options: Options{
					Now: func() time.Time { return now },
					ActiveAccounts: func(context.Context) (map[string]bool, error) {
						return map[string]bool{sender.ID: true, bob.ID: true, carol.ID: true}, nil
					},
				},
			}
			entries := make([]Entry, fixture.entries)
			for i := range entries {
				entries[i] = Entry{ID: fmt.Sprintf("entry-%d", i)}
			}
			viewed := now.Add(-time.Minute)
			for i := range fixture.shares {
				id := fmt.Sprintf("share-%d", i)
				status, expiry := "expired", &expired
				if i%10 == 0 {
					status, expiry = "published", &expires
				}
				s.records[id] = &record{Share: Share{
					ID: id, Sender: sender, Status: status, ExpiresAt: expiry,
					Entries: entries, Recipients: []Recipient{
						{UserID: bob.ID},
						{UserID: carol.ID, ViewedAt: &viewed, LastMessage: 3},
					},
				}}
			}
			want := UnreadCounts{Received: fixture.shares / 10}
			b.ReportAllocs()
			for b.Loop() {
				counts, err := s.Unread(ctx, bob)
				if err != nil || counts != want {
					b.Fatalf("Unread got %+v, %v, want %+v", counts, err, want)
				}
			}
		})
	}
}
