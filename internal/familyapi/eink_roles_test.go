package familyapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/family"
	"github.com/zhongwater123/A-NAS/internal/serviceproxy"
)

// Each role draws its own picture with its own key; the line about the
// NAS's health changes the key of any of them.
func TestScreensShowWhatTheirRoleSays(t *testing.T) {
	now := time.Date(2026, 11, 30, 10, 0, 0, 0, time.Local)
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

	todo, door, baby, memory := content(family.RoleTodo, ""), content(family.RoleDoor, ""), content(family.RoleBaby, ""), content(family.RoleMemory, "")
	if todo.key != family.TodoBoard(nil, store.Today()).Key() || door.key != family.DoorBoard(nil, store.Today(), now).Key() {
		t.Fatalf("keys: todo %s, door %s", todo.key, door.key)
	}
	if page, _ := store.ScreenBaby(ctx); baby.key != page.Key() {
		t.Fatalf("baby key %s, want %s", baby.key, page.Key())
	}
	if page, _ := store.ScreenMemory(ctx); memory.key != page.Key() {
		t.Fatalf("memory key %s, want %s", memory.key, page.Key())
	}
	keys := map[string]bool{todo.key: true, door.key: true, baby.key: true, memory.key: true}
	if len(keys) != 4 {
		t.Fatal("two roles share a key")
	}
	// An empty door board turns at five; the others have no turn by day.
	if want := time.Date(2026, 11, 30, 17, 0, 0, 0, time.Local); !door.turn.Equal(want) || !todo.turn.IsZero() || !baby.turn.IsZero() || !memory.turn.IsZero() {
		t.Fatalf("turns: door %v, todo %v, baby %v", door.turn, todo.turn, baby.turn)
	}
	for _, role := range family.ScreenRoles {
		if content(role, hostNotice).key == content(role, "").key {
			t.Errorf("%s: the health line leaves the key as it is", role)
		}
	}
}

// Only the Product Service's header makes the notice.
func TestNoticeComesFromTheProductService(t *testing.T) {
	request := httptest.NewRequest(http.MethodGet, NextPath, nil)
	if notice(request) != "" {
		t.Fatal("a notice without the header")
	}
	request.Header.Set(serviceproxy.HostAttentionHeader, "1")
	if notice(request) != hostNotice {
		t.Fatal("no notice with the header")
	}
}
