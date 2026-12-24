package family

import (
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strconv"
	"strings"
	"time"
)

// The board is what a shared e-ink screen shows of the family's to-dos
// (docs/specs/eink-screens.md, “看板：待办”). It reads to-dos and changes
// none; the screen outlet draws it and decides when to refresh.
const (
	// BoardRows is how many to-dos a screen lists; the rest are counted.
	BoardRows = 3
	// boardUrgentDays marks rows due within this many days, or overdue.
	boardUrgentDays = 3
	// boardMedical stands in for a medical to-do's title: the screen hangs
	// where the whole family and visitors see it.
	boardMedical = "一件医疗的事"
	// BoardEmpty is written when nothing is listed.
	BoardEmpty = "都处理完了"
)

// The companion's poses on a screen: asleep with nothing to do, waiting
// while everything fits, buried under leaves once rows are left out.
const (
	PetSleep  = "sleep"
	PetIdle   = "idle"
	PetBuried = "buried"
)

// boardLeadDays is how many days before its due date a to-do appears.
// Documents and contracts take longer to renew, so they show up earlier.
var boardLeadDays = map[string]int{"id_document": 60, "contract": 45}

const boardDefaultLeadDays = 30

// BoardRow is one listed to-do: what to do and how long is left.
type BoardRow struct {
	Text   string `json:"text"`
	When   string `json:"when"`
	Urgent bool   `json:"urgent"`
}

// Board is the to-do part of a shared screen.
type Board struct {
	Rows []BoardRow `json:"rows"`
	// More counts the to-dos that did not fit.
	More int    `json:"more"`
	Pet  string `json:"pet"`
}

// TodoBoard picks what a shared screen shows on today: open shared to-dos
// with a due date close enough, not snoozed past today, the most pressing
// first. Private to-dos never reach a shared screen.
func TodoBoard(todos []Todo, today time.Time) Board {
	lead := func(todo Todo) int {
		if days, ok := boardLeadDays[todo.Category]; ok {
			return days
		}
		return boardDefaultLeadDays
	}
	return fillBoard(pickTodos(todos, today, lead), dueWords, func(days int) bool { return days <= boardUrgentDays })
}

// listedTodo is a to-do picked for a board, with the days left until it is due.
type listedTodo struct {
	todo Todo
	days int
}

// pickTodos keeps the open shared to-dos due within lead days of today, or
// overdue, and not snoozed past today, the most pressing first.
func pickTodos(todos []Todo, today time.Time, lead func(Todo) int) []listedTodo {
	var picked []listedTodo
	for _, todo := range todos {
		if todo.Scope != TodoShared || todo.Status != TodoOpen || todo.Due == "" {
			continue
		}
		if until, ok := parseDate(todo.SnoozedUntil); ok && until.After(today) {
			continue
		}
		due, ok := parseDate(todo.Due)
		if !ok {
			continue
		}
		if days := int(due.Sub(today).Hours() / 24); days <= lead(todo) {
			picked = append(picked, listedTodo{todo, days})
		}
	}
	slices.SortStableFunc(picked, func(a, b listedTodo) int {
		return cmp.Or(cmp.Compare(a.days, b.days), cmp.Compare(a.todo.CreatedAt.UnixNano(), b.todo.CreatedAt.UnixNano()),
			strings.Compare(a.todo.ID, b.todo.ID))
	})
	return picked
}

// fillBoard lists the first BoardRows picked to-dos, says how long is left
// with words, marks the urgent ones, counts the rest and poses the companion.
// A medical to-do is written as its kind only.
func fillBoard(picked []listedTodo, words func(int) string, urgent func(int) bool) Board {
	board := Board{Rows: []BoardRow{}, Pet: PetSleep}
	for i, item := range picked {
		if i == BoardRows {
			board.More = len(picked) - BoardRows
			break
		}
		text := item.todo.Title
		if item.todo.Category == "medical" {
			text = boardMedical
		}
		board.Rows = append(board.Rows, BoardRow{Text: text, When: words(item.days), Urgent: urgent(item.days)})
	}
	switch {
	case board.More > 0:
		board.Pet = PetBuried
	case len(board.Rows) > 0:
		board.Pet = PetIdle
	}
	return board
}

// dueWords says how long is left, as the to-do window and reminders do.
func dueWords(days int) string {
	switch {
	case days < 0:
		return "已过期 " + strconv.Itoa(-days) + " 天"
	case days == 0:
		return "今天截止"
	}
	return "还有 " + strconv.Itoa(days) + " 天"
}

// Key names what the board says: the same words give the same key, across
// restarts, so a screen is not redrawn when nothing it shows has changed.
// The time of the update is left out on purpose.
func (b Board) Key() string { return b.key("todo", "") }

// key names a board of a kind; extra is anything else on its picture.
func (b Board) key(kind, extra string) string {
	var text strings.Builder
	text.WriteString(kind + "\n")
	for _, row := range b.Rows {
		text.WriteString(row.Text + "\x1f" + row.When + "\x1f" + strconv.FormatBool(row.Urgent) + "\n")
	}
	text.WriteString(strconv.Itoa(b.More) + "\n" + b.Pet)
	if extra != "" {
		text.WriteString("\n" + extra)
	}
	return pictureKey(text.String())
}

// WithNotice names a picture with key and a notice at its bottom left, such
// as NAS 需要管理员看一下; no notice leaves the key as it is.
func WithNotice(key, notice string) string {
	if notice == "" {
		return key
	}
	return pictureKey(key + "\n" + notice)
}

// pictureKey is the key of a picture's words: 16 hex digits, the same words
// giving the same key across restarts.
func pictureKey(words string) string {
	sum := sha256.Sum256([]byte(words))
	return hex.EncodeToString(sum[:8])
}
