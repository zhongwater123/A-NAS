package familyapi

import (
	"context"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/family"
)

// From seven to nine a screen shows the morning page and is told to ask
// again at nine, when the board takes over.
func TestScreensShowTheMorningPageUntilNine(t *testing.T) {
	now := time.Date(2026, 11, 30, 8, 50, 0, 0, time.Local)
	store, err := family.Open(t.TempDir(), family.Options{
		Now:      func() time.Time { return now },
		Accounts: func(context.Context) (map[string]family.Account, error) { return map[string]family.Account{}, nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	h := New(store, nil, nil).(*handler)
	ctx := context.Background()

	morning, err := h.content(ctx, now, family.RoleTodo, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if want := time.Date(2026, 11, 30, 9, 0, 0, 0, time.Local); !morning.turn.Equal(want) {
		t.Fatalf("the morning page turns at %v, want %v", morning.turn, want)
	}
	page := family.Morning(family.TodoBoard(nil, store.Today()), family.Yesterday{}, store.Today())
	if morning.key != page.Key() {
		t.Fatalf("morning key %s, want the page's %s", morning.key, page.Key())
	}
	now = time.Date(2026, 11, 30, 9, 0, 0, 0, time.Local)
	board, err := h.content(ctx, now, family.RoleTodo, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if board.key != family.TodoBoard(nil, store.Today()).Key() || !board.turn.IsZero() {
		t.Fatalf("at nine: key %s, turn %v", board.key, board.turn)
	}
}
