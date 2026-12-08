package family

import (
	"strconv"
	"time"
)

// The door board is what a screen by the door shows
// (docs/specs/eink-screens-second-batch.md, “玄关”): the shared to-dos to
// take care of today and tomorrow, so nothing is forgotten on the way out.
// It reads to-dos like the to-do board and changes none.
const (
	// DoorEvening is the hour from which an empty door board speaks of
	// tomorrow.
	DoorEvening = 17
	// doorLeadDays lists to-dos due today and tomorrow, and overdue ones.
	doorLeadDays = 1
	doorToday    = "今天轻装出门"
	doorTomorrow = "明天轻装出门"
)

// Door is the door part of a screen: the to-dos due by tomorrow, and what
// to write when there are none.
type Door struct {
	Board
	Empty string `json:"empty"`
}

// DoorBoard picks what a door screen shows at now, a time on the family's
// clock, for today, the family's date: open shared to-dos due today or
// tomorrow, or overdue, not snoozed past today, the most pressing first;
// those due today or overdue are urgent.
func DoorBoard(todos []Todo, today, now time.Time) Door {
	picked := pickTodos(todos, today, func(Todo) int { return doorLeadDays })
	door := Door{Board: fillBoard(picked, doorWords, func(days int) bool { return days <= 0 }), Empty: doorToday}
	if now.Hour() >= DoorEvening {
		door.Empty = doorTomorrow
	}
	return door
}

// DoorTurn is when an empty door board changes by the clock alone: at
// DoorEvening today, or never once that has passed.
func DoorTurn(now time.Time) time.Time {
	if now.Hour() >= DoorEvening {
		return time.Time{}
	}
	return time.Date(now.Year(), now.Month(), now.Day(), DoorEvening, 0, 0, 0, now.Location())
}

// doorWords says when a to-do by the door is due.
func doorWords(days int) string {
	switch {
	case days < 0:
		return "已过期 " + strconv.Itoa(-days) + " 天"
	case days == 0:
		return "今天截止"
	}
	return "明天截止"
}

// Key names what the door board says, as Board.Key does. The words for an
// empty board count only when it is empty, so a full one is not redrawn at
// DoorEvening.
func (d Door) Key() string {
	if len(d.Rows) > 0 {
		return d.key("door", "")
	}
	return d.key("door", d.Empty)
}
