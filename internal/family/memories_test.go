package family

import (
	"context"
	"fmt"
	"slices"
	"testing"
	"time"
)

func date(value string) time.Time {
	parsed, ok := parseDate(value)
	if !ok {
		panic(value)
	}
	return parsed
}

// A baby's memory days are 满月, every full month before the first
// birthday, 百天, 周岁 and the later birthdays; each stays a week.
func TestABabysMemoryDays(t *testing.T) {
	for _, c := range []struct {
		birth, today, key, title, why, from, to string
	}{
		{"2026-03-15", "2026-04-15", "month-1", "满月", "出生后的第一个月", "2026-03-15", "2026-04-15"},
		{"2026-03-15", "2026-04-21", "month-1", "满月", "出生后的第一个月", "2026-03-15", "2026-04-15"},
		{"2026-03-15", "2026-04-22", "", "", "", "", ""},
		{"2026-03-15", "2026-06-15", "month-3", " 3 个月了", "出生后第 3 个月", "2026-05-15", "2026-06-15"},
		{"2026-03-15", "2026-06-20", "month-3", " 3 个月了", "出生后第 3 个月", "2026-05-15", "2026-06-15"},
		{"2026-03-15", "2026-06-22", "day-100", "百天", "出生后的一百天", "2026-03-15", "2026-06-22"},
		{"2026-03-15", "2026-06-29", "", "", "", "", ""},
		{"2026-03-15", "2027-02-15", "month-11", " 11 个月了", "出生后第 11 个月", "2027-01-15", "2027-02-15"},
		{"2026-03-15", "2027-03-15", "year-1", "周岁", "出生后的第一年", "2026-03-15", "2027-03-15"},
		{"2026-03-15", "2028-03-16", "birthday-2", " 2 岁生日", "1 岁到 2 岁这一年", "2027-03-15", "2028-03-15"},
		{"2026-01-31", "2026-02-28", "month-1", "满月", "出生后的第一个月", "2026-01-31", "2026-02-28"},
		{"2026-03-15", "2026-03-10", "", "", "", "", ""},
	} {
		day, ok := latestMemoryDay(date(c.birth), date(c.today))
		if c.key == "" {
			if ok {
				t.Errorf("born %s, on %s: %+v; want none", c.birth, c.today, day)
			}
			continue
		}
		if !ok || day.Key != c.key || day.Title != c.title || day.Why != c.why ||
			day.From.Format(dateLayout) != c.from || day.To.Format(dateLayout) != c.to {
			t.Errorf("born %s, on %s: %+v, %v; want %s %q %q from %s to %s", c.birth, c.today, day, ok,
				c.key, c.title, c.why, c.from, c.to)
		}
	}
}

func spanCount(f *fixture) int {
	f.photos.mu.Lock()
	defer f.photos.mu.Unlock()
	return len(f.photos.spans)
}

// On a memory day the first member who asks has the photo service pick the
// channel's photos of the span, with their own session; the pick is kept,
// and every member is shown the picks they can see.
func TestABabysMemoryIsPickedOnceAndShownToTheFamily(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	first := f.family(t)
	second := must(f.store.AddBaby(ctx, mom, BabyFields{Name: "二宝", Sex: "male", BirthDate: "2026-09-29"}))
	month := []string{"a", "b", "c", "d", "e"}
	for i, id := range month {
		f.photos.add(id, at("2026-10-0"+string(rune('1'+i))+" 09:00"), true)
	}
	f.photos.add("before-birth", at("2026-09-20 09:00"), true)
	f.photos.add("today", at("2026-10-29 08:00"), true)
	f.photos.photos["clip"] = Photo{ID: "clip", TakenAt: at("2026-10-10 09:00"), Video: true, Shared: true}
	must(f.store.AddRecord(ctx, mom, second.ID, RecordInput{Kind: KindPhotos,
		Photos: append(slices.Clone(month), "before-birth", "today", "clip")}))
	for _, id := range []string{"f", "g", "h"} {
		f.photos.add(id, at("2026-10-12 09:00"), true)
	}
	must(f.store.AddRecord(ctx, mom, first.ID, RecordInput{Kind: KindPhotos, Photos: []string{"f", "g", "h"}}))

	got := must(f.store.Memories(ctx, dad))
	if len(got) != 1 {
		t.Fatalf("memories = %+v; want 二宝's 满月 alone", got)
	}
	memory := got[0]
	if memory.BabyID != second.ID || memory.Key != "baby:"+second.ID+":month-1" || memory.Day != "2026-10-29" || !memory.Today ||
		memory.Title != "二宝满月" || memory.Why != "出生后的第一个月" || !slices.Equal(memory.Photos, month) || memory.CoverID != "e" {
		t.Fatalf("memory = %+v", memory)
	}
	asked := f.photos.spans[0]
	if asked.actor != dad.AccountID || asked.from.Format(dateLayout) != "2026-09-29" || asked.to.Format(dateLayout) != "2026-10-29" ||
		slices.Contains(asked.ids, "before-birth") || slices.Contains(asked.ids, "f") || slices.Contains(asked.ids, "clip") {
		t.Fatalf("asked the photo service %+v", asked)
	}

	// Kept: another member is shown it without another pick.
	if again := must(f.store.Memories(ctx, mom)); len(again) != 1 || !slices.Equal(again[0].Photos, month) || spanCount(f) != 1 {
		t.Fatalf("mom's memories = %+v after %d picks", again, spanCount(f))
	}
	// Each is shown the picks they can see; the cover is one of them.
	f.photos.trash("c", true)
	f.photos.trash("e", true)
	if seen := must(f.store.Memories(ctx, mom)); len(seen) != 1 || !slices.Equal(seen[0].Photos, []string{"a", "b", "d"}) ||
		seen[0].CoverID != "a" {
		t.Fatalf("with two picks trashed: %+v", seen)
	}
	f.photos.trash("d", true)
	if seen := must(f.store.Memories(ctx, mom)); len(seen) != 0 {
		t.Fatalf("two picks left still show: %+v", seen)
	}
	for _, id := range []string{"c", "d", "e"} {
		f.photos.trash(id, false)
	}

	// The rest of the week it stays in the channel, not as today's.
	f.now = f.now.AddDate(0, 0, 6)
	if later := must(f.store.Memories(ctx, mom)); len(later) != 1 || later[0].Today || spanCount(f) != 1 {
		t.Fatalf("six days later: %+v", later)
	}
	f.now = f.now.AddDate(0, 0, 1)
	if gone := must(f.store.Memories(ctx, mom)); len(gone) != 0 {
		t.Fatalf("a week later: %+v", gone)
	}
	f.now = f.now.AddDate(0, 0, -7)

	// A new birth date is a new day and a new pick.
	must(f.store.UpdateBaby(ctx, mom, second.ID, BabyFields{Name: "二宝", Sex: "male", BirthDate: "2026-09-28", Version: second.Version}))
	if moved := must(f.store.Memories(ctx, mom)); len(moved) != 1 || moved[0].Day != "2026-10-28" || spanCount(f) != 2 {
		t.Fatalf("born a day earlier: %+v after %d picks", moved, spanCount(f))
	}

	_, err := f.store.Memories(ctx, tenant)
	wantErr(t, err, ErrNotMember)
	f.photos.down = true
	_, err = f.store.Memories(ctx, mom)
	wantErr(t, err, ErrPhotosUnavailable)
}

