package activity

import (
	"fmt"
	"math/rand/v2"
	"slices"
	"sort"
	"testing"
)

func mergeBySort(limit int, pages ...[]Event) (events []Event, more bool) {
	for _, page := range pages {
		events = append(events, page...)
	}
	sort.SliceStable(events, func(i, j int) bool { return events[i].Key.Less(events[j].Key) })
	if len(events) > limit {
		return events[:limit], true
	}
	return events, false
}

func TestLimitedMergeMatchesStableSort(t *testing.T) {
	rng := rand.New(rand.NewPCG(1, 2))
	for range 300 {
		limit := 1 + rng.IntN(200)
		pages := make([][]Event, rng.IntN(7))
		original := make([][]Event, len(pages))
		for i := range pages {
			for n := rng.IntN(limit + 2); n > 0; n-- {
				// Repeated keys exercise stable order across/within sources.
				key := Cursor{At: fmt.Sprintf("%02d", rng.IntN(17)), ID: fmt.Sprintf("%02d", rng.IntN(11))}
				pages[i] = append(pages[i], Event{Key: key, Detail: fmt.Sprintf("%d:%d", i, n)})
			}
			sort.SliceStable(pages[i], func(a, b int) bool { return pages[i][a].Key.Less(pages[i][b].Key) })
			original[i] = slices.Clone(pages[i])
		}
		want, wantMore := mergeBySort(limit, pages...)
		got, more := Merge(limit, pages...)
		if !slices.Equal(got, want) || more != wantMore {
			t.Fatalf("merge mismatch for %d pages, limit %d: got %d rows and more=%t, want %d rows and more=%t",
				len(pages), limit, len(got), more, len(want), wantMore)
		}
		if len(got) > 0 {
			got[0].Detail = "changed"
		}
		for i, page := range pages {
			if !slices.Equal(page, original[i]) {
				t.Fatalf("merge mutated source %d", i)
			}
		}
	}
}
