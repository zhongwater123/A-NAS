package family

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"strconv"
	"strings"
	"time"
)

// The morning page (docs/specs/eink-screens.md, “早上的今天一页”): from the
// end of the night until MorningUntil a shared screen shows the day, the
// most pressing to-do and what happened yesterday, then goes back to the
// board. Like the board it reads to-dos and changes none.
const (
	// MorningFrom and MorningUntil are the hours the page shows, local time;
	// the night ends at MorningFrom, so a screen's first picture of the day
	// is this page.
	MorningFrom  = 7
	MorningUntil = 9
	// morningNothing is written when no to-do is on the board.
	morningNothing = "今天没有要办的事"
	// morningQuiet is the yesterday line when nothing was done or added.
	morningQuiet = "家里没有新事"
)

// InMorning tells whether the morning page shows at now.
func InMorning(now time.Time) bool {
	return now.Hour() >= MorningFrom && now.Hour() < MorningUntil
}

// MorningPage is what the morning page says.
type MorningPage struct {
	// Date is like 11月30日 and Weekday like 周一.
	Date    string `json:"date"`
	Weekday string `json:"weekday"`
	// Term is the solar term falling on the day, such as 冬至, or empty.
	Term string `json:"term"`
	// Lines are what is on today: the most pressing to-do and how many more.
	Lines []string `json:"lines"`
	// Urgent marks the first line as due within three days, or overdue.
	Urgent bool `json:"urgent"`
	// Yesterday says what was done and added yesterday.
	Yesterday string `json:"yesterday"`
	Pet       string `json:"pet"`
}

// Yesterday is what happened to the shared to-dos yesterday.
type Yesterday struct {
	// Done are the titles of those marked done; a medical one's is empty,
	// so it is counted but not named.
	Done []string
	// Added counts those added and still open.
	Added int
}

// Morning writes the morning page of today from the board the screen
// would show and what happened yesterday.
func Morning(board Board, yesterday Yesterday, today time.Time) MorningPage {
	page := MorningPage{
		Date:    strconv.Itoa(int(today.Month())) + "月" + strconv.Itoa(today.Day()) + "日",
		Weekday: "周" + string([]rune("日一二三四五六")[today.Weekday()]),
		Term:    solarTerm(today),
		Lines:   []string{morningNothing},
		Pet:     board.Pet,
	}
	if len(board.Rows) > 0 {
		first := board.Rows[0]
		page.Lines = []string{first.Text + " " + first.When}
		page.Urgent = first.Urgent
		if more := len(board.Rows) - 1 + board.More; more > 0 {
			page.Lines = append(page.Lines, "另有 "+strconv.Itoa(more)+" 件待办")
		}
	}
	var parts []string
	switch {
	case len(yesterday.Done) == 1 && yesterday.Done[0] != "":
		parts = append(parts, "办完"+yesterday.Done[0])
	case len(yesterday.Done) > 0:
		parts = append(parts, "办完 "+strconv.Itoa(len(yesterday.Done))+" 件")
	}
	if yesterday.Added > 0 {
		parts = append(parts, "新来 "+strconv.Itoa(yesterday.Added)+" 件")
	}
	page.Yesterday = strings.Join(parts, "，")
	if page.Yesterday == "" {
		page.Yesterday = morningQuiet
	}
	return page
}

// Key names what the page says, as Board.Key does for the board.
func (p MorningPage) Key() string {
	text := strings.Join([]string{"morning", p.Date, p.Weekday, p.Term, strings.Join(p.Lines, "\x1f"),
		strconv.FormatBool(p.Urgent), p.Yesterday, p.Pet}, "\n")
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:8])
}

// ScreenYesterday tells what happened to the shared to-dos yesterday, by the
// NAS's calendar. Those marked done are read from the activity log, once
// each in the order they were first marked, so one opened again this
// morning still counts; a medical one is counted without its title. Those
// added are counted if they are still open.
func (s *Store) ScreenYesterday(ctx context.Context) (Yesterday, error) {
	now := s.now()
	start := time.Date(now.Year(), now.Month(), now.Day()-1, 0, 0, 0, 0, now.Location())
	from, until := formatTime(start), formatTime(start.AddDate(0, 0, 1))
	rows, err := s.db.QueryContext(ctx, `SELECT t.title, t.category FROM audit_events a JOIN todos t ON t.id = a.resource_id
WHERE a.resource_type = 'todo' AND a.action = 'family.todo_done' AND a.occurred_at >= ? AND a.occurred_at < ?
  AND t.viewer_id = ''
GROUP BY t.id ORDER BY min(a.occurred_at), t.id`, from, until)
	if err != nil {
		return Yesterday{}, err
	}
	defer func() { _ = rows.Close() }()
	yesterday := Yesterday{Done: []string{}}
	for rows.Next() {
		var title, category string
		if err := rows.Scan(&title, &category); err != nil {
			return Yesterday{}, err
		}
		if category == "medical" {
			title = ""
		}
		yesterday.Done = append(yesterday.Done, title)
	}
	if err := rows.Err(); err != nil {
		return Yesterday{}, err
	}
	err = s.db.QueryRowContext(ctx, `SELECT count(*) FROM todos
WHERE viewer_id = '' AND status = ? AND created_at >= ? AND created_at < ?`, TodoOpen, from, until).Scan(&yesterday.Added)
	return yesterday, err
}

// solarTerms are the days the 24 solar terms fall on in Beijing time,
// 小寒 first, as MMDD. They were computed with Meeus's low-precision solar
// longitude and checked one by one against the Hong Kong Observatory's
// Gregorian–lunar calendar tables for 2026–2030 (the prototype's jieqi.py).
// A year not listed shows no term.
var solarTerms = map[int]string{
	2026: "0105 0120 0204 0218 0305 0320 0405 0420 0505 0521 0605 0621 0707 0723 0807 0823 0907 0923 1008 1023 1107 1122 1207 1222",
	2027: "0105 0120 0204 0219 0306 0321 0405 0420 0506 0521 0606 0621 0707 0723 0808 0823 0908 0923 1008 1023 1107 1122 1207 1222",
	2028: "0106 0120 0204 0219 0305 0320 0404 0419 0505 0520 0605 0621 0706 0722 0807 0822 0907 0922 1008 1023 1107 1122 1206 1221",
	2029: "0105 0120 0203 0218 0305 0320 0404 0420 0505 0521 0605 0621 0707 0722 0807 0823 0907 0923 1008 1023 1107 1122 1207 1221",
	2030: "0105 0120 0204 0218 0305 0320 0405 0420 0505 0521 0605 0621 0707 0723 0807 0823 0907 0923 1008 1023 1107 1122 1207 1222",
}

var solarTermNames = strings.Fields("小寒 大寒 立春 雨水 惊蛰 春分 清明 谷雨 立夏 小满 芒种 夏至 小暑 大暑 立秋 处暑 白露 秋分 寒露 霜降 立冬 小雪 大雪 冬至")

// solarTerm is the solar term falling on day, or empty.
func solarTerm(day time.Time) string {
	md := day.Format("0102")
	for i, date := range strings.Fields(solarTerms[day.Year()]) {
		if date == md {
			return solarTermNames[i]
		}
	}
	return ""
}
