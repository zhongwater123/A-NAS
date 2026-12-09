package shares

import (
	"context"
	"fmt"
	"slices"
	"testing"
	"time"
)

func TestIncrementalReadsKeepTheNextVisibleItemsInOrder(t *testing.T) {
	store := &Store{records: map[string]*record{
		"a": {
			Share:   Share{ID: "a", Sender: sender, Status: "expired", Recipients: []Recipient{{UserID: bob.ID}, {UserID: carol.ID}}},
			Threads: map[string][]Message{bob.ID: {{ID: 1}, {ID: 5}, {ID: 9}, {ID: 10}}},
			Events: []event{
				{To: bob.ID, Notification: Notification{ID: 1}},
				{To: carol.ID, Notification: Notification{ID: 3}},
				{To: bob.ID, Notification: Notification{ID: 6}},
				{To: bob.ID, Notification: Notification{ID: 9}},
				{To: bob.ID, Notification: Notification{ID: 13}},
			},
		},
		"b": {
			Share: Share{ID: "b", Sender: sender, Status: "expired", Recipients: []Recipient{{UserID: bob.ID}}},
			Events: []event{
				{To: bob.ID, Notification: Notification{ID: 2}},
				{To: bob.ID, Notification: Notification{ID: 5}},
				{To: bob.ID, Notification: Notification{ID: 8}},
			},
		},
	}, options: Options{Active: func(context.Context, string) (bool, error) { return true, nil }}}
	checkMessages := func(after int64, want []int64) {
		t.Helper()
		items, err := store.Messages(t.Context(), bob, "a", bob.ID, after, 2)
		var got []int64
		for _, item := range items {
			got = append(got, item.ID)
		}
		if err != nil || items == nil || !slices.Equal(got, want) {
			t.Fatalf("messages after %d = %v, %v; want %v", after, got, err, want)
		}
	}
	checkMessages(0, []int64{1, 5})
	checkMessages(5, []int64{9, 10})
	checkMessages(8, []int64{9, 10})
	checkMessages(10, nil)
	checkNotifications := func(user User, after int64, want []int64) {
		t.Helper()
		items, err := store.Notifications(t.Context(), user, after, 2)
		var got []int64
		for _, item := range items {
			got = append(got, item.ID)
		}
		if err != nil || items == nil || !slices.Equal(got, want) {
			t.Fatalf("notifications for %s after %d = %v, %v; want %v", user.ID, after, got, err, want)
		}
	}
	checkNotifications(bob, 0, []int64{1, 2})
	checkNotifications(bob, 2, []int64{5, 6})
	checkNotifications(bob, 6, []int64{8, 9})
	checkNotifications(bob, 9, []int64{13})
	checkNotifications(bob, 13, nil)
	checkNotifications(carol, 0, []int64{3})
}

func TestNotificationPagesMatchChronologicalReference(t *testing.T) {
	now := time.Date(2026, 12, 9, 0, 0, 0, 0, time.UTC)
	store := &Store{records: map[string]*record{}, options: Options{
		Now:    func() time.Time { return now },
		Active: func(context.Context, string) (bool, error) { return true, nil },
	}}
	records := make([]*record, 53)
	for i := range records {
		id := fmt.Sprintf("history-%d", i)
		records[i] = &record{Share: Share{ID: id}}
		store.records[id] = records[i]
	}
	byUser := map[string][]Notification{}
	for i := range 2300 {
		r := records[(i*17+i/9)%len(records)]
		user := bob
		if i%3 == 0 {
			user = carol
		}
		store.event(r, user.ID, user.ID, "message", int64(i+1))
		byUser[user.ID] = append(byUser[user.ID], r.Events[len(r.Events)-1].Notification)
	}
	for _, user := range []User{bob, carol} {
		for _, after := range []int64{0, 1, 43, 1011, 2295, 2300, 2301} {
			for _, limit := range []int{1, 17, 100, 0} {
				maxItems := limit
				if maxItems == 0 {
					maxItems = 100
				}
				var want []Notification
				for _, notice := range byUser[user.ID] {
					if notice.ID > after && len(want) < maxItems {
						want = append(want, notice)
					}
				}
				got, err := store.Notifications(t.Context(), user, after, limit)
				if err != nil || got == nil || !slices.Equal(got, want) {
					t.Fatalf("user %s after %d limit %d: got %v, %v; want %v", user.ID, after, limit, got, err, want)
				}
			}
		}
	}
}

func BenchmarkShareIncrementalReads(b *testing.B) {
	ctx := b.Context()
	r := &record{Share: Share{ID: "thread", Sender: sender, Status: "expired", Recipients: []Recipient{{UserID: bob.ID}}},
		Threads: map[string][]Message{bob.ID: make([]Message, 50000)}}
	records := map[string]*record{r.Share.ID: r}
	for i := range r.Threads[bob.ID] {
		r.Threads[bob.ID][i] = Message{ID: int64(i + 1), Text: "synthetic message"}
	}
	const shares, perShare = 125, 400
	for i := range shares {
		id := fmt.Sprintf("share-%d", i)
		notices := make([]event, perShare)
		for j := range notices {
			to := bob.ID
			if j%4 == 0 {
				to = carol.ID
			}
			notices[j] = event{To: to, Notification: Notification{ID: int64(j*shares + i + 1), ShareID: id}}
		}
		records[id] = &record{Events: notices}
	}
	s := &Store{records: records, options: Options{Active: func(context.Context, string) (bool, error) { return true, nil }}}
	for _, after := range []int64{0, 49950} {
		b.Run(fmt.Sprintf("messages-after-%d", after), func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				items, err := s.Messages(ctx, bob, r.Share.ID, bob.ID, after, 25)
				if err != nil || len(items) != 25 {
					b.Fatalf("messages = %d, %v", len(items), err)
				}
			}
		})
		b.Run(fmt.Sprintf("notices-after-%d", after), func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				items, err := s.Notifications(ctx, bob, after, 25)
				if err != nil || len(items) != 25 {
					b.Fatalf("notifications = %d, %v", len(items), err)
				}
			}
		})
	}
}
