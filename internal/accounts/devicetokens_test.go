package accounts_test

import (
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
)

// A screen is another device than the family's browsers behind the same
// address (a second router's NAT, one IPv6 /64): its refused tokens and their
// sign-ins count apart, so neither makes the other wait, and a screen whose
// token is right does not wipe the address's failed sign-ins.
func TestDeviceTokensCountApartFromSignIns(t *testing.T) {
	now := time.Date(2026, time.December, 3, 12, 0, 0, 0, time.UTC)
	service, _ := newSignInService(t, func() time.Time { return now })

	// A removed screen left on keeps asking.
	screen := fromLAN("192.0.2.30")
	for range 25 {
		service.DeviceTokenRefused(screen)
	}
	if service.DeviceTokenWait(screen) <= 0 {
		t.Fatal("a screen refused 25 times does not wait")
	}
	if _, err := service.Authenticate(screen, "alice", signInPassword); err != nil {
		t.Fatalf("sign-in from the screen's address: %v", err)
	}

	// Someone behind another address mistypes, cycling names, until they wait.
	family := fromLAN("192.0.2.31")
	for i := range 20 {
		if _, err := service.Authenticate(family, fmt.Sprintf("nobody%d", i), "wrong"); !errors.Is(err, accounts.ErrInvalidCredentials) {
			t.Fatalf("attempt %d: %v", i, err)
		}
	}
	if _, err := service.Authenticate(family, "alice", signInPassword); !errors.Is(err, accounts.ErrSignInThrottled) {
		t.Fatalf("sign-in after 20 failures: %v, want throttled", err)
	}
	if wait := service.DeviceTokenWait(family); wait != 0 {
		t.Fatalf("a screen at that address waits %v for the failed sign-ins", wait)
	}
	// A screen there whose token is right forgets only its own refusals.
	service.DeviceTokenAccepted(family)
	if _, err := service.Authenticate(family, "alice", signInPassword); !errors.Is(err, accounts.ErrSignInThrottled) {
		t.Fatalf("sign-in after an accepted device token: %v, want still throttled", err)
	}
}
