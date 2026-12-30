package domain_test

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

func TestVenusNameFromCurrentNames(t *testing.T) {
	long := strings.Repeat("雪", 60)
	for _, c := range []struct {
		folder string
		taken  []string
		want   string
	}{
		{"", nil, "新的旅行 1"},
		{"", []string{"新的旅行 1", "新的旅行 3", "新的旅行 7 精剪", "新的旅行 +8"}, "新的旅行 4"},
		{"", []string{"新的旅行 099"}, "新的旅行 100"},
		{"", []string{"新的旅行 18446744073709551615"}, "新的旅行 18446744073709551616"},
		{"周末旅行", nil, "周末旅行"},
		{"周末旅行", []string{"周末旅行", "周末旅行 3"}, "周末旅行 4"},
		{"11月2日至7日·6天", []string{"11月2日至7日·6天"}, "11月2日至7日·6天 2"},
		{long + "远", nil, long},
		{long, []string{long, strings.Repeat("雪", 58) + " 2"}, strings.Repeat("雪", 58) + " 3"},
	} {
		taken := make(map[string]bool)
		for _, name := range c.taken {
			taken[name] = true
		}
		if got := domain.VenusName(c.folder, taken); got != c.want {
			t.Errorf("name for %q with %v = %q, want %q", c.folder, c.taken, got, c.want)
		}
	}
}

func TestVenusShotName(t *testing.T) {
	shanghai := time.FixedZone("CST", 8*3600)
	now := time.Date(2026, 12, 30, 9, 0, 0, 0, shanghai)
	for _, c := range []struct {
		name  string
		taken []string
		want  string
	}{
		{"one day", []string{"2026-11-02T09:00:00+08:00", "2026-11-02T20:00:00+08:00"}, "11月2日"},
		{"a month, in any order", []string{"2026-11-07T09:00:00+08:00", "2026-11-02T09:00:00+08:00", "2026-11-03T09:00:00+08:00"}, "11月2日至7日·3天"},
		{"two months", []string{"2026-11-30T09:00:00+08:00", "2026-12-01T09:00:00+08:00"}, "11月30日至12月1日·2天"},
		{"two years", []string{"2025-12-30T09:00:00+08:00", "2026-01-02T09:00:00+08:00"}, "2025年12月30日至2026年1月2日·2天"},
		{"a day of another year", []string{"2025-11-02T09:00:00+08:00"}, "2025年11月2日"},
		{"days of another year", []string{"2025-10-31T09:00:00+08:00", "2025-11-02T09:00:00+08:00"}, "2025年10月31日至11月2日·2天"},
		{"the same month of two years", []string{"2025-11-02T09:00:00+08:00", "2026-11-02T09:00:00+08:00"}, "2025年11月2日至2026年11月2日·2天"},
		{"UTC is the member's day", []string{"2026-11-06T15:59:59Z", "2026-11-06T16:00:00Z"}, "11月6日至7日·2天"},
		{"UTC past the member's new year", []string{"2025-12-31T16:30:00.000Z"}, "1月1日"},
		{"an offset is the day where it was shot", []string{"2026-11-02T00:30:00+13:00", "2026-11-02T23:30:00-05:00"}, "11月2日"},
		{"times not to be trusted are left out", []string{"1970-01-01T00:00:00Z", "2000-01-01T00:00:00+08:00", "2027-05-01T09:00:00+08:00", "", "2026-11-02T09:00:00+08:00"}, "11月2日"},
		{"none to go by", []string{"1904-01-01T00:00:00Z", "2031-01-01T00:00:00Z"}, ""},
		{"no videos read", nil, ""},
	} {
		if got := domain.VenusShotName(c.taken, shanghai, now); got != c.want {
			t.Errorf("%s: %q, want %q", c.name, got, c.want)
		}
	}
}

func TestAVenusFileIsCheckedAsTheContractSays(t *testing.T) {
	at := time.Date(2026, 11, 2, 9, 0, 0, 0, time.UTC)
	zero, wide := 0, 1920
	for _, c := range []struct {
		name string
		file domain.VenusLocalFile
		want error
	}{
		{"a file", domain.VenusLocalFile{Name: "a.mov", Size: 1, ModifiedAt: at, Width: &wide, TakenAt: "2026-11-02T09:00:00+08:00"}, nil},
		{"4 GiB", domain.VenusLocalFile{Name: "a.mov", Size: domain.MaxVenusFileBytes, ModifiedAt: at}, nil},
		{"past 4 GiB", domain.VenusLocalFile{Name: "a.mov", Size: domain.MaxVenusFileBytes + 1, ModifiedAt: at}, domain.ErrFileTooLarge},
		{"no name", domain.VenusLocalFile{Size: 1, ModifiedAt: at}, domain.ErrInvalid},
		{"empty", domain.VenusLocalFile{Name: "a.mov", ModifiedAt: at}, domain.ErrInvalid},
		{"no time", domain.VenusLocalFile{Name: "a.mov", Size: 1}, domain.ErrInvalid},
		{"no width", domain.VenusLocalFile{Name: "a.mov", Size: 1, ModifiedAt: at, Width: &zero}, domain.ErrInvalid},
		{"not a time", domain.VenusLocalFile{Name: "a.mov", Size: 1, ModifiedAt: at, TakenAt: "yesterday"}, domain.ErrInvalid},
		{"a NUL", domain.VenusLocalFile{Name: "a\x00.mov", Size: 1, ModifiedAt: at}, domain.ErrInvalid},
	} {
		if got := c.file.Check(); !errors.Is(got, c.want) {
			t.Errorf("%s: Check = %v, want %v", c.name, got, c.want)
		}
	}
}

func TestAnAutomaticAspectFollowsMostOfTheSelectedFiles(t *testing.T) {
	landscape, portrait := [2]int{1920, 1080}, [2]int{1080, 1920}
	for _, c := range []struct {
		sides [][2]int
		want  string
	}{
		{[][2]int{portrait, portrait, landscape}, domain.VenusPortrait},
		{[][2]int{portrait, landscape}, domain.VenusLandscape},
		{[][2]int{{1080, 1080}}, domain.VenusLandscape},
		{nil, domain.VenusLandscape},
	} {
		if got := domain.VenusAspect(c.sides); got != c.want {
			t.Errorf("VenusAspect(%v) = %s, want %s", c.sides, got, c.want)
		}
	}
}
