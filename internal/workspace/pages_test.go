package workspace

import (
	"context"
	"errors"
	"strings"
	"testing"
)

// A damaged page is a failure to report, not a page someone deleted: its open
// tab says a page answered 404 was deleted.
func TestAPageThatLostItsLatestVersionIsNotTakenForADeletedOne(t *testing.T) {
	ctx := context.Background()
	store, err := Open(t.TempDir(), Options{Admits: func(string, int64) (bool, error) { return true, nil }})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	actor := Actor{AccountID: "user:owner", Name: "Owner"}
	page, err := store.CreatePage(ctx, actor, "synthetic.html", []byte("<p>v1"), Web, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.SaveVersion(ctx, actor, page.ID, 1, []byte("<p>v2"), Web, ""); err != nil {
		t.Fatal(err)
	}
	_, key, err := store.PageWithHistory(ctx, page.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.db.ExecContext(ctx, "UPDATE pages SET latest_version = 1 WHERE id = ?", page.ID); err != nil {
		t.Fatal(err)
	}
	for _, known := range []string{"", key} {
		if _, _, err := store.PageWithHistory(ctx, page.ID, known); err == nil || errors.Is(err, ErrNotFound) {
			t.Fatalf("stale latest pointer hid a newer version: %v", err)
		}
	}
	if _, err := store.db.ExecContext(ctx, "UPDATE pages SET latest_version = 2 WHERE id = ?", page.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := store.db.ExecContext(ctx, "DELETE FROM versions WHERE page_id = ? AND version = 2", page.ID); err != nil {
		t.Fatal(err)
	}
	for name, known := range map[string]string{"first read": "", "poll": key} {
		_, _, err := store.PageWithHistory(ctx, page.ID, known)
		if err == nil || errors.Is(err, ErrNotFound) || !strings.Contains(err.Error(), "lost its latest version") {
			t.Errorf("%s of a damaged page: %v", name, err)
		}
	}
	// The versions it still has open as before; one it never had is not found.
	if source, _, err := store.Content(ctx, page.ID, 1); err != nil || string(source) != "<p>v1" {
		t.Errorf("v1 of a damaged page = %q, %v", source, err)
	}
	if _, _, err := store.Content(ctx, page.ID, 9); !errors.Is(err, ErrNotFound) {
		t.Errorf("a version the page never had: %v", err)
	}
	if err := store.DeletePage(ctx, actor, page.ID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.PageWithHistory(ctx, page.ID, key); !errors.Is(err, ErrNotFound) {
		t.Errorf("a damaged page in the trash: %v", err)
	}
}
