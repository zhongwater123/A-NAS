package family

import (
	"slices"
	"strings"
	"testing"
	"time"
)

func reminderKeys(reminders []TodoReminder) []string {
	keys := []string{}
	for _, reminder := range reminders {
		keys = append(keys, reminder.Key)
	}
	return keys
}

func TestRemindStage(t *testing.T) {
	today := time.Date(2026, 10, 29, 0, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name string
		todo Todo
		want string
	}{
		{"four days ahead", Todo{Status: TodoOpen, Due: "2026-11-02"}, ""},
		{"three days ahead", Todo{Status: TodoOpen, Due: "2026-11-01"}, StageSoon},
		{"tomorrow", Todo{Status: TodoOpen, Due: "2026-10-30"}, StageSoon},
		{"today", Todo{Status: TodoOpen, Due: "2026-10-29"}, StageToday},
		{"yesterday", Todo{Status: TodoOpen, Due: "2026-10-28"}, StageOverdue},
		{"no due date", Todo{Status: TodoOpen}, ""},
		{"done", Todo{Status: TodoDone, Due: "2026-10-29"}, ""},
		{"snoozed", Todo{Status: TodoOpen, Due: "2026-10-28", SnoozedUntil: "2026-10-30"}, ""},
		{"snooze ends today", Todo{Status: TodoOpen, Due: "2026-10-28", SnoozedUntil: "2026-10-29"}, StageOverdue},
	} {
		if got := remindStage(tc.todo, today); got != tc.want {
			t.Errorf("%s: stage = %q, want %q", tc.name, got, tc.want)
		}
	}
}

func TestTodoRemindersAreToldOncePerPerson(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	day := func(date string) { f.now = *at(date + " 10:00") }
	bill := must(f.store.AddTodo(ctx, mom, TodoFields{Title: "交电费", Category: "bill", Due: "2026-11-01", OwnerID: dad.AccountID}))
	must(f.store.AddTodo(ctx, mom, TodoFields{Title: "换证", Due: "2026-11-02"}))
	must(f.store.AddTodo(ctx, mom, TodoFields{Title: "修水管"}))
	// told checks which reminder of the bill, "round:stage", a person is told.
	told := func(step string, person Actor, stage string) {
		t.Helper()
		want := []string{}
		if stage != "" {
			want = []string{"todo:" + bill.ID + ":" + stage}
		}
		got := reminderKeys(must(f.store.TodoReminders(ctx, person)))
		wantEqual(t, step+", "+person.Username, slices.DeleteFunc(got, func(key string) bool { return !strings.Contains(key, bill.ID) }), want)
	}
	acknowledge := func(person Actor, stage string) {
		t.Helper()
		// Keys that are no reminder of the person's now are ignored.
		keys := []string{"todo:" + bill.ID + ":" + stage, "todo:" + bill.ID + ":9:today", "todo:made-up"}
		wantErr(t, f.store.AcknowledgeTodoReminders(ctx, person, keys), nil)
		told("acknowledged", person, "")
	}
	wantEqual(t, "three days ahead", must(f.store.TodoReminders(ctx, mom)), []TodoReminder{{Key: "todo:" + bill.ID + ":0:soon", TodoID: bill.ID,
		Stage: StageSoon, Title: "交电费", Category: "bill", Due: "2026-11-01", Scope: TodoShared, OwnerID: dad.AccountID}})
	acknowledge(mom, "0:soon")
	// Everyone acknowledges for themselves, tenant too, who never joined the
	// family.
	told("mom has acknowledged", dad, "0:soon")
	told("mom has acknowledged", tenant, "0:soon")
	if stored := f.value("SELECT COUNT(*) FROM hints_seen"); stored != "1" {
		t.Fatalf("mom's acknowledgements = %s", stored)
	}
	day("2026-11-01")
	told("on the due date", mom, "0:today")
	day("2026-11-02")
	told("a day late", mom, "0:overdue")
	acknowledge(mom, "0:overdue")

	// A snooze quiets it for everyone, then starts over.
	must(f.store.SnoozeTodo(ctx, dad, bill.ID, 2))
	day("2026-11-03")
	told("snoozed", mom, "")
	day("2026-11-04")
	told("after the snooze", mom, "1:overdue")
	acknowledge(mom, "1:overdue")
	// Opened again, it starts over.
	must(f.store.SetTodoStatus(ctx, dad, bill.ID, TodoDone))
	told("done", dad, "")
	must(f.store.SetTodoStatus(ctx, dad, bill.ID, TodoOpen))
	told("opened again", mom, "2:overdue")
	// An edit that keeps the due date keeps the snooze; a new due date ends
	// it and starts over.
	must(f.store.SnoozeTodo(ctx, mom, bill.ID, 7))
	edit := TodoEdit{Title: "交水费", Due: "2026-11-01", Version: 1}
	must(f.store.UpdateTodo(ctx, mom, bill.ID, edit))
	told("edited while snoozed", mom, "")
	edit.Due, edit.Version = "2026-11-04", 2
	must(f.store.UpdateTodo(ctx, dad, bill.ID, edit))
	told("a new due date", mom, "4:today")
}