// A day with nothing to pick is asked again an hour later, when photos of
// the day may have been added; fewer than three channel photos are not
// asked about at all.
func TestADayWithNothingToPickIsAskedAgainLater(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.family(t)
	baby := must(f.store.AddBaby(ctx, mom, BabyFields{Name: "二宝", Sex: "male", BirthDate: "2026-09-29"}))
	f.photos.add("a", at("2026-10-03 09:00"), true)
	f.photos.add("b", at("2026-10-04 09:00"), true)
	must(f.store.AddRecord(ctx, mom, baby.ID, RecordInput{Kind: KindPhotos, Photos: []string{"a", "b"}}))
	if got := must(f.store.Memories(ctx, mom)); len(got) != 0 || spanCount(f) != 0 {
		t.Fatalf("two channel photos: %+v after %d picks", got, spanCount(f))
	}

	f.photos.add("c", at("2026-10-05 09:00"), true)
	must(f.store.AddRecord(ctx, mom, baby.ID, RecordInput{Kind: KindPhotos, Photos: []string{"c"}}))
	f.photos.trash("c", true) // the photo service sees two in the span
	if got := must(f.store.Memories(ctx, mom)); len(got) != 0 || spanCount(f) != 1 {
		t.Fatalf("nothing to pick: %+v after %d picks", got, spanCount(f))
	}
	f.photos.trash("c", false)
	if got := must(f.store.Memories(ctx, mom)); len(got) != 0 || spanCount(f) != 1 {
		t.Fatalf("within the hour: %+v after %d picks", got, spanCount(f))
	}
	f.now = f.now.Add(memoryRetry)
	if got := must(f.store.Memories(ctx, mom)); len(got) != 1 || spanCount(f) != 2 {
		t.Fatalf("an hour later: %+v after %d picks", got, spanCount(f))
	}
}

// While the photo service picks no babies' memories, nothing is kept and a
// kept memory is not shown: the day's memory comes on the first read after
// they are turned on, and goes on the first read after they are off.
func TestADayIsNotKeptWhileTheMemoriesAreOff(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	f.family(t)
	baby := must(f.store.AddBaby(ctx, mom, BabyFields{Name: "二宝", Sex: "male", BirthDate: "2026-09-29"}))
	for i, id := range []string{"a", "b", "c"} {
		f.photos.add(id, at(fmt.Sprintf("2026-10-0%d 09:00", i+3)), true)
	}
	must(f.store.AddRecord(ctx, mom, baby.ID, RecordInput{Kind: KindPhotos, Photos: []string{"a", "b", "c"}}))
	f.photos.off = true
	for range 2 {
		if got := must(f.store.Memories(ctx, mom)); len(got) != 0 {
			t.Fatalf("memories while off: %+v", got)
		}
	}
	if spanCount(f) != 2 {
		t.Fatalf("asked %d times while off, want each read", spanCount(f))
	}
	f.photos.off = false
	if got := must(f.store.Memories(ctx, mom)); len(got) != 1 || !slices.Equal(got[0].Photos, []string{"a", "b", "c"}) {
		t.Fatalf("turned on: %+v", got)
	}
	f.photos.off = true
	if got := must(f.store.Memories(ctx, mom)); len(got) != 0 {
		t.Fatalf("kept, turned off again: %+v", got)
	}
	f.photos.off = false
	if got := must(f.store.Memories(ctx, mom)); len(got) != 1 || spanCount(f) != 3 || f.photos.probes != 2 {
		t.Fatalf("on again: %+v after %d picks and %d probes; want the kept one", got, spanCount(f), f.photos.probes)
	}
}
