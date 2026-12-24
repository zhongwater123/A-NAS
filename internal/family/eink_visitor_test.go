package family

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestVisitorModeNeedsAWiFiAndEndsByItself(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	if state := must(f.store.VisitorState(ctx)); state.SSID != "" || state.Until != nil {
		t.Fatalf("before anything is saved: %+v", state)
	}
	if _, err := f.store.OpenVisitor(ctx, true); !errors.Is(err, ErrInvalid) {
		t.Fatalf("turned on without a Wi-Fi: err = %v", err)
	}
	if _, err := f.store.OpenVisitor(ctx, false); err != nil {
		t.Fatalf("turning off what was never on: %v", err)
	}
	password := "fixture-password"
	saved := must(f.store.SetVisitorWiFi(ctx, "家里的访客网络", &password))
	if saved.SSID != "家里的访客网络" || !saved.PasswordConfigured || saved.Until != nil {
		t.Fatalf("saved %+v", saved)
	}
	if _, on := must2(f.store.ScreenVisitor(ctx)); on {
		t.Fatal("on before anyone turned it on")
	}

	opened := must(f.store.OpenVisitor(ctx, true))
	want := f.now.Add(VisitorHours * time.Hour)
	if opened.Until == nil || !opened.Until.Equal(want) {
		t.Fatalf("opened until %v, want %v", opened.Until, want)
	}
	page, on := must2(f.store.ScreenVisitor(ctx))
	if !on || page.SSID != "家里的访客网络" || page.Password != password || !page.Until.Equal(want) {
		t.Fatalf("page %+v, on %v", page, on)
	}

	// Keeping the password while renaming the network changes the page.
	renamed := must(f.store.SetVisitorWiFi(ctx, "访客", nil))
	if renamed.SSID != "访客" || !renamed.PasswordConfigured || renamed.Until == nil {
		t.Fatalf("renamed %+v", renamed)
	}
	if next, _ := must2(f.store.ScreenVisitor(ctx)); next.Password != password || next.Key() == page.Key() {
		t.Fatalf("after renaming: %+v", next)
	}

	// A new password alone changes the page too, though the key is not
	// made from it.
	renamedPage, _ := must2(f.store.ScreenVisitor(ctx))
	newPassword := "fixture-password-2"
	must(f.store.SetVisitorWiFi(ctx, "访客", &newPassword))
	if next, _ := must2(f.store.ScreenVisitor(ctx)); next.Password != newPassword || next.Key() == renamedPage.Key() {
		t.Fatalf("after a new password: %+v", next)
	}
	if a, b := (VisitorPage{SSID: "访客", Password: "one-password", Saved: 3}), (VisitorPage{SSID: "访客", Password: "another-password", Saved: 3}); a.Key() != b.Key() {
		t.Fatal("the key depends on the password")
	}

	f.now = want
	if _, on := must2(f.store.ScreenVisitor(ctx)); on {
		t.Fatal("still on when its time is up")
	}
	if state := must(f.store.VisitorState(ctx)); state.Until != nil {
		t.Fatalf("settings still show it on: %+v", state)
	}

	must(f.store.OpenVisitor(ctx, true))
	if closed := must(f.store.OpenVisitor(ctx, false)); closed.Until != nil {
		t.Fatalf("turned off: %+v", closed)
	}
	if _, on := must2(f.store.ScreenVisitor(ctx)); on {
		t.Fatal("on after it was turned off")
	}
}

func TestVisitorWiFiIsChecked(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	text := func(s string) *string { return &s }
	for _, bad := range []struct{ ssid, password string }{
		{"", "fixture-password"},
		{"   ", "fixture-password"},
		{"一二三四五六七八九十一", "fixture-password"}, // 33 bytes
		{"访客\n网络", "fixture-password"},
		{"访客", "short"},
		{"访客", "密码密码密码密码"},
		{"访客", string(make([]byte, 64))},
	} {
		if _, err := f.store.SetVisitorWiFi(ctx, bad.ssid, text(bad.password)); !errors.Is(err, ErrInvalid) {
			t.Errorf("%q / %q: err = %v", bad.ssid, bad.password, err)
		}
	}
	if open := must(f.store.SetVisitorWiFi(ctx, "访客", text(""))); open.PasswordConfigured {
		t.Fatalf("an open network: %+v", open)
	}
}

func TestVisitorQRCode(t *testing.T) {
	for _, test := range []struct {
		page VisitorPage
		want string
	}{
		{VisitorPage{SSID: "访客", Password: "fixture-password"}, "WIFI:T:WPA;S:访客;P:fixture-password;;"},
		{VisitorPage{SSID: "访客"}, "WIFI:T:nopass;S:访客;;"},
		{VisitorPage{SSID: `a;b,c:d"e\f`, Password: `p;a,s:s"w\d`}, `WIFI:T:WPA;S:a\;b\,c\:d\"e\\f;P:p\;a\,s\:s\"w\\d;;`},
	} {
		if got := test.page.QR(); got != test.want {
			t.Errorf("QR() = %q, want %q", got, test.want)
		}
	}
}

func must2[T, U any](t T, u U, err error) (T, U) {
	if err != nil {
		panic(err)
	}
	return t, u
}

// The end is read back on the NAS clock: the screens print its hour and the
// firmware wakes at it without a timezone (Codex on #1094).
func TestVisitorEndIsOnTheNASClock(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	shanghai := time.FixedZone("UTC+8", 8*60*60)
	f.now = time.Date(2026, 10, 29, 15, 0, 0, 0, shanghai)
	must(f.store.SetVisitorWiFi(ctx, "访客", nil))
	opened := must(f.store.OpenVisitor(ctx, true))
	page, on := must2(f.store.ScreenVisitor(ctx))
	if !on || page.Until.Location() != shanghai || page.Until.Format("15:04") != "19:00" {
		t.Fatalf("page ends %v, want 19:00 in UTC+8", page.Until)
	}
	if opened.Until == nil || opened.Until.Location() != shanghai {
		t.Fatalf("settings show the end as %v", opened.Until)
	}
}
