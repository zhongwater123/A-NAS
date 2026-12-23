package familyapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/eink"
	"github.com/zhongwater123/A-NAS/internal/family"
	"github.com/zhongwater123/A-NAS/internal/serviceproxy"
)

// A screen turns back at the time the visitor page says, also at night, when
// nothing else redraws it: opened in the evening, turned off by hand, or
// with a picture that failed to arrive the first time.
func TestVisitorModeEndsInTheNightToo(t *testing.T) {
	for _, test := range []struct {
		name   string
		opened time.Time
		off    time.Duration // turned off by hand this long after; 0 for never
		want   time.Time
	}{
		{"15:00", time.Date(2026, 12, 11, 15, 0, 0, 0, time.Local), 0, time.Date(2026, 12, 11, 19, 0, 0, 0, time.Local)},
		{"17:50", time.Date(2026, 12, 11, 17, 50, 0, 0, time.Local), 0, time.Date(2026, 12, 11, 21, 50, 0, 0, time.Local)},
		{"18:00", time.Date(2026, 12, 11, 18, 0, 0, 0, time.Local), 0, time.Date(2026, 12, 11, 22, 0, 0, 0, time.Local)},
		{"18:30", time.Date(2026, 12, 11, 18, 30, 0, 0, time.Local), 0, time.Date(2026, 12, 11, 22, 30, 0, 0, time.Local)},
		{"20:00", time.Date(2026, 12, 11, 20, 0, 0, 0, time.Local), 0, time.Date(2026, 12, 12, 0, 0, 0, 0, time.Local)},
		{"20:00 and off at 23:00", time.Date(2026, 12, 11, 20, 0, 0, 0, time.Local), 3 * time.Hour, time.Date(2026, 12, 12, 0, 0, 0, 0, time.Local)},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx := context.Background()
			now := test.opened.Add(-time.Minute)
			store, err := family.Open(t.TempDir(), family.Options{
				Now: func() time.Time { return now },
				Accounts: func(context.Context) (map[string]family.Account, error) {
					return map[string]family.Account{"u-1": {ID: "u-1", Username: "owner"}}, nil
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = store.Close() })
			_, token, err := store.AddScreen(ctx, family.Actor{AccountID: "u-1", Username: "owner"}, "客厅")
			if err != nil {
				t.Fatal(err)
			}
			password := "fixture-password"
			if _, err := store.SetVisitorWiFi(ctx, "访客", &password); err != nil {
				t.Fatal(err)
			}
			handler := New(store, nil, nil)
			ask := func(shown string) (deviceAnswer, time.Time) {
				t.Helper()
				request := httptest.NewRequest(http.MethodGet, NextPath+"?shown="+shown, nil)
				request.Header.Set(serviceproxy.DeviceTokenHeader, token)
				recorder := httptest.NewRecorder()
				handler.ServeHTTP(recorder, request)
				var answer deviceAnswer
				if recorder.Code != http.StatusOK || json.Unmarshal(recorder.Body.Bytes(), &answer) != nil {
					t.Fatalf("next = %d %s", recorder.Code, recorder.Body.String())
				}
				next, err := time.ParseInLocation(deviceTime, answer.NextAt, time.Local)
				if err != nil || !next.After(now) {
					t.Fatalf("at %v the screen is told to ask at %q, %v", now, answer.NextAt, err)
				}
				return answer, next
			}
			board, _ := ask("")
			now = test.opened
			if _, err := store.OpenVisitor(ctx, true); err != nil {
				t.Fatal(err)
			}
			visitor, next := ask(board.Key)
			if visitor.Action != eink.ActionFull || visitor.Key == board.Key {
				t.Fatalf("opened, yet the answer is %+v", visitor)
			}
			shown, off := visitor.Key, test.opened.Add(test.off)
			failed := false
			for range 60 {
				if test.off > 0 && !next.Before(off) {
					now = off
					if _, err := store.OpenVisitor(ctx, false); err != nil {
						t.Fatal(err)
					}
				}
				now = next
				var answer deviceAnswer
				answer, next = ask(shown)
				if answer.Action != eink.ActionFull {
					continue
				}
				if !failed {
					if !now.Equal(test.want) {
						t.Fatalf("turned back at %v, want %v", now, test.want)
					}
					// The picture does not arrive: the screen still shows the
					// guests' Wi-Fi when it asks again.
					failed = true
					continue
				}
				if late := now.Sub(test.want); late > eink.DayPoll {
					t.Fatalf("a picture that failed is drawn %v later", late)
				}
				shown = answer.Key
				now = next
				if again, _ := ask(shown); again.Action != eink.ActionNone {
					t.Fatalf("turned back, yet the answer is %+v", again)
				}
				return
			}
			t.Fatal("the screen never turned back")
		})
	}
}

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
