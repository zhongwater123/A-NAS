package familyapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/eink"
	"github.com/zhongwater123/A-NAS/internal/family"
	"github.com/zhongwater123/A-NAS/internal/serviceproxy"
)

// TestAScreenIsNotRedrawnForWordsPastTheCut: a title too long for its row
// is cut short with “…”; changing only words past the cut leaves the
// picture as it is, so the screen is not told to redraw, while changing
// words it shows is. The key the screen is told and the key of the picture
// it fetches agree.
func TestAScreenIsNotRedrawnForWordsPastTheCut(t *testing.T) {
	if _, err := eink.LoadFonts(eink.FontDir); err != nil {
		if os.Getenv("ANAS_EINK_FONTS_REQUIRED") == "1" {
			t.Fatalf("%v (install fonts-noto-cjk)", err)
		}
		t.Skipf("%v (install fonts-noto-cjk to draw the screens)", err)
	}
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
	owner := family.Actor{AccountID: "u-1", Username: "owner"}
	_, token, err := store.AddScreen(ctx, owner, "客厅")
	if err != nil {
		t.Fatal(err)
	}
	// Ten characters, the most a title has, beside the longest deadline:
	// the last of them is past the cut.
	todo, err := store.AddTodo(ctx, owner, family.TodoFields{Title: "续签居住证带齐户口本", Due: "2025-12-03"})
	if err != nil {
		t.Fatal(err)
	}
	retitle := func(title string) {
		t.Helper()
		if todo, err = store.UpdateTodo(ctx, owner, todo.ID, family.TodoEdit{Title: title, Due: todo.Due, Version: todo.Version}); err != nil {
			t.Fatal(err)
		}
	}
	handler := New(store, nil, nil)
	get := func(path string) *httptest.ResponseRecorder {
		t.Helper()
		request := httptest.NewRequest(http.MethodGet, path, nil)
		request.Header.Set(serviceproxy.DeviceTokenHeader, token)
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request)
		if recorder.Code != http.StatusOK {
			t.Fatalf("%s = %d %s", path, recorder.Code, recorder.Body.String())
		}
		return recorder
	}
	ask := func(shown string) deviceAnswer {
		t.Helper()
		var answer deviceAnswer
		if err := json.Unmarshal(get(NextPath+"?shown="+shown).Body.Bytes(), &answer); err != nil {
			t.Fatal(err)
		}
		return answer
	}

	first := ask("")
	if first.Action != eink.ActionFull {
		t.Fatalf("first answer = %+v", first)
	}
	if hash := get(first.Bin).Header().Get("X-Content-Hash"); hash+":bw" != first.Key {
		t.Fatalf("the picture's key %s, the answer's %s", hash, first.Key)
	}
	retitle("续签居住证带齐户口簿")
	if again := ask(first.Key); again.Action != eink.ActionNone || again.Key != first.Key {
		t.Fatalf("only words past the cut changed, yet the answer is %+v", again)
	}
	retitle("补办居住证带齐户口簿")
	if changed := ask(first.Key); changed.Action != eink.ActionFull || changed.Key == first.Key {
		t.Fatalf("the words shown changed, yet the answer is %+v", changed)
	}
}

// With fonts, a board whose titles fit keeps the key it had before keys went
// by the shown words: the value is main's Board.Key for these words
// (family.TestTodoBoardKeyStaysAsBefore), so an upgrade redraws only screens
// with a title cut short.
func TestWithFontsTitlesThatFitKeepTheKey(t *testing.T) {
	f, err := eink.LoadFonts(eink.FontDir)
	if err != nil {
		if os.Getenv("ANAS_EINK_FONTS_REQUIRED") == "1" {
			t.Fatalf("%v (install fonts-noto-cjk)", err)
		}
		t.Skipf("%v (install fonts-noto-cjk to draw the screens)", err)
	}
	board := family.Board{Rows: []family.BoardRow{{Text: "交电费", When: "还有 2 天"}, {Text: "续签护照", When: "已过期 3 天", Urgent: true}},
		More: 2, Pet: family.PetIdle}
	if got := shownBoard(f, board).Key(); got != "f645c418c5210c2d" {
		t.Fatalf("with fonts the key is %s, want f645c418c5210c2d", got)
	}
}

// Without fonts to measure with, the key goes by the whole words.
func TestWithoutFontsTheKeyGoesByTheWholeWords(t *testing.T) {
	board := family.Board{Rows: []family.BoardRow{{Text: "很长的标题", When: "还有 2 天"}}}
	if got := shownBoard(nil, board); got.Key() != board.Key() {
		t.Fatalf("without fonts the key is %s, want %s", got.Key(), board.Key())
	}
	page := family.BabyPage{Name: "小米", Moment: "一年前的今天"}
	if got := shownBaby(nil, page); got != page {
		t.Fatalf("without fonts the baby page is %+v", got)
	}
}
