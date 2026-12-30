package family

import (
	"strconv"
	"strings"
	"testing"
	"time"
)

// boardDay is the day the boards of these tests are of.
var boardDay = time.Date(2026, 11, 27, 0, 0, 0, 0, time.UTC)

// onBoard makes to-dos open and shared where they do not say otherwise, and
// each later one in the list added a day before the last.
func onBoard(todos ...Todo) []Todo {
	for i := range todos {
		if todos[i].Status == "" {
			todos[i].Status = TodoOpen
		}
		if todos[i].Scope == "" {
			todos[i].Scope = TodoShared
		}
		todos[i].CreatedAt = boardDay.AddDate(0, 0, -i)
	}
	return todos
}

// drawn writes a board as one line: its rows, the urgent ones with a "!",
// how many more there are and the companion.
func drawn(board Board) string {
	var line strings.Builder
	for _, row := range board.Rows {
		if row.Urgent {
			line.WriteString("!")
		}
		line.WriteString(row.Text + " " + row.When + "; ")
	}
	return line.String() + "+" + strconv.Itoa(board.More) + " " + board.Pet
}

func TestTodoBoard(t *testing.T) {
	for _, tc := range []struct {
		name, want string
		todos      []Todo
	}{
		{"nothing to do", "+0 sleep", nil},
		{"only shared, open, dated to-dos, without owner and amount", "!交电费 还有 2 天; +0 idle", []Todo{
			{Title: "交电费", Due: "2026-11-29", OwnerName: "dad", AmountCents: new(int64(100))},
			{Title: "交水费", Due: "2026-11-29", Scope: TodoPrivate},
			{Title: "交燃气费", Due: "2026-11-28", Status: TodoDone},
			{Title: "修热水器"},
		}},
		{"documents and contracts show up earlier", "续保 还有 30 天; 续租房合同 还有 45 天; 换身份证 还有 60 天; +0 idle", []Todo{
			{Title: "换身份证", Category: "id_document", Due: "2027-01-26"},
			{Title: "换护照", Category: "id_document", Due: "2027-01-27"},
			{Title: "续租房合同", Category: "contract", Due: "2027-01-11"},
			{Title: "续约", Category: "contract", Due: "2027-01-12"},
			{Title: "续保", Category: "insurance", Due: "2026-12-27"},
			{Title: "交物业费", Category: "bill", Due: "2026-12-28"},
		}},
		{"most pressing first, medical by kind only, the rest counted",
			"!已过期的 已过期 3 天; !交网费 今天截止; !一件医疗的事 还有 1 天; +2 buried", []Todo{
				{Title: "交电费", Due: "2026-11-29"},
				{Title: "交水费", Due: "2026-11-28"},
				{Title: "儿保复查", Category: "medical", Due: "2026-11-28"},
				{Title: "已过期的", Due: "2026-11-24"},
				{Title: "交网费", Due: "2026-11-27"},
			}},
		{"urgent within three days", "!交电费 还有 3 天; 交水费 还有 4 天; +0 idle", []Todo{
			{Title: "交电费", Due: "2026-11-30"},
			{Title: "交水费", Due: "2026-12-01"},
		}},
		{"snoozed past today stays off; due back today shows", "!交水费 还有 1 天; +0 idle", []Todo{
			{Title: "交电费", Due: "2026-11-28", SnoozedUntil: "2026-11-28"},
			{Title: "交水费", Due: "2026-11-28", SnoozedUntil: "2026-11-27"},
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := drawn(TodoBoard(onBoard(tc.todos...), boardDay)); got != tc.want {
				t.Errorf("board = %s\nwant    %s", got, tc.want)
			}
		})
	}
}

// A to-do screen's key is the one it had before screens had roles: changing
// how it is spelled would redraw every to-do screen once after an upgrade
// for nothing it shows. The values are main's Board.Key at 2026-12-03.
func TestTodoBoardKeyStaysAsBefore(t *testing.T) {
	for want, board := range map[string]Board{
		"f645c418c5210c2d": {Rows: []BoardRow{{Text: "交电费", When: "还有 2 天"}, {Text: "续签护照", When: "已过期 3 天", Urgent: true}},
			More: 2, Pet: PetIdle},
		"6f935a9b7468a474": {Pet: PetSleep},
	} {
		if got := board.Key(); got != want {
			t.Errorf("%+v: key %s, want %s", board, got, want)
		}
	}
}
