package familyapi

import (
	"context"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/family"
)

// While visitor mode is on every role shows the visitor page, which turns
// back when it ends; the health line still changes its key.
func TestVisitorModeTakesOverEveryScreen(t *testing.T) {
	now := time.Date(2026, 12, 11, 15, 0, 0, 0, time.Local)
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
	content := func(role, notice string) screenContent {
		t.Helper()
		c, err := h.content(ctx, now, role, notice, nil)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	before := map[string]string{}
	for _, role := range family.ScreenRoles {
		before[role] = content(role, "").key
	}

	password := "fixture-password"
	if _, err := store.SetVisitorWiFi(ctx, "家里的访客网络", &password); err != nil {
		t.Fatal(err)
	}
	for _, role := range family.ScreenRoles {
		if content(role, "").key != before[role] {
			t.Errorf("%s: saving the Wi-Fi changed the screen before visitor mode is on", role)
		}
	}
	if _, err := store.OpenVisitor(ctx, true); err != nil {
		t.Fatal(err)
	}
	page, _, _ := store.ScreenVisitor(ctx)
	end := now.Add(family.VisitorHours * time.Hour)
	for _, role := range family.ScreenRoles {
		c := content(role, "")
		if c.key != page.Key() || c.key == before[role] {
			t.Errorf("%s: key %s, want the visitor page's %s", role, c.key, page.Key())
		}
		if !c.turn.Equal(end) {
			t.Errorf("%s: turns at %v, want %v", role, c.turn, end)
		}
		if content(role, hostNotice).key == c.key {
			t.Errorf("%s: the health line leaves the visitor page's key as it is", role)
		}
	}

	if _, err := store.OpenVisitor(ctx, false); err != nil {
		t.Fatal(err)
	}
	for _, role := range family.ScreenRoles {
		if content(role, "").key != before[role] {
			t.Errorf("%s: not back after visitor mode was turned off", role)
		}
	}
}
