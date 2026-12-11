package family

import (
	"reflect"
	"testing"
	"time"
)

func TestDoorBoard(t *testing.T) {
	today := time.Date(2026, 11, 27, 0, 0, 0, 0, time.UTC)
	morning := time.Date(2026, 11, 27, 8, 0, 0, 0, time.Local)
	evening := time.Date(2026, 11, 27, 17, 0, 0, 0, time.Local)
	created := time.Date(2026, 11, 1, 9, 0, 0, 0, time.UTC)
	todo := func(id, title, category, due string, change ...func(*Todo)) Todo {
		item := Todo{ID: id, Title: title, Category: category, Due: due, Scope: TodoShared, Status: TodoOpen, CreatedAt: created}
		for _, f := range change {
			f(&item)
		}
		return item
	}
	private := func(item *Todo) { item.Scope = TodoPrivate }
	snoozed := func(item *Todo) { item.SnoozedUntil = "2026-11-28" }

	door := DoorBoard([]Todo{
		todo("a", "交网费", "bill", "2026-12-02"), // in five days: not by the door
		todo("b", "交物业费", "bill", "2026-11-28"),
		todo("c", "儿保复查", "medical", "2026-11-28"),
		todo("d", "交电费", "bill", "2026-11-27"),
		todo("e", "交水费", "bill", "2026-11-27", private),
		todo("f", "交燃气费", "bill", "2026-11-26", snoozed),
	}, today, morning)
	want := []BoardRow{
		{Text: "交电费", When: "今天截止", Urgent: true},
		{Text: "交物业费", When: "明天截止"},
		{Text: "一件医疗的事", When: "明天截止"},
	}
	if !reflect.DeepEqual(door.Rows, want) || door.More != 0 || door.Pet != PetIdle {
		t.Fatalf("door board %+v", door)
	}

	door = DoorBoard([]Todo{
		todo("a", "交停车费", "bill", "2026-11-25"),
		todo("b", "交物业费", "bill", "2026-11-28"),
		todo("c", "交电费", "bill", "2026-11-27"),
		todo("d", "交水费", "bill", "2026-11-28"),
	}, today, morning)
	if door.Rows[0] != (BoardRow{Text: "交停车费", When: "已过期 2 天", Urgent: true}) || door.More != 1 || door.Pet != PetBuried {
		t.Fatalf("a full door board %+v", door)
	}

	if empty := DoorBoard(nil, today, morning); len(empty.Rows) != 0 || empty.Empty != "今天轻装出门" || empty.Pet != PetSleep {
		t.Fatalf("an empty door board in the morning %+v", empty)
	}
	if empty := DoorBoard(nil, today, evening); empty.Empty != "明天轻装出门" {
		t.Fatalf("an empty door board in the evening says %q", empty.Empty)
	}
}

// An empty door board turns at five; a full one stays the same picture.
func TestDoorBoardTurnsAtFive(t *testing.T) {
	today := time.Date(2026, 11, 27, 0, 0, 0, 0, time.UTC)
	morning := time.Date(2026, 11, 27, 8, 0, 0, 0, time.Local)
	evening := time.Date(2026, 11, 27, 17, 0, 0, 0, time.Local)
	if turn := DoorTurn(morning); !turn.Equal(evening) {
		t.Fatalf("turns at %v", turn)
	}
	if turn := DoorTurn(evening); !turn.IsZero() {
		t.Fatalf("turns again at %v", turn)
	}
	if DoorBoard(nil, today, morning).Key() == DoorBoard(nil, today, evening).Key() {
		t.Error("the empty board keeps its key at five")
	}
	due := []Todo{{ID: "a", Title: "交电费", Due: "2026-11-27", Scope: TodoShared, Status: TodoOpen}}
	if DoorBoard(due, today, morning).Key() != DoorBoard(due, today, evening).Key() {
		t.Error("a full board changes its key at five")
	}
	if DoorBoard(due, today, morning).Key() == TodoBoard(due, today).Key() {
		t.Error("the door and the to-do boards share a key")
	}
}