func TestOwnTodosRemindOnlyTheirOwner(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	private := must(f.store.addTodo(ctx, mom, TodoFields{Title: "复查", Due: "2026-10-29"}, mom.AccountID))
	mine := must(f.store.TodoReminders(ctx, mom))
	if len(mine) != 1 || mine[0].TodoID != private.ID || mine[0].Scope != TodoPrivate {
		t.Fatalf("mom's reminders = %+v", mine)
	}
	if got := must(f.store.TodoReminders(ctx, dad)); len(got) != 0 {
		t.Fatalf("dad is told of mom's own to-do: %+v", got)
	}
	// dad cannot record a key of mom's own to-do either.
	wantErr(t, f.store.AcknowledgeTodoReminders(ctx, dad, reminderKeys(mine)), nil)
	if stored := f.value("SELECT COUNT(*) FROM hints_seen"); stored != "0" {
		t.Fatalf("dad's acknowledgements = %s", stored)
	}
}

func TestTodoReminderKeysAreChecked(t *testing.T) {
	f := newFixture(t)
	for _, tc := range []struct {
		name string
		keys []string
		want error
	}{
		{"none", nil, nil},
		{"the most and longest", slices.Repeat([]string{"todo:" + strings.Repeat("x", 195)}, 200), nil},
		{"too many", slices.Repeat([]string{"todo:x"}, 201), ErrInvalid},
		{"too long", []string{"todo:" + strings.Repeat("x", 196)}, ErrInvalid},
		{"not a to-do", []string{"todo:x", "vaccine:baby:hepb:1"}, ErrInvalid},
		{"empty", []string{""}, ErrInvalid},
		{"not UTF-8", []string{"todo:\xff"}, ErrInvalid},
	} {
		t.Run(tc.name, func(t *testing.T) {
			wantErr(t, f.store.AcknowledgeTodoReminders(t.Context(), mom, tc.keys), tc.want)
		})
	}
}

// What was acknowledged goes with a to-do closed ClosedTodoDays ago, when it
// is no longer listed; the family center's own hints are left alone.
func TestPurgeForgetsKeysOfLongClosedTodos(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	f.family(t)
	closed := must(f.store.AddTodo(ctx, mom, TodoFields{Title: "交电费", Due: "2026-10-29"}))
	open := must(f.store.AddTodo(ctx, mom, TodoFields{Title: "交水费", Due: "2026-10-29"}))
	wantErr(t, f.store.AcknowledgeTodoReminders(ctx, mom, reminderKeys(must(f.store.TodoReminders(ctx, mom)))), nil)
	wantErr(t, f.store.MarkHintsSeen(ctx, mom, []string{"vaccine:baby:hepb:1"}), nil)
	must(f.store.SetTodoStatus(ctx, mom, closed.ID, TodoDone))
	for _, tc := range []struct {
		days int
		want string
	}{{ClosedTodoDays - 1, "3"}, {1, "2"}} {
		f.now = f.now.AddDate(0, 0, tc.days)
		wantErr(t, f.store.Purge(ctx), nil)
		if kept := f.value("SELECT COUNT(*) FROM hints_seen"); kept != tc.want {
			t.Fatalf("%d days later %s keys are kept, want %s", tc.days, kept, tc.want)
		}
	}
	if kept := f.value("SELECT COUNT(*) FROM hints_seen WHERE hint_key IN (?, 'vaccine:baby:hepb:1')", "todo:"+open.ID+":0:today"); kept != "2" {
		t.Fatalf("%s of the open to-do's key and the vaccine hint are kept", kept)
	}
}
