package files_test

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
)

func TestSambaKeeptreeDeletionsBecomeSeparateRestorableItems(t *testing.T) {
	ctx := context.Background()
	accountStore, err := accounts.OpenSQLite(filepath.Join(t.TempDir(), "accounts.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = accountStore.Close() })
	accountService := accounts.NewService(accountStore, acceptingCredentials{}, accounts.Options{PasswordCost: fixturePasswordCost})
	owner, err := accountService.SetupAdministrator(ctx, "owner", "correct horse battery staple")
	if err != nil {
		t.Fatal(err)
	}
	spaces, err := accountService.ListSpaces(ctx, owner)
	if err != nil {
		t.Fatal(err)
	}
	privateSpace := findPrivateSpace(t, spaces)
	catalog, err := files.OpenSQLite(filepath.Join(t.TempDir(), "files.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = catalog.Close() })
	volumeRoot := filepath.Join(t.TempDir(), "volume")
	service := files.NewLocalService(catalog, volumeRoot, accountService, files.Options{DisableCapacityReserve: true, AllowUnverifiedVolume: true})
	spaceRoot := filepath.Join(volumeRoot, "spaces", "private", "owner")

	docs, err := service.CreateDirectory(ctx, owner, privateSpace.ID, "", "docs")
	if err != nil {
		t.Fatal(err)
	}
	webFile, err := service.Upload(ctx, owner, privateSpace.ID, "", "web.txt", strings.NewReader("from web"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.Delete(ctx, owner, privateSpace.ID, webFile.ID); err != nil {
		t.Fatalf("Web Delete() error = %v", err)
	}
	// Samba recycle with keeptree mirrors docs/ inside the per-user trash.
	userTrash := filepath.Join(spaceRoot, ".a-nas-trash", "owner")
	if err := os.MkdirAll(filepath.Join(userTrash, "docs"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"first.txt", "second.txt"} {
		if err := os.WriteFile(filepath.Join(userTrash, "docs", name), []byte(name), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	items, err := service.ListTrash(ctx, owner)
	if err != nil {
		t.Fatalf("ListTrash() error = %v", err)
	}
	var names []string
	var second files.TrashItem
	for _, item := range items {
		names = append(names, item.Name)
		if item.Name == "second.txt" {
			second = item
		}
	}
	slices.Sort(names)
	if want := []string{"first.txt", "second.txt", "web.txt"}; !slices.Equal(names, want) {
		t.Fatalf("trash items = %v, want %v", names, want)
	}
	if again, err := service.ListTrash(ctx, owner); err != nil || len(again) != 3 {
		t.Fatalf("second import produced %d items (err %v), want 3", len(again), err)
	}

	restored, err := service.Restore(ctx, owner, second.ID, "", "", files.ConflictAsk)
	if err != nil {
		t.Fatalf("Restore() error = %v", err)
	}
	if restored.ParentID != docs.ID {
		t.Fatalf("restored parent = %q, want the original docs folder %q", restored.ParentID, docs.ID)
	}
	if info, err := os.Stat(userTrash); err != nil || !info.IsDir() {
		t.Fatalf("restoring removed the per-user trash directory: %v", err)
	}
}

// A purge or a restore that stopped before its rows leaves an item whose file
// is gone, and Samba gives its path to the next file of that name and folder.
func TestAnItemWithoutItsFileDoesNotPurgeTheNextFileAtItsPath(t *testing.T) {
	f := newRaceFixture(t)
	recycled := filepath.Join(f.root, ".a-nas-trash", "owner", "报告.txt")
	if err := os.MkdirAll(filepath.Dir(recycled), 0o700); err != nil {
		t.Fatal(err)
	}
	recycle := func() {
		t.Helper()
		if err := os.Rename(filepath.Join(f.root, "报告.txt"), recycled); err != nil {
			t.Fatal(err)
		}
	}
	list := func(want int) []files.TrashItem {
		t.Helper()
		items, err := f.service.ListTrash(f.ctx, f.owner)
		if err != nil || len(items) != want {
			t.Fatalf("ListTrash() = %+v, %v; want %d items", items, err, want)
		}
		return items
	}
	expire := func() {
		t.Helper()
		if _, err := f.db.Exec("UPDATE trash SET deleted_at = '2000-01-01T00:00:00Z'"); err != nil {
			t.Fatal(err)
		}
	}
	f.upload("", "报告.txt", "old")
	recycle()
	list(1)
	next := f.upload("", "报告.txt", "new")
	if err := os.Remove(recycled); err != nil {
		t.Fatal(err)
	}
	expire()
	recycle()

	before := time.Now()
	item := list(1)[0]
	if content, err := os.ReadFile(recycled); err != nil || string(content) != "new" {
		t.Fatalf("the file deleted now = %q, %v; want it kept", content, err)
	}
	if item.EntryID != next.ID || item.PurgeAt.Before(before.Add(30*24*time.Hour)) {
		t.Fatalf("item = %+v; want %s kept for 30 days", item, next.ID)
	}
	// An item whose file is still there goes when its time is up.
	expire()
	list(0)
	if _, err := os.Stat(recycled); !os.IsNotExist(err) {
		t.Fatalf("expired file: %v", err)
	}
}
