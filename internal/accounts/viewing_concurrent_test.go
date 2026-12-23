package accounts_test

import (
	"context"
	"errors"
	"path/filepath"
	"sync"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

// countingViewings counts the grants the Host Agent is asked to apply, from
// any number of requests at once.
type countingViewings struct {
	identityRecorder
	mu      sync.Mutex
	granted int
}

func (r *countingViewings) GrantViewing(context.Context, accounts.ViewingRequest) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.granted++
	return nil
}

func (r *countingViewings) RevokeViewing(context.Context, string) error { return nil }

// A double click, or two tabs, submit the same viewing at once. Only one
// grant is made: the owner is told once, and ending the viewing ends it.
func TestSubmittingAViewingTwiceAtOnceMakesOneGrant(t *testing.T) {
	for name, start := range map[string]func(*accounts.Service, accounts.User, string) error{
		"space": func(service *accounts.Service, admin accounts.User, owner string) error {
			_, err := service.StartViewing(context.Background(), admin, owner, "correct horse battery staple", "recover a file")
			return err
		},
		"library": func(service *accounts.Service, admin accounts.User, owner string) error {
			_, err := service.StartLibraryViewing(context.Background(), admin, owner, "correct horse battery staple", "recover a photo")
			return err
		},
	} {
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			store, err := accounts.OpenSQLite(filepath.Join(t.TempDir(), "control.db"))
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = store.Close() })
			provisioner := &countingViewings{}
			service := accounts.NewService(store, provisioner, accounts.Options{PasswordCost: cheapPasswords})
			admin, err := service.SetupAdministrator(ctx, "owner", "correct horse battery staple")
			if err != nil {
				t.Fatal(err)
			}
			alice, err := service.CreateMember(ctx, admin, "alice", "alice password for testing")
			if err != nil {
				t.Fatal(err)
			}

			const attempts = 8
			results := make(chan error, attempts)
			begin := make(chan struct{})
			var wg sync.WaitGroup
			for range attempts {
				wg.Go(func() {
					<-begin
					results <- start(service, admin, alice.ID)
				})
			}
			close(begin)
			wg.Wait()
			close(results)
			made := 0
			for err := range results {
				switch {
				case err == nil:
					made++
				case !errors.Is(err, accounts.ErrViewingActive):
					t.Fatalf("a submission failed: %v", err)
				}
			}
			notifications, err := service.Notifications(ctx, alice)
			if err != nil {
				t.Fatal(err)
			}
			if made != 1 || len(notifications) != 1 {
				t.Fatalf("%d submissions at once made %d grants and %d notifications, want one of each", attempts, made, len(notifications))
			}
		})
	}
}
