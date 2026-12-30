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

// TestAFullAnswerKeepsWhatTheScreenSaidItShows: the screen has not drawn
// what it is told to draw until it fetched the picture, which may still
// fail, so the NAS keeps the key the screen reported until it reports
// another.
func TestAFullAnswerKeepsWhatTheScreenSaidItShows(t *testing.T) {
	ctx := context.Background()
	at := time.Date(2026, 12, 3, 10, 0, 0, 0, time.Local)
	store, err := family.Open(t.TempDir(), family.Options{
		Now: func() time.Time { return at },
		Accounts: func(context.Context) (map[string]family.Account, error) {
			return map[string]family.Account{"u-1": {ID: "u-1", Username: "owner"}}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	paired, token, err := store.AddScreen(ctx, family.Actor{AccountID: "u-1", Username: "owner"}, "客厅")
	if err != nil {
		t.Fatal(err)
	}
	handler := New(store, nil, nil)
	ask := func(shown string) deviceAnswer {
		t.Helper()
		request := httptest.NewRequest(http.MethodGet, NextPath+"?shown="+shown, nil)
		request.Header.Set(serviceproxy.DeviceTokenHeader, token)
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request)
		var answer deviceAnswer
		if recorder.Code != http.StatusOK || json.Unmarshal(recorder.Body.Bytes(), &answer) != nil {
			t.Fatalf("next?shown=%s = %d %s", shown, recorder.Code, recorder.Body.String())
		}
		return answer
	}
	stored := func() string {
		t.Helper()
		screens, err := store.Screens(ctx)
		if err != nil || len(screens) != 1 || screens[0].ID != paired.ID {
			t.Fatalf("screens = %+v, %v", screens, err)
		}
		return screens[0].Shown
	}

	// Just switched on, it shows nothing the NAS knows and is told to draw.
	first := ask("")
	if first.Action != eink.ActionFull {
		t.Fatalf("first answer = %+v", first)
	}
	if got := stored(); got != "" {
		t.Errorf("before the picture was fetched, the screen is kept as showing %q", got)
	}
	// It drew it and says so.
	if again := ask(first.Key); again.Action != eink.ActionNone {
		t.Fatalf("drawn, yet the answer is %+v", again)
	}
	if got := stored(); got != first.Key {
		t.Errorf("after it said it shows %q, the screen is kept as showing %q", first.Key, got)
	}
	// It shows an older picture and is told to draw this one.
	older := "0123456789abcdef:bw"
	if redraw := ask(older); redraw.Action != eink.ActionFull || redraw.Key != first.Key {
		t.Fatalf("an older picture, yet the answer is %+v", redraw)
	}
	if got := stored(); got != older {
		t.Errorf("before the picture was fetched, the screen is kept as showing %q, want %q", got, older)
	}
}
