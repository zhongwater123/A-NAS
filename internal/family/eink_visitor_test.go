package family

import (
	"strings"
	"testing"
	"time"
)

func TestVisitorModeShowsTheSavedWiFiForFourHours(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	// The screens print the end and wake at it on the NAS's own clock.
	f.now = time.Date(2026, 10, 29, 15, 0, 0, 0, time.FixedZone("NAS", 9*3600+1800))
	until := f.now.Add(4 * time.Hour)
	// expect checks what the settings answered and show, and the page on the
	// screens, which is none while visitor mode is off.
	expect := func(step string, answered, want Visitor, page VisitorPage) {
		t.Helper()
		wantEqual(t, step+", the answer", answered, want)
		wantEqual(t, step+", the settings", must(f.store.VisitorState(ctx)), want)
		got, on, err := f.store.ScreenVisitor(ctx)
		if err != nil || on != (want.Until != nil) || on && got != page {
			t.Fatalf("%s: the screens show %+v, on %v, %v", step, got, on, err)
		}
	}
	_, err := f.store.OpenVisitor(ctx, true)
	wantErr(t, err, ErrInvalid)
	expect("off before anything is saved", must(f.store.OpenVisitor(ctx, false)), Visitor{}, VisitorPage{})

	off := Visitor{SSID: "家里的访客网络", PasswordConfigured: true}
	expect("saved", must(f.store.SetVisitorWiFi(ctx, off.SSID, new("fixture-password"))), off, VisitorPage{})
	on := off
	on.Until = &until
	page := VisitorPage{SSID: off.SSID, Password: "fixture-password", Until: until, Saved: 1}
	expect("turned on", must(f.store.OpenVisitor(ctx, true)), on, page)
	on.SSID, page.SSID, page.Saved = "访客", "访客", 2
	expect("renamed, keeping the password", must(f.store.SetVisitorWiFi(ctx, "访客", nil)), on, page)
	page.Password, page.Saved = "fixture-password-2", 3
	expect("a new password", must(f.store.SetVisitorWiFi(ctx, "访客", new("fixture-password-2"))), on, page)
	for ssid, password := range map[string]string{"别的": "short", " ": "fixture-password"} {
		_, err = f.store.SetVisitorWiFi(ctx, ssid, &password)
		wantErr(t, err, ErrInvalid)
		expect("a refused Wi-Fi", on, on, page)
	}

	f.now = until
	off.SSID = "访客"
	expect("its time is up", off, off, VisitorPage{})
	must(f.store.OpenVisitor(ctx, true))
	expect("turned off", must(f.store.OpenVisitor(ctx, false)), off, VisitorPage{})
	expect("an open network", must(f.store.SetVisitorWiFi(ctx, "访客", new(""))), Visitor{SSID: "访客"}, VisitorPage{})
}

// The key follows what the page shows, but the password only through the
// times the Wi-Fi was saved: it is logged, and a password's hash can be
// guessed back.
func TestVisitorPageKey(t *testing.T) {
	seven := time.Date(2026, 10, 29, 19, 0, 0, 0, time.UTC)
	page := VisitorPage{SSID: "访客", Password: "one-password", Until: seven, Saved: 3}
	for name, tc := range map[string]struct {
		other VisitorPage
		same  bool
	}{
		"another password": {VisitorPage{SSID: "访客", Password: "another-password", Until: seven, Saved: 3}, true},
		"saved again":      {VisitorPage{SSID: "访客", Password: "one-password", Until: seven, Saved: 4}, false},
		"another name":     {VisitorPage{SSID: "客人", Password: "one-password", Until: seven, Saved: 3}, false},
		"another end":      {VisitorPage{SSID: "访客", Password: "one-password", Until: seven.Add(time.Minute), Saved: 3}, false},
	} {
		if got := tc.other.Key() == page.Key(); got != tc.same {
			t.Errorf("%s: the same key %v, want %v", name, got, tc.same)
		}
	}
}

func TestVisitorWiFiIsChecked(t *testing.T) {
	for _, tc := range []struct {
		ssid, password string
		valid          bool
	}{
		{"访客", "", true},
		{"一二三四五六七八九十ab", "8 chars.", true},
		{"访客", strings.Repeat("p", 63), true},
		{"", "fixture-password", false},
		{"   ", "fixture-password", false},
		{"一二三四五六七八九十abc", "fixture-password", false}, // 33 bytes
		{"访客\n网络", "fixture-password", false},
		{"访客", "7 chars", false},
		{"访客", strings.Repeat("p", 64), false},
		{"访客", "密码密码密码", false},
		{"访客", "a tab\tin it", false},
	} {
		if got := validVisitorWiFi(tc.ssid, tc.password); got != tc.valid {
			t.Errorf("%q / %q: valid %v, want %v", tc.ssid, tc.password, got, tc.valid)
		}
	}
}

func TestVisitorQRCode(t *testing.T) {
	for want, page := range map[string]VisitorPage{
		"WIFI:T:WPA;S:访客;P:fixture-password;;":               {SSID: "访客", Password: "fixture-password"},
		"WIFI:T:nopass;S:访客;;":                               {SSID: "访客"},
		`WIFI:T:WPA;S:a\;b\,c\:d\"e\\f;P:p\;a\,s\:s\"w\\d;;`: {SSID: `a;b,c:d"e\f`, Password: `p;a,s:s"w\d`},
	} {
		if got := page.QR(); got != want {
			t.Errorf("QR() = %q, want %q", got, want)
		}
	}
}
