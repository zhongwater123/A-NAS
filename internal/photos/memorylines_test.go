package photos

import (
	"testing"
	"time"
)

func TestDateSpanSaysTheDaysAsAReaderDoes(t *testing.T) {
	day := func(y int, m time.Month, d int) time.Time { return time.Date(y, m, d, 9, 0, 0, 0, time.UTC) }
	for _, c := range []struct {
		first, last time.Time
		want        string
	}{
		{day(2023, 10, 8), day(2023, 10, 8), "2023 年 10 月 8 日"},
		{day(2023, 10, 8), time.Time{}, "2023 年 10 月 8 日"},
		{day(2023, 10, 8), day(2023, 10, 10), "2023 年 10 月 8–10 日"},
		{day(2023, 9, 29), day(2023, 10, 2), "2023 年 9 月 29 日–10 月 2 日"},
		{day(2023, 12, 30), day(2024, 1, 2), "2023 年 12 月 30 日–2024 年 1 月 2 日"},
	} {
		if got := dateSpan(c.first, c.last); got != c.want {
			t.Errorf("dateSpan(%v, %v) = %q, want %q", c.first, c.last, got, c.want)
		}
	}
}
