package family

import (
	"testing"
	"time"
)

// pair pairs a screen, which waits 15 minutes and shows the to-dos until an
// administrator says otherwise.
func (f *fixture) pair(t *testing.T, name string) (Screen, string) {
	t.Helper()
	screen, token, err := f.store.AddScreen(t.Context(), mom, name)
	if err != nil {
		t.Fatal(err)
	}
	return screen, token
}

func TestScreensArePairedWithATokenKeptAsAHash(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	screen, token := f.pair(t, " 客厅 ")
	wantEqual(t, "paired", screen, Screen{ID: screen.ID, Name: "客厅", CreatedAt: f.now.UTC(), Role: RoleTodo, PollMinutes: 15})
	stored := f.value("SELECT token_hash FROM eink_screens WHERE id = ?", screen.ID)
	if len(token) < 40 || stored != hashScreenToken(token) {
		t.Fatalf("the store keeps %s of a token of %d characters, want its hash", stored, len(token))
	}
	if _, second := f.pair(t, "玄关"); second == token {
		t.Fatal("two screens have the same token")
	}
	wantEqual(t, "the token's screen", must(f.store.ScreenByToken(ctx, token)), screen)
	for _, wrong := range []string{"", token + "x", stored} {
		_, err := f.store.ScreenByToken(ctx, wrong)
		wantErr(t, err, ErrScreenToken)
	}

	// Removed, it is gone with its token, whatever it was still saying.
	wantErr(t, f.store.RemoveScreen(ctx, screen.ID), nil)
	wantErr(t, f.store.RecordAsk(ctx, screen.ID, "k", f.now, f.now, ScreenReport{}), nil)
	_, err := f.store.ScreenByToken(ctx, token)
	wantErr(t, err, ErrScreenToken)
	wantErr(t, f.store.RemoveScreen(ctx, screen.ID), ErrNotFound)
	if screens := must(f.store.Screens(ctx)); len(screens) != 1 || screens[0].Name != "玄关" {
		t.Fatalf("screens left = %+v", screens)
	}
}

func TestChangingAScreen(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	living, _ := f.pair(t, "一二三四五六")
	door, _ := f.pair(t, "玄关")
	for name, want := range map[string]error{
		"": ErrInvalid, "   ": ErrInvalid, "一二三四五六七": ErrInvalid, "客\n厅": ErrInvalid, "玄关": ErrConflict,
	} {
		_, _, err := f.store.AddScreen(ctx, dad, name)
		wantErr(t, err, want)
	}
	for _, tc := range []struct {
		id     string
		change ScreenChange
		want   error
	}{
		{door.ID, ScreenChange{}, ErrInvalid},
		{door.ID, ScreenChange{Name: new(""), PollMinutes: new(1)}, ErrInvalid},
		{door.ID, ScreenChange{Name: new("书房"), PollMinutes: new(7)}, ErrInvalid},
		{door.ID, ScreenChange{Name: new("书房"), Role: new("fridge")}, ErrInvalid},
		{door.ID, ScreenChange{Name: new(living.Name), PollMinutes: new(1)}, ErrConflict},
		{"scr_missing", ScreenChange{Name: new("书房")}, ErrNotFound},
	} {
		_, err := f.store.ChangeScreen(ctx, tc.id, tc.change)
		wantErr(t, err, tc.want)
	}
	wantEqual(t, "screens after refused changes", must(f.store.Screens(ctx)), []Screen{living, door})

	// Each change leaves the rest; a screen may keep its own name.
	must(f.store.ChangeScreen(ctx, door.ID, ScreenChange{Name: new(" 冰箱 ")}))
	must(f.store.ChangeScreen(ctx, door.ID, ScreenChange{Role: new(RoleBaby)}))
	must(f.store.ChangeScreen(ctx, door.ID, ScreenChange{PollMinutes: new(1)}))
	door.Name, door.Role, door.PollMinutes = "冰箱", RoleBaby, 1
	wantEqual(t, "changed", must(f.store.ChangeScreen(ctx, door.ID, ScreenChange{Name: new("冰箱")})), door)
	living.Role, living.PollMinutes = RoleDoor, 5
	must(f.store.ChangeScreen(ctx, living.ID, ScreenChange{Role: new(RoleDoor), PollMinutes: new(5)}))
	wantEqual(t, "screens", must(f.store.Screens(ctx)), []Screen{living, door})
	wantEqual(t, "by ID", must(f.store.Screen(ctx, door.ID)), door)
	_, err := f.store.Screen(ctx, "scr_missing")
	wantErr(t, err, ErrNotFound)
}

func TestAScreenAwayFor90DaysMustBeAddedAgain(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	screen, token := f.pair(t, "客厅")
	// The days count from pairing, and from each question once it asks.
	for range 2 {
		f.now = f.now.Add(ScreenIdleDays * 24 * time.Hour)
		must(f.store.ScreenByToken(ctx, token))
		wantErr(t, f.store.RecordAsk(ctx, screen.ID, "", f.now, f.now, ScreenReport{}), nil)
	}
	f.now = f.now.Add(ScreenIdleDays*24*time.Hour + time.Second)
	_, err := f.store.ScreenByToken(ctx, token)
	wantErr(t, err, ErrScreenToken)
	// It stays listed, so an administrator sees it and removes it.
	if screens := must(f.store.Screens(ctx)); len(screens) != 1 {
		t.Fatalf("screens = %+v", screens)
	}
}

// What a screen leaves out of its report keeps its last value, except the
// history, which is only what this question carried.
func TestRecordAsk(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	want, token := f.pair(t, "客厅")
	report := ScreenReport{Battery: new(35), Millivolt: new(3700), Charging: new(false), USB: new(false), Firmware: "0.2.5-s3",
		AwakeMs: new(int64(4200)), Wake: "timer", Reset: "deepsleep", Fail: "wifi", History: "0712a-none-4"}
	seen := f.now.UTC()
	next := seen.Add(15 * time.Minute)
	want.Shown, want.SeenAt, want.NextAt, want.Report = "0123456789abcdef:bw", &seen, &next, &report
	wantErr(t, f.store.RecordAsk(ctx, want.ID, want.Shown, seen, next, report), nil)
	wantEqual(t, "after a full report", must(f.store.ScreenByToken(ctx, token)), want)

	wantErr(t, f.store.RecordAsk(ctx, want.ID, "", next, next, ScreenReport{RSSI: new(-61), Battery: new(34)}), nil)
	report.RSSI, report.Battery, report.History = new(-61), new(34), ""
	want.Shown, want.SeenAt = "", &next
	wantEqual(t, "after a short one", must(f.store.ScreenByToken(ctx, token)), want)
}

func TestScreenTodosAreSharedOpenAndDated(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	shared := must(f.store.AddTodo(ctx, mom, TodoFields{Title: "交电费", Due: "2026-10-31"}))
	must(f.store.AddTodo(ctx, mom, TodoFields{Title: "修热水器"}))
	done := must(f.store.AddTodo(ctx, mom, TodoFields{Title: "交水费", Due: "2026-10-30"}))
	must(f.store.SetTodoStatus(ctx, mom, done.ID, TodoDone))
	must(f.store.addTodo(ctx, mom, TodoFields{Title: "复查", Due: "2026-10-30"}, mom.AccountID))
	wantEqual(t, "screen to-dos", must(f.store.ScreenTodos(ctx)), []Todo{shared})
	if today := f.store.Today().Format(dateLayout); today != "2026-10-29" {
		t.Fatalf("today = %s", today)
	}
}
