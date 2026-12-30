package family

import (
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestMorning(t *testing.T) {
	monday := time.Date(2026, 11, 30, 0, 0, 0, 0, time.UTC)
	empty := Board{Rows: []BoardRow{}, Pet: PetSleep}
	keys := map[string]bool{empty.Key(): true}
	for _, tc := range []struct {
		name      string
		board     Board
		yesterday Yesterday
		day       time.Time
		want      MorningPage
	}{
		{"nothing on, nothing happened", empty, Yesterday{}, monday,
			MorningPage{"11月30日", "周一", "", []string{"今天没有要办的事"}, false, "家里没有新事", PetSleep}},
		{"the most pressing one, the rest counted with those left off the board",
			Board{Rows: []BoardRow{{"续车险", "已过期 1 天", true}, {"交物业费", "还有 2 天", true}, {"一件医疗的事", "还有 5 天", false}},
				More: 2, Pet: PetBuried},
			Yesterday{Done: []string{"交燃气费"}, Added: 1}, monday,
			MorningPage{"11月30日", "周一", "", []string{"续车险 已过期 1 天", "另有 4 件待办"}, true, "办完交燃气费，新来 1 件", PetBuried}},
		{"a medical one done is counted, not named; a solar term is shown",
			Board{Rows: []BoardRow{{"交电费", "还有 20 天", false}}, Pet: PetIdle},
			Yesterday{Done: []string{""}}, time.Date(2026, 12, 22, 0, 0, 0, 0, time.UTC),
			MorningPage{"12月22日", "周二", "冬至", []string{"交电费 还有 20 天"}, false, "办完 1 件", PetIdle}},
		{"several done are counted", empty, Yesterday{Done: []string{"交燃气费", "交水费"}}, monday,
			MorningPage{"11月30日", "周一", "", []string{"今天没有要办的事"}, false, "办完 2 件", PetSleep}},
	} {
		got := Morning(tc.board, tc.yesterday, tc.day)
		wantEqual(t, tc.name, got, tc.want)
		if keys[got.Key()] {
			t.Errorf("%s: the key of another picture", tc.name)
		}
		keys[got.Key()] = true
	}
	for clock, want := range map[string]bool{"06:59": false, "07:00": true, "08:59": true, "09:00": false} {
		if got := InMorning(*at("2026-11-30 " + clock)); got != want {
			t.Errorf("InMorning at %s = %v", clock, got)
		}
	}
}

// The solar terms agree with the Hong Kong Observatory's tables: a few spot
// checks, and every year listed has its 24 days in order.
func TestSolarTerm(t *testing.T) {
	for day, want := range map[string]string{
		"2026-02-04": "立春", "2026-06-05": "芒种", "2027-11-07": "立冬", "2028-12-21": "冬至", "2026-11-30": "", "2031-01-05": "",
	} {
		parsed, _ := parseDate(day)
		if got := solarTerm(parsed); got != want {
			t.Errorf("solarTerm(%s) = %q, want %q", day, got, want)
		}
	}
	for year, terms := range solarTerms {
		days := strings.Fields(terms)
		if len(days) != 24 {
			t.Fatalf("%d has %d terms", year, len(days))
		}
		last := time.Date(year-1, 12, 21, 0, 0, 0, 0, time.UTC)
		for i, monthDay := range days {
			day := must(time.Parse("20060102", strconv.Itoa(year)+monthDay))
			if gap := day.Sub(last).Hours() / 24; gap < 13 || gap > 17 || solarTerm(day) != solarTermNames[i] {
				t.Errorf("%d: %s on %s, %v days after the last", year, solarTerm(day), monthDay, gap)
			}
			last = day
		}
	}
}

func TestScreenYesterday(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	add := func(when, title, category, viewer string) string {
		f.now = *at(when)
		return must(f.store.addTodo(ctx, mom, TodoFields{Title: title, Category: category}, viewer)).ID
	}
	mark := func(when, id, status string) {
		f.now = *at(when)
		must(f.store.SetTodoStatus(ctx, mom, id, status))
	}
	early := add("2026-10-27 23:59", "交电费", "bill", "")
	lock := add("2026-10-27 23:59", "修门锁", "", "")
	own := add("2026-10-27 23:59", "复诊", "", mom.AccountID)
	paid := add("2026-10-28 00:00", "交燃气费", "bill", "")
	checkup := add("2026-10-28 09:00", "儿保复查", "medical", "")
	dropped := add("2026-10-28 09:00", "修热水器", "", "")
	add("2026-10-28 23:59", "交水费", "bill", "") // the one new and still open
	add("2026-10-28 23:59", "配药", "", mom.AccountID)

	mark("2026-10-28 19:00", lock, TodoDone) // done twice yesterday, counted once
	mark("2026-10-28 19:30", lock, TodoOpen)
	mark("2026-10-28 20:00", paid, TodoDone)
	mark("2026-10-28 20:05", checkup, TodoDone)
	mark("2026-10-28 20:05", dropped, TodoIgnored)
	mark("2026-10-28 20:05", own, TodoDone)
	mark("2026-10-28 21:05", lock, TodoDone)
	mark("2026-10-29 07:00", early, TodoDone)
	mark("2026-10-29 07:00", lock, TodoOpen) // opened again this morning: still done yesterday
	add("2026-10-29 07:00", "交网费", "bill", "")

	wantEqual(t, "yesterday", must(f.store.ScreenYesterday(ctx)), Yesterday{Done: []string{"修门锁", "交燃气费", ""}, Added: 1})
}
