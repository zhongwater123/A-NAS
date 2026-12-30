package family

import (
	"strings"
	"testing"
	"time"
)

func TestTodosAreSharedOrPrivate(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	f.family(t)
	// A key is for the retries of one person's request.
	fields := TodoFields{RequestKey: "k1", Title: " 交电费 ", Category: "bill", Due: "2026-11-05",
		OwnerID: dad.AccountID, AmountCents: new(int64(12345))}
	shared := must(f.store.AddTodo(ctx, mom, fields))
	want := Todo{ID: shared.ID, Title: "交电费", Category: "bill", Due: "2026-11-05", OwnerID: dad.AccountID, OwnerName: "dad",
		AmountCents: new(int64(12345)), Scope: TodoShared, Status: TodoOpen, Source: TodoManual, Version: 1,
		CreatedAt: f.now.UTC(), CreatedByID: mom.AccountID, CreatedByName: "mom"}
	wantEqual(t, "shared to-do", shared, want)
	wantEqual(t, "a retry", must(f.store.AddTodo(ctx, mom, fields)), shared)
	f.now = f.now.Add(time.Minute)
	other := must(f.store.AddTodo(ctx, dad, TodoFields{RequestKey: "k1", Title: "修水管"}))
	// Someone's own to-do comes only from their own sources, which do not
	// exist yet; the store keeps it to them.
	private := must(f.store.addTodo(ctx, mom, TodoFields{Title: "复查"}, mom.AccountID))
	if private.Scope != TodoPrivate {
		t.Fatalf("private to-do = %+v", private)
	}
	// dad is family, tenant is not; both see what is shared, neither what is
	// mom's.
	for _, reader := range []Actor{dad, tenant} {
		_, err := f.store.UpdateTodo(ctx, reader, private.ID, TodoEdit{Title: "复查", Version: 1})
		wantErr(t, err, ErrNotFound)
		_, err = f.store.SetTodoStatus(ctx, reader, private.ID, TodoDone)
		wantErr(t, err, ErrNotFound)
		_, err = f.store.SnoozeTodo(ctx, reader, private.ID, 3)
		wantErr(t, err, ErrNotFound)
		wantEqual(t, reader.Username+"'s to-dos", must(f.store.Todos(ctx, reader)), []Todo{shared, other})
	}
	// tenant may change what is shared without joining the family.
	want.Title, want.Category, want.Due, want.OwnerID, want.OwnerName, want.AmountCents = "交水费", "other", "", "", "", nil
	want.RemindRound, want.Version, want.UpdatedAt = 1, 2, new(f.now.UTC())
	edited := must(f.store.UpdateTodo(ctx, tenant, shared.ID, TodoEdit{Title: "交水费", Version: 1}))
	wantEqual(t, "edited by tenant, who left the rest out", edited, want)
	if mine := must(f.store.Todos(ctx, mom)); len(mine) != 3 || mine[0].Title != "交水费" {
		t.Fatalf("mom's to-dos = %+v", mine)
	}
}

func TestTodoFieldsAreChecked(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	for name, fields := range map[string]TodoFields{
		"empty title":      {Title: "  "},
		"long title":       {Title: "一二三四五六七八九十一"},
		"control":          {Title: "交\x07费"},
		"unknown category": {Title: "交费", Category: "tax"},
		"no such day":      {Title: "交费", Due: "2026-02-30"},
		"negative amount":  {Title: "交费", AmountCents: new(int64(-1))},
		"large amount":     {Title: "交费", AmountCents: new(int64(1 << 53))},
		"long request key": {Title: "交费", RequestKey: strings.Repeat("k", 129)},
	} {
		if _, err := f.store.AddTodo(ctx, mom, fields); err == nil {
			t.Errorf("%s: added", name)
		} else {
			wantErr(t, err, ErrInvalid)
		}
	}
	todo := must(f.store.AddTodo(ctx, mom, TodoFields{RequestKey: strings.Repeat("k", 128), Title: " 一二三四五六七八九十 ",
		OwnerID: dad.AccountID, AmountCents: new(int64(1<<53 - 1))}))
	if todo.Category != "other" {
		t.Errorf("without a category = %+v", todo)
	}
	_, err := f.store.UpdateTodo(ctx, mom, todo.ID, TodoEdit{Title: "交费"}) // no version
	wantErr(t, err, ErrInvalid)
	_, err = f.store.UpdateTodo(ctx, mom, todo.ID, TodoEdit{Title: " ", Version: 1})
	wantErr(t, err, ErrInvalid)
	_, err = f.store.SetTodoStatus(ctx, mom, todo.ID, "pending")
	wantErr(t, err, ErrInvalid)
	for days, want := range map[int]error{0: ErrInvalid, MaxSnoozeDays + 1: ErrInvalid, 1: nil, MaxSnoozeDays: nil} {
		_, err = f.store.SnoozeTodo(ctx, mom, todo.ID, days)
		wantErr(t, err, want)
	}
}

