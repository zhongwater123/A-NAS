package family

import (
	"testing"
	"time"
)

// The door lists what is due by tomorrow; when that is nothing it speaks of
// today, and of tomorrow from five on.
func TestDoorBoard(t *testing.T) {
	morning := time.Date(2026, 11, 27, 16, 59, 0, 0, time.Local)
	evening := time.Date(2026, 11, 27, 17, 0, 0, 0, time.Local)
	if turn := DoorTurn(morning); !turn.Equal(evening) || !DoorTurn(evening).IsZero() {
		t.Errorf("an empty board turns at %v, then at %v", turn, DoorTurn(evening))
	}
	full := onBoard(
		Todo{Title: "交物业费", Due: "2026-11-28"}, // does not fit
		Todo{Title: "儿保复查", Category: "medical", Due: "2026-11-28"},
		Todo{Title: "交电费", Due: "2026-11-27"},
		Todo{Title: "交停车费", Due: "2026-11-25"},
		Todo{Title: "交网费", Due: "2026-11-29"}, // the day after tomorrow
		Todo{Title: "交水费", Due: "2026-11-27", Scope: TodoPrivate},
		Todo{Title: "交燃气费", Due: "2026-11-26", SnoozedUntil: "2026-11-28"},
	)
	keys := map[string]string{TodoBoard(nil, boardDay).Key(): "the to-do board", TodoBoard(full, boardDay).Key(): "the full to-do board"}
	for _, tc := range []struct {
		name, rows, empty string
		todos             []Todo
		now               time.Time
	}{
		{"empty by day", "+0 sleep", "今天轻装出门", nil, morning},
		{"empty in the evening", "+0 sleep", "明天轻装出门", nil, evening},
		{"with to-dos", "!交停车费 已过期 2 天; !交电费 今天截止; 一件医疗的事 明天截止; +1 buried", "今天轻装出门", full, morning},
	} {
		door := DoorBoard(tc.todos, boardDay, tc.now)
		if got := drawn(door.Board); got != tc.rows || door.Empty != tc.empty {
			t.Errorf("%s: %s, %s; want %s, %s", tc.name, got, door.Empty, tc.rows, tc.empty)
		}
		if other, taken := keys[door.Key()]; taken {
			t.Errorf("%s has the key of %s", tc.name, other)
		}
		keys[door.Key()] = tc.name
	}
	if DoorBoard(full, boardDay, morning).Key() != DoorBoard(full, boardDay, evening).Key() {
		t.Error("a board with to-dos changes its key at five")
	}
}
