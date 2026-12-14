package photos

import (
	"testing"
	"time"
)

// The reminder's quota (memories_controls.PushBudget): fewer than two in
// any seven days, three days apart.
func TestTheReminderQuota(t *testing.T) {
	today := time.Date(2026, 10, 8, 0, 0, 0, 0, time.UTC)
	ago := func(days ...int) []string {
		var out []string
		for _, d := range days {
			out = append(out, today.AddDate(0, 0, -d).Format(dayLayout))
		}
		return out
	}
	for _, c := range []struct {
		sent []int
		want bool
	}{
		{nil, true},
		{[]int{1}, false},
		{[]int{2}, false},
		{[]int{3}, true},
		{[]int{6, 3}, false}, // two in the last seven days
		{[]int{7, 3}, true},  // a week ago no longer counts
		{[]int{8, 4}, true},
		{[]int{10, 7}, true},
		{[]int{0}, false}, // already today
	} {
		if got := reminderAllowed(today, ago(c.sent...)); got != c.want {
			t.Errorf("sent %v days ago: allowed %v, want %v", c.sent, got, c.want)
		}
	}
}
