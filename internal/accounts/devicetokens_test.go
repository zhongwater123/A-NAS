package accounts_test

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accountid"
	"github.com/zhongwater123/A-NAS/internal/accounts"
)

func newDeviceTokenService(t *testing.T) (*accounts.Service, accounts.User, accounts.User) {
	t.Helper()
	store, err := accounts.OpenSQLite(filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	service := accounts.NewService(store, &lifecycleHost{}, accounts.Options{PasswordCost: cheapPasswords})
	admin, err := service.SetupAdministrator(context.Background(), "owner", "correct horse battery staple")
	if err != nil {
		t.Fatal(err)
	}
	member, err := service.CreateMember(context.Background(), admin, "alice", "another long passphrase")
	if err != nil {
		t.Fatal(err)
	}
	return service, admin, member
}

func TestDeviceTokensAreManagedByAdministratorsOnly(t *testing.T) {
	ctx := context.Background()
	service, admin, member := newDeviceTokenService(t)

	token, value, err := service.CreateDeviceToken(ctx, admin, "  客厅 ", 900)
	if err != nil {
		t.Fatalf("CreateDeviceToken() error = %v", err)
	}
	if !strings.HasPrefix(value, accountid.DeviceTokenPrefix) || !accountid.LooksLikeDeviceToken(value) {
		t.Fatalf("token value %q has no device token's shape", value)
	}
	if token.Name != "客厅" || token.PollSeconds != 900 || token.LastUsedAt != nil {
		t.Fatalf("token = %+v", token)
	}

	if _, _, err := service.CreateDeviceToken(ctx, member, "书房", 60); !errors.Is(err, accounts.ErrForbidden) {
		t.Fatalf("a member creates a device token: error = %v, want ErrForbidden", err)
	}
	if _, err := service.DeviceTokens(ctx, member); !errors.Is(err, accounts.ErrForbidden) {
		t.Fatalf("a member lists device tokens: error = %v, want ErrForbidden", err)
	}
	if err := service.RevokeDeviceToken(ctx, member, token.ID); !errors.Is(err, accounts.ErrForbidden) {
		t.Fatalf("a member revokes a device token: error = %v, want ErrForbidden", err)
	}

	list, err := service.DeviceTokens(ctx, admin)
	if err != nil || len(list) != 1 || list[0].ID != token.ID || list[0].Name != "客厅" {
		t.Fatalf("DeviceTokens() = %+v, %v", list, err)
	}

	renamed, err := service.RenameDeviceToken(ctx, admin, token.ID, "  书房 ")
	if err != nil {
		t.Fatalf("RenameDeviceToken() error = %v", err)
	}
	if renamed.Name != "书房" || renamed.ID != token.ID || renamed.PollSeconds != 900 {
		t.Fatalf("renamed = %+v", renamed)
	}
	if list, err := service.DeviceTokens(ctx, admin); err != nil || len(list) != 1 || list[0].Name != "书房" {
		t.Fatalf("after rename DeviceTokens() = %+v, %v", list, err)
	}
	if _, err := service.RenameDeviceToken(ctx, member, token.ID, "书房"); !errors.Is(err, accounts.ErrForbidden) {
		t.Fatalf("a member renames a device token: error = %v, want ErrForbidden", err)
	}
	if _, err := service.RenameDeviceToken(ctx, admin, token.ID, "   "); !errors.Is(err, accounts.ErrInvalidInput) {
		t.Fatalf("an empty name: error = %v, want ErrInvalidInput", err)
	}
	if _, err := service.RenameDeviceToken(ctx, admin, "device_missing", "书房"); !errors.Is(err, accounts.ErrDeviceTokenNotFound) {
		t.Fatalf("an unknown token: error = %v, want ErrDeviceTokenNotFound", err)
	}

	if err := service.RevokeDeviceToken(ctx, admin, token.ID); err != nil {
		t.Fatalf("RevokeDeviceToken() error = %v", err)
	}
	if list, err := service.DeviceTokens(ctx, admin); err != nil || len(list) != 0 {
		t.Fatalf("after revoke DeviceTokens() = %+v, %v", list, err)
	}
	if err := service.RevokeDeviceToken(ctx, admin, token.ID); !errors.Is(err, accounts.ErrDeviceTokenNotFound) {
		t.Fatalf("revoking twice: error = %v, want ErrDeviceTokenNotFound", err)
	}
}
