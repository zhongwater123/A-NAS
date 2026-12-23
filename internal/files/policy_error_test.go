package files

import (
	"context"
	"errors"
	"path/filepath"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

var errAccountsDown = errors.New("the accounts database cannot be read")

// unreadablePolicy is an account service whose database fails every read.
type unreadablePolicy struct{}

func (unreadablePolicy) ListSpaces(context.Context, accounts.User) ([]accounts.Space, error) {
	return nil, errAccountsDown
}

func (unreadablePolicy) CanAccessSpace(context.Context, accounts.User, string, bool) (bool, error) {
	return false, errAccountsDown
}

// A failed account lookup is not a refusal: the caller hears the failure, and
// a web client shows that the service is unavailable rather than that the
// member may not open their own space.
func TestAFailedAccountLookupIsNotForbidden(t *testing.T) {
	store, err := OpenSQLite(filepath.Join(t.TempDir(), "files.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	service := NewLocalService(store, t.TempDir(), unreadablePolicy{}, Options{AllowUnverifiedVolume: true})
	ctx := context.Background()
	alice := accounts.User{ID: "alice", Username: "alice", Status: accounts.UserStatusActive}
	for name, call := range map[string]func() error{
		"List": func() error {
			_, err := service.List(ctx, alice, "space:alice", "")
			return err
		},
		"Folders": func() error {
			_, err := service.Folders(ctx, alice, "space:alice", "")
			return err
		},
		"ListTrash": func() error {
			_, err := service.ListTrash(ctx, alice)
			return err
		},
		"SnapshotSchedule": func() error {
			_, err := service.SnapshotSchedule(ctx, alice, "space:alice")
			return err
		},
	} {
		if err := call(); !errors.Is(err, errAccountsDown) {
			t.Errorf("%s() = %v, want the lookup's error", name, err)
		}
	}
}
