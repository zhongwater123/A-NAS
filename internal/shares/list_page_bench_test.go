package shares

import (
	"context"
	"fmt"
	"testing"
	"time"
)

func BenchmarkShareListPage(b *testing.B) {
	for _, fixture := range []struct{ shares, entries int }{{10, 4}, {500, 40}, {2000, 80}} {
		b.Run(fmt.Sprintf("%dx%d", fixture.shares, fixture.entries), func(b *testing.B) {
			ctx := b.Context()
			now := time.Date(2026, 12, 9, 0, 0, 0, 0, time.UTC)
			expires := now.Add(time.Hour)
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
			for i := range fixture.shares {
				id := fmt.Sprintf("share-%d", i)
				s.records[id] = &record{Share: Share{
					ID: id, Sender: sender, Status: "published", ExpiresAt: &expires,
					CreatedAt: now.Add(-time.Duration(i) * time.Minute), Entries: entries,
					Recipients: []Recipient{{UserID: bob.ID}, {UserID: carol.ID}},
				}}
			}
			for _, offset := range []int64{0, int64(fixture.shares / 2)} {
				b.Run(fmt.Sprintf("offset-%d", offset), func(b *testing.B) {
					b.ReportAllocs()
					for b.Loop() {
						page, err := s.ListPage(ctx, bob, "received", offset, 50)
						if err != nil || len(page.Items) != min(50, fixture.shares-int(offset)) {
							b.Fatalf("list offset %d: %d items, %v", offset, len(page.Items), err)
						}
					}
				})
			}
		})
	}
}