// A to-do can be given to the active accounts. One whose account is gone
// stays its owner, under the name kept, until the to-do is given to another.
func TestTodoOwnersAreTheActiveAccounts(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	todo := must(f.store.AddTodo(ctx, mom, TodoFields{Title: "交费", OwnerID: dad.AccountID}))
	delete(f.accounts, dad.AccountID)
	wantEqual(t, "owners", must(f.store.TodoOwners(ctx)),
		[]TodoOwner{{grandma.AccountID, "grandma"}, {mom.AccountID, "mom"}, {tenant.AccountID, "tenant"}})
	_, err := f.store.AddTodo(ctx, mom, TodoFields{Title: "交费", OwnerID: dad.AccountID})
	wantErr(t, err, ErrInvalid)
	_, err = f.store.UpdateTodo(ctx, mom, todo.ID, TodoEdit{Title: "交费", OwnerID: "u-nobody", Version: 1})
	wantErr(t, err, ErrInvalid)
	for version, owner := range []TodoOwner{{dad.AccountID, "dad"}, {mom.AccountID, "mom"}, {}} {
		edited := must(f.store.UpdateTodo(ctx, mom, todo.ID, TodoEdit{Title: "交费", OwnerID: owner.ID, Version: int64(version + 1)}))
		if edited.OwnerID != owner.ID || edited.OwnerName != owner.Username {
			t.Fatalf("given to %+v: %+v", owner, edited)
		}
	}
}

// Each change of a to-do leaves the rest of it as it was.
func TestTodoStatusChangesAndEdits(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	want := must(f.store.AddTodo(ctx, mom, TodoFields{Title: "续保", Category: "insurance", Due: "2026-11-01", AmountCents: new(int64(100))}))
	want.SnoozedUntil, want.RemindRound = "2026-11-05", 1
	wantEqual(t, "snoozed", must(f.store.SnoozeTodo(ctx, mom, want.ID, 7)), want)

	f.now = f.now.Add(time.Hour)
	want.Status, want.ClosedByID, want.ClosedByName, want.ClosedAt = TodoDone, dad.AccountID, "dad", new(f.now.UTC())
	want.SnoozedUntil = ""
	wantEqual(t, "done", must(f.store.SetTodoStatus(ctx, dad, want.ID, TodoDone)), want)
	f.now = f.now.Add(time.Hour)
	wantEqual(t, "done again, by who closed it first", must(f.store.SetTodoStatus(ctx, mom, want.ID, TodoDone)), want)
	want.Status, want.ClosedByID, want.ClosedByName, want.ClosedAt = TodoIgnored, mom.AccountID, "mom", new(f.now.UTC())
	wantEqual(t, "ignored instead", must(f.store.SetTodoStatus(ctx, mom, want.ID, TodoIgnored)), want)
	_, err := f.store.SnoozeTodo(ctx, mom, want.ID, 3)
	wantErr(t, err, ErrConflict)
	// A closed to-do can still be edited; what the edit leaves out is cleared.
	want.Title, want.Category, want.AmountCents, want.Version, want.UpdatedAt = "续车险", "other", nil, 2, new(f.now.UTC())
	edit := TodoEdit{Title: "续车险", Due: "2026-11-01", Version: 1}
	wantEqual(t, "edited", must(f.store.UpdateTodo(ctx, dad, want.ID, edit)), want)
	_, err = f.store.UpdateTodo(ctx, mom, want.ID, edit)
	wantErr(t, err, ErrChanged)
	_, err = f.store.UpdateTodo(ctx, mom, "todo_missing", edit)
	wantErr(t, err, ErrNotFound)
	wantEqual(t, "after refused changes", must(f.store.Todos(ctx, dad)), []Todo{want})
	want.Status, want.ClosedByID, want.ClosedByName, want.ClosedAt, want.RemindRound = TodoOpen, "", "", nil, 2
	wantEqual(t, "opened again", must(f.store.SetTodoStatus(ctx, mom, want.ID, TodoOpen)), want)
}

// Open to-dos come by due date, those without one last, then the ones closed
// in the last ClosedTodoDays, the latest first.
func TestTodosAreListedMostUrgentFirst(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	for _, todo := range []struct{ title, due, status string }{
		{"换证", "2026-12-01", TodoOpen},
		{"修水管", "", TodoOpen},
		{"交电费", "2026-10-20", TodoOpen},
		{"复查", "2026-10-01", TodoDone},
		{"续约", "", TodoIgnored},
	} {
		f.now = f.now.Add(time.Minute)
		added := must(f.store.AddTodo(ctx, mom, TodoFields{Title: todo.title, Due: todo.due}))
		must(f.store.SetTodoStatus(ctx, mom, added.ID, todo.status))
	}
	closed := f.now // the last one, a minute after 复查
	for _, tc := range []struct {
		now  time.Time
		want string
	}{
		{closed, "交电费 换证 修水管 续约 复查 "},
		{closed.AddDate(0, 0, ClosedTodoDays).Add(-time.Second), "交电费 换证 修水管 续约 "},
		{closed.AddDate(0, 0, ClosedTodoDays), "交电费 换证 修水管 "},
	} {
		f.now = tc.now
		got := ""
		for _, todo := range must(f.store.Todos(ctx, dad)) {
			got += todo.Title + " "
		}
		if got != tc.want {
			t.Errorf("at %v: %s, want %s", tc.now, got, tc.want)
		}
	}
}
