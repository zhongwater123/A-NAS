package eink

import (
	"testing"
	"time"
)

func TestDecide(t *testing.T) {
	at := func(day, hour, minute int) time.Time { return time.Date(2026, 11, day, hour, minute, 0, 0, time.Local) }
	const shown, other = "aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"
	for _, test := range []struct {
		name   string
		ask    Ask
		action string
		reason string
		next   time.Time
	}{
		{"power-on during the day", Ask{Now: at(27, 10, 0), Known: true, Current: shown},
			ActionFull, ReasonBoot, at(27, 10, 15)},
		{"a screen the NAS has never seen", Ask{Now: at(27, 10, 0), Shown: shown, Current: shown},
			ActionFull, ReasonBoot, at(27, 10, 15)},
		{"power-on at night still draws", Ask{Now: at(27, 23, 0), Known: true, Current: shown},
			ActionFull, ReasonBoot, at(28, 7, 0)},
		{"a pasted bar is wiped", Ask{Now: at(27, 10, 0), Known: true, Shown: shown, Current: shown, Dirty: true},
			ActionFull, ReasonDirty, at(27, 10, 15)},
		{"a press redraws at once", Ask{Now: at(27, 10, 6), Known: true, Shown: shown, Current: shown, Pressed: true},
			ActionFull, ReasonPressed, at(27, 10, 21)},
		{"a press redraws at night too", Ask{Now: at(27, 23, 30), Known: true, Shown: shown, Current: other, Pressed: true},
			ActionFull, ReasonPressed, at(28, 7, 0)},
		{"unchanged", Ask{Now: at(27, 10, 0), Known: true, Shown: shown, Current: shown},
			ActionNone, ReasonSame, at(27, 10, 15)},
		{"changed", Ask{Now: at(27, 10, 0), Known: true, Shown: shown, Current: other},
			ActionFull, ReasonChanged, at(27, 10, 15)},
		{"changes wait for the morning", Ask{Now: at(27, 23, 0), Known: true, Shown: shown, Current: other},
			ActionNone, ReasonNight, at(28, 7, 0)},
		{"before seven is still night", Ask{Now: at(28, 6, 59), Known: true, Shown: shown, Current: other},
			ActionNone, ReasonNight, at(28, 7, 0)},
		{"seven sharp redraws what waited", Ask{Now: at(28, 7, 0), Known: true, Shown: shown, Current: other},
			ActionFull, ReasonChanged, at(28, 7, 15)},
		{"the last ask of the day lands on the morning", Ask{Now: at(27, 21, 50), Known: true, Shown: shown, Current: shown},
			ActionNone, ReasonSame, at(28, 7, 0)},
		{"the morning page gives way to the board at nine", Ask{Now: at(28, 8, 50), Known: true, Shown: shown, Current: shown, Turn: at(28, 9, 0)},
			ActionNone, ReasonSame, at(28, 9, 0)},
		{"a turn past the next question changes nothing", Ask{Now: at(28, 8, 30), Known: true, Shown: shown, Current: shown, Turn: at(28, 9, 0)},
			ActionNone, ReasonSame, at(28, 8, 45)},
		{"a turn in the night is asked about then", Ask{Now: at(27, 21, 50), Known: true, Shown: shown, Current: shown, Turn: at(27, 22, 30)},
			ActionNone, ReasonSame, at(27, 22, 30)},
		{"a turn past midnight too", Ask{Now: at(27, 23, 0), Known: true, Shown: shown, Current: shown, Pressed: true, Turn: at(28, 2, 40)},
			ActionFull, ReasonPressed, at(28, 2, 40)},
		{"a turn after the morning waits for the morning", Ask{Now: at(28, 4, 0), Known: true, Shown: shown, Current: shown, Pressed: true, Turn: at(28, 7, 50)},
			ActionFull, ReasonPressed, at(28, 7, 0)},
		{"called for a turn in the night, it redraws and is asked back to be sure", Ask{Now: at(27, 22, 30), Known: true, Shown: shown, Current: other, Called: true},
			ActionFull, ReasonChanged, at(27, 22, 45)},
		{"called, with the picture drawn, it rests until the morning", Ask{Now: at(27, 22, 45), Known: true, Shown: other, Current: other, Called: true},
			ActionNone, ReasonNight, at(28, 7, 0)},
		{"called near the morning, it is not asked back past it", Ask{Now: at(28, 6, 55), Known: true, Shown: shown, Current: other, Called: true},
			ActionFull, ReasonChanged, at(28, 7, 0)},
		{"a page over just before the night is asked about again at night", Ask{Now: at(27, 21, 50), Known: true, Shown: shown, Current: other, Over: true},
			ActionFull, ReasonChanged, at(27, 22, 5)},
		{"a page still over at night is redrawn", Ask{Now: at(27, 22, 5), Known: true, Shown: shown, Current: other, Over: true},
			ActionFull, ReasonChanged, at(27, 22, 20)},
		{"any other change just before the night is not", Ask{Now: at(27, 21, 50), Known: true, Shown: shown, Current: other},
			ActionFull, ReasonChanged, at(28, 7, 0)},
		{"a screen's own poll", Ask{Now: at(27, 10, 0), Known: true, Shown: shown, Current: shown, Poll: time.Minute},
			ActionNone, ReasonSame, at(27, 10, 1)},
	} {
		t.Run(test.name, func(t *testing.T) {
			got := Decide(test.ask)
			if got.Action != test.action || got.Reason != test.reason || !got.NextAt.Equal(test.next) {
				t.Errorf("Decide = %s %s %s; want %s %s %s", got.Action, got.Reason, got.NextAt.Format(time.DateTime),
					test.action, test.reason, test.next.Format(time.DateTime))
			}
		})
	}
}

// Night ends at 7:00 on the NAS's clock on the days the clock changes, not
// seven hours after midnight (8:00 in spring, 6:00 in autumn).
func TestNightEndsAtSevenOnClockChangeDays(t *testing.T) {
	newYork, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	at := func(month, day, hour, minute int) time.Time {
		return time.Date(2026, time.Month(month), day, hour, minute, 0, 0, newYork)
	}
	const shown, other = "aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"
	for _, test := range []struct {
		name string
		now  time.Time
		next time.Time
	}{
		{"the evening before spring forward", at(3, 7, 23, 0), at(3, 8, 7, 0)},
		{"after the spring change", at(3, 8, 3, 30), at(3, 8, 7, 0)},
		{"the evening before falling back", at(10, 31, 23, 0), at(11, 1, 7, 0)},
		{"six in the morning after falling back is still night", at(11, 1, 6, 0), at(11, 1, 7, 0)},
	} {
		t.Run(test.name, func(t *testing.T) {
			got := Decide(Ask{Now: test.now, Known: true, Shown: shown, Current: other})
			if got.Action != ActionNone || got.Reason != ReasonNight || !got.NextAt.Equal(test.next) {
				t.Errorf("Decide = %s %s %s; want none %s %s", got.Action, got.Reason, got.NextAt.Format(time.RFC3339),
					ReasonNight, test.next.Format(time.RFC3339))
			}
		})
	}
}

func TestDecideNextAtIsWholeSeconds(t *testing.T) {
	now := time.Date(2026, 11, 27, 10, 0, 0, 123456789, time.Local)
	if next := Decide(Ask{Now: now, Known: true, Shown: "a", Current: "a"}).NextAt; next.Nanosecond() != 0 {
		t.Errorf("next_at %v carries a fraction of a second; screens read it to the second", next)
	}
}
