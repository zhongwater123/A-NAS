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
