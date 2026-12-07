package family

import (
	"context"
	"reflect"
	"testing"
	"time"
)

func TestMorning(t *testing.T) {
	monday := time.Date(2026, 11, 30, 0, 0, 0, 0, time.UTC)
	for _, test := range []struct {
		name      string
		board     Board
		yesterday Yesterday
		day       time.Time
		want      MorningPage
	}{
		{
			name:  "nothing on, nothing happened",
			board: Board{Rows: []BoardRow{}, Pet: PetSleep},
			day:   monday,
			want: MorningPage{Date: "11月30日", Weekday: "周一", Lines: []string{"今天没有要办的事"},
				Yesterday: "家里没有新事", Pet: PetSleep},
		},
		{
			name: "the most pressing one, the rest counted with those left off the board",
			board: Board{Rows: []BoardRow{
				{Text: "续车险", When: "已过期 1 天", Urgent: true},
				{Text: "交物业费", When: "还有 2 天", Urgent: true},
				{Text: "一件医疗的事", When: "还有 5 天"},
			}, More: 2, Pet: PetBuried},
			yesterday: Yesterday{Done: []string{"交燃气费"}, Added: 1},
			day:       monday,
			want: MorningPage{Date: "11月30日", Weekday: "周一", Lines: []string{"续车险 已过期 1 天", "另有 4 件待办"},
				Urgent: true, Yesterday: "办完交燃气费，新来 1 件", Pet: PetBuried},
		},
		{
			name:      "a medical one done is counted, not named; a solar term is shown",
			board:     Board{Rows: []BoardRow{{Text: "交电费", When: "还有 20 天"}}, Pet: PetIdle},
			yesterday: Yesterday{Done: []string{""}},
			day:       time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC),
			want: MorningPage{Date: "12月22日", Weekday: "周二", Term: "冬至", Lines: []string{"交电费 还有 20 天"},
				Yesterday: "办完 1 件", Pet: PetIdle},
		},
		{
			name:      "several done are counted",
			board:     Board{Rows: []BoardRow{}, Pet: PetSleep},
			yesterday: Yesterday{Done: []string{"交燃气费", "交水费"}},
			day:       monday,
			want: MorningPage{Date: "11月30日", Weekday: "周一", Lines: []string{"今天没有要办的事"},
				Yesterday: "办完 2 件", Pet: PetSleep},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := Morning(test.board, test.yesterday, test.day); !reflect.DeepEqual(got, test.want) {
				t.Fatalf("Morning = %+v\nwant      %+v", got, test.want)
			}
		})
	}
}

func TestMorningPageKeyFollowsTheWords(t *testing.T) {
	page := Morning(Board{Rows: []BoardRow{}, Pet: PetSleep}, Yesterday{}, time.Date(2026, 11, 30, 0, 0, 0, 0, time.UTC))
	other := page
	other.Yesterday = "办完 1 件"
	board := Board{Rows: []BoardRow{}, Pet: PetSleep}
	if page.Key() == other.Key() || page.Key() == board.Key() || len(page.Key()) != 16 {
		t.Fatalf("keys %s %s %s", page.Key(), other.Key(), board.Key())
	}
}

func TestInMorning(t *testing.T) {
	at := func(h, m int) time.Time { return time.Date(2026, 11, 30, h, m, 0, 0, time.Local) }
	for _, c := range []struct {
		at   time.Time
		want bool
	}{{at(6, 59), false}, {at(7, 0), true}, {at(8, 59), true}, {at(9, 0), false}, {at(21, 0), false}} {
		if got := InMorning(c.at); got != c.want {
			t.Errorf("InMorning(%s) = %v", c.at.Format("15:04"), got)
		}
	}
}

// The solar terms agree with the Hong Kong Observatory's tables: a few
// spot checks, and every year listed has 24 days in order.
func TestSolarTerm(t *testing.T) {
	for day, want := range map[string]string{
		"2026-02-04": "立春", "2026-02-18": "雨水", "2026-06-05": "芒种", "2027-11-07": "立冬",
		"2028-12-21": "冬至", "2026-11-30": "", "2031-01-05": "",
	} {
		parsed, _ := time.Parse(dateLayout, day)
		if got := solarTerm(parsed); got != want {
			t.Errorf("solarTerm(%s) = %q, want %q", day, got, want)
		}
	}
	for year := range solarTerms {
		last := time.Time{}
		count := 0
		for day := time.Date(year, 1, 1, 0, 0, 0, 0, time.UTC); day.Year() == year; day = day.AddDate(0, 0, 1) {
			if term := solarTerm(day); term != "" {
				if term != solarTermNames[count] || day.Sub(last) < 13*24*time.Hour {
					t.Fatalf("%d: %s on %s", year, term, day.Format(dateLayout))
				}
				last = day
				count++
			}
		}
		if count != 24 {
			t.Fatalf("%d has %d terms", year, count)
		}
	}
}

func TestScreenYesterday(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.now = time.Date(2026, 10, 28, 9, 0, 0, 0, time.Local) // yesterday
	paid := must(f.store.AddTodo(ctx, mom, TodoFields{Title: "交燃气费", Category: "bill", Due: "2026-11-05"}))
	checkup := must(f.store.AddTodo(ctx, mom, TodoFields{Title: "儿保复查", Category: "medical", Due: "2026-11-05"}))
	must(f.store.AddTodo(ctx, mom, TodoFields{Title: "交水费", Category: "bill"}))
	dropped := must(f.store.AddTodo(ctx, mom, TodoFields{Title: "修热水器"}))
	f.now = f.now.Add(-24 * time.Hour) // the day before
	early := must(f.store.AddTodo(ctx, mom, TodoFields{Title: "交电费", Category: "bill"}))
	lock := must(f.store.AddTodo(ctx, mom, TodoFields{Title: "修门锁"}))
	f.now = time.Date(2026, 10, 28, 19, 0, 0, 0, time.Local)
	must(f.store.SetTodoStatus(ctx, mom, lock.ID, TodoDone)) // done twice yesterday, counted once
	f.now = f.now.Add(30 * time.Minute)
	must(f.store.SetTodoStatus(ctx, mom, lock.ID, TodoOpen))
	f.now = time.Date(2026, 10, 28, 20, 0, 0, 0, time.Local)
	must(f.store.SetTodoStatus(ctx, mom, paid.ID, TodoDone))
	f.now = f.now.Add(5 * time.Minute) // done in this order, listed in it
	must(f.store.SetTodoStatus(ctx, mom, checkup.ID, TodoDone))
	must(f.store.SetTodoStatus(ctx, mom, dropped.ID, TodoIgnored))
	f.now = f.now.Add(time.Hour)
	must(f.store.SetTodoStatus(ctx, mom, lock.ID, TodoDone))
	f.now = time.Date(2026, 10, 29, 7, 0, 0, 0, time.Local) // today
	must(f.store.SetTodoStatus(ctx, mom, early.ID, TodoDone))
	must(f.store.SetTodoStatus(ctx, mom, lock.ID, TodoOpen)) // opened again this morning: still done yesterday
	must(f.store.AddTodo(ctx, mom, TodoFields{Title: "交网费"}))

	got := must(f.store.ScreenYesterday(ctx))
	want := Yesterday{Done: []string{"修门锁", "交燃气费", ""}, Added: 1}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("yesterday = %+v, want %+v", got, want)
	}
}
