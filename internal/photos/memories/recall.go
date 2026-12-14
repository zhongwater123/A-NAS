package memories

import (
	"cmp"
	"fmt"
	"maps"
	"slices"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos/places"
)

// This file is the offline experiment's recall (ai/eval/memories_recall.py)
// and R5's trips (ai/eval/memories_trips.library_trips, without the
// destinations, which only the titles need).

// Recall's rules.
const (
	EventGap        = 6 * time.Hour
	DayStarts       = 4 * time.Hour
	Overlap         = 0.5
	PersonMinPhotos = 20
	RecentDays      = 90
	RecentMin       = 8
	TogetherMin     = 6
	YearsMin        = 3
	ThemeMin        = 10
	// R5 (memories_trips).
	HomeShare    = 0.15
	HomeMonths   = 6
	MinHomeDays  = 10
	AwayKM       = 10.0
	TripGapDays  = 3
	TripMinPhoto = 20
	TripMinDays  = 2
)

// Themes are R4's calibrated labels fit for memories (memories_recall.THEMES).
var Themes = []string{"snow", "sea", "cake", "kite", "surfboard", "skateboard", "frisbee", "baseball", "tennis", "boat"}

// Priority is R6's order: the more certain the date anchor, the higher.
var Priority = []string{"on_this_day", "trip", "event", "person", "theme"}

// Date is a calendar day, at midnight UTC.
type Date = time.Time

// DateOf is the calendar day of a wall-clock time.
func DateOf(t time.Time) Date { return time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, time.UTC) }

// Days is b - a in whole days.
func Days(a, b Date) int { return int(b.Sub(a).Hours() / 24) }

// StoryDay is the day a moment belongs to: a day starts at 04:00 (R2).
func StoryDay(t time.Time) Date { return DateOf(t.Add(-DayStarts)) }

func monthDay(d Date) (time.Month, int) {
	if d.Month() == time.February && d.Day() == 29 {
		return time.February, 28
	}
	return d.Month(), d.Day()
}

// timed is the photos with a capture time, oldest first, ties by key.
func timed(photos []*Photo) []*Photo {
	var out []*Photo
	for _, p := range photos {
		if p.Timed() {
			out = append(out, p)
		}
	}
	slices.SortStableFunc(out, byTime)
	return out
}

// Events is R1 with the fixed gap (memories_recall.events).
func Events(photos []*Photo) [][]*Photo {
	ordered := timed(photos)
	var out [][]*Photo
	for i, p := range ordered {
		if i == 0 || p.TakenAt.Sub(ordered[i-1].TakenAt) >= EventGap {
			out = append(out, nil)
		}
		out[len(out)-1] = append(out[len(out)-1], p)
	}
	return out
}

// EventKey is R1's story key: the first photo's capture time to the minute.
func EventKey(event []*Photo) string {
	return "event:" + event[0].TakenAt.Format("2006-01-02T15:04")
}

// onThisDay is R2: past years' photos whose story day falls on today's month
// and day, by year, years in ascending order.
func onThisDay(photos []*Photo, today Date) ([]int, map[int][]*Photo) {
	m, d := monthDay(today)
	years := map[int][]*Photo{}
	var order []int
	for _, p := range timed(photos) {
		day := StoryDay(p.TakenAt)
		if pm, pd := monthDay(day); day.Year() < today.Year() && pm == m && pd == d {
			if _, ok := years[day.Year()]; !ok {
				order = append(order, day.Year())
			}
			years[day.Year()] = append(years[day.Year()], p)
		}
	}
	return order, years
}

// OnThisDayKey is R2's story key.
func OnThisDayKey(day Date, year int) string {
	return fmt.Sprintf("on_this_day:%02d-%02d:%d", int(day.Month()), day.Day(), year)
}

// overlap is the intersection over union of two stories' picks.
func overlap(a, b []string) float64 {
	set := make(map[string]bool, len(a))
	for _, k := range a {
		set[k] = true
	}
	union := map[string]bool{}
	inter := 0
	seen := map[string]bool{}
	for _, k := range b {
		if seen[k] {
			continue
		}
		seen[k] = true
		if set[k] {
			inter++
		}
	}
	maps.Copy(union, set)
	maps.Copy(union, seen)
	if len(union) == 0 {
		return 0
	}
	return float64(inter) / float64(len(union))
}

// Trip is one R5 trip of a library.
type Trip struct {
	Key        string
	Start, End time.Time
	Photos     []string
}

func monthIndex(d Date) int { return d.Year()*12 + int(d.Month()) - 1 }

// homeCities is memories_trips.home_cities: {month: home place IDs}.
func homeCities(daysByPlace map[int]map[Date]bool) map[int]map[int]bool {
	byMonth := map[int]map[int]map[Date]bool{}
	for place, days := range daysByPlace {
		for day := range days {
			month := monthIndex(day)
			if byMonth[month] == nil {
				byMonth[month] = map[int]map[Date]bool{}
			}
			if byMonth[month][place] == nil {
				byMonth[month][place] = map[Date]bool{}
			}
			byMonth[month][place][day] = true
		}
	}
	homes := map[int]map[int]bool{}
	if len(byMonth) == 0 {
		return homes
	}
	months := slices.Collect(maps.Keys(byMonth))
	first, last := slices.Min(months), slices.Max(months)
	for month := first; month <= last; month++ {
		window := map[int]map[Date]bool{}
		located := map[Date]bool{}
		for other := month - HomeMonths; other <= month+HomeMonths; other++ {
			for place, days := range byMonth[other] {
				if window[place] == nil {
					window[place] = map[Date]bool{}
				}
				for d := range days {
					window[place][d] = true
					located[d] = true
				}
			}
		}
		home := map[int]bool{}
		if len(located) >= MinHomeDays {
			for place, days := range window {
				if float64(len(days)) >= HomeShare*float64(len(located)) {
					home[place] = true
				}
			}
		}
		homes[month] = home
	}
	return homes
}

// Trips is R5 for one library (memories_trips.library_trips): runs of photos
// away from every home city. index finds a photo's place.
func Trips(photos []*Photo, index *places.Index) []Trip {
	return locate(photos, index).trips()
}

// located is where a library's timed photos were taken: each photo's
// nearest place and the home cities by month.
type located struct {
	ordered []*Photo
	placeOf map[string]places.Place
	homes   map[int]map[int]bool
	byID    map[int]places.Place
}

func locate(photos []*Photo, index *places.Index) *located {
	l := &located{ordered: timed(photos), placeOf: map[string]places.Place{}, byID: map[int]places.Place{}}
	daysByPlace := map[int]map[Date]bool{}
	for _, p := range l.ordered {
		if p.Lat == nil || p.Lon == nil || index == nil {
			continue
		}
		place, _, ok := index.Nearest(*p.Lat, *p.Lon, places.DefaultRadiusKM, "")
		if !ok {
			continue
		}
		l.placeOf[p.Key] = place
		l.byID[place.ID] = place
		if daysByPlace[place.ID] == nil {
			daysByPlace[place.ID] = map[Date]bool{}
		}
		daysByPlace[place.ID][DateOf(p.TakenAt)] = true
	}
	l.homes = homeCities(daysByPlace)
	return l
}

// trips is Trips over the located photos.
func (l *located) trips() []Trip {
	ordered, homes := l.ordered, l.homes
	state := func(p *Photo) string {
		if p.Lat == nil || p.Lon == nil {
			return ""
		}
		home := homes[monthIndex(DateOf(p.TakenAt))]
		if len(home) == 0 {
			return "unknown"
		}
		if place, ok := l.placeOf[p.Key]; ok && home[place.ID] {
			return "home"
		}
		for id := range home {
			c := l.byID[id]
			if places.HaversineKM(*p.Lat, *p.Lon, c.Lat, c.Lon) <= AwayKM {
				return "home"
			}
		}
		return "away"
	}
	var found []Trip
	var run []*Photo
	lastAway := -1
	closeRun := func() {
		if lastAway < 0 {
			return
		}
		members := run[:lastAway+1]
		start, end := members[0].TakenAt, members[len(members)-1].TakenAt
		days := Days(DateOf(start), DateOf(end)) + 1
		if len(members) >= TripMinPhoto && days >= TripMinDays {
			keys := make([]string, len(members))
			for i, p := range members {
				keys[i] = p.Key
			}
			found = append(found, Trip{Key: "trip:" + start.Format("2006-01-02"), Start: start, End: end, Photos: keys})
		}
	}
	var previous time.Time
	for _, p := range ordered {
		if len(run) > 0 && !previous.IsZero() && Days(DateOf(previous), DateOf(p.TakenAt))-1 >= TripGapDays {
			closeRun()
			run, lastAway = nil, -1
		}
		switch state(p) {
		case "away":
			run = append(run, p)
			lastAway = len(run) - 1
		case "":
			if len(run) > 0 {
				run = append(run, p)
			}
		default:
			closeRun()
			run, lastAway = nil, -1
		}
		previous = p.TakenAt
	}
	closeRun()
	return found
}

// recalled is a candidate story's members before V1 (memories_recall's
// person and theme dicts).
type recalled struct {
	kind, key, protagonist string
	photos                 []*Photo
}

// eligiblePeople is R3's people: named, at least PersonMinPhotos photos
// with no hidden face (memories_recall.eligible_people).
func eligiblePeople(photos []*Photo) map[string][]*Photo {
	by := map[string][]*Photo{}
	for _, p := range timed(photos) {
		if slices.ContainsFunc(p.Faces, func(f Face) bool { return f.Hidden }) {
			continue
		}
		seen := map[string]bool{}
		for _, f := range p.Faces {
			if f.Named && f.Person != "" && !seen[f.Person] {
				seen[f.Person] = true
				by[f.Person] = append(by[f.Person], p)
			}
		}
	}
	for person, ps := range by {
		if len(ps) < PersonMinPhotos {
			delete(by, person)
		}
	}
	return by
}

// personStories is R3's three kinds (memories_recall.person_stories).
func personStories(photos []*Photo, today Date) []recalled {
	people := eligiblePeople(photos)
	names := slices.Sorted(maps.Keys(people))
	var out []recalled
	since := today.AddDate(0, 0, -RecentDays)
	for _, person := range names {
		ps := people[person]
		var recent []*Photo
		for _, p := range ps {
			if d := DateOf(p.TakenAt); !d.Before(since) && !d.After(today) {
				recent = append(recent, p)
			}
		}
		if len(recent) >= RecentMin {
			quarter := (int(today.Month())-1)/3 + 1
			out = append(out, recalled{"person", fmt.Sprintf("person_recent:%s:%d-Q%d", person, today.Year(), quarter), person, recent})
		}
		years := map[int]bool{}
		var past []*Photo
		for _, p := range ps {
			if p.TakenAt.Year() < today.Year() {
				years[p.TakenAt.Year()] = true
				past = append(past, p)
			}
		}
		if len(years) >= YearsMin {
			slices.SortStableFunc(past, func(a, b *Photo) int { return cmp.Compare(a.TakenAt.Year(), b.TakenAt.Year()) })
			out = append(out, recalled{"person", "person_years:" + person, person, past})
		}
	}
	for i, a := range names {
		inA := map[string]bool{}
		for _, p := range people[a] {
			inA[p.Key] = true
		}
		for _, b := range names[i+1:] {
			byYear := map[int][]*Photo{}
			for _, p := range people[b] {
				if inA[p.Key] {
					byYear[p.TakenAt.Year()] = append(byYear[p.TakenAt.Year()], p)
				}
			}
			for _, year := range slices.Sorted(maps.Keys(byYear)) {
				if ps := byYear[year]; year < today.Year() && len(ps) >= TogetherMin {
					out = append(out, recalled{"person", fmt.Sprintf("person_together:%s+%s:%d", a, b, year), "", ps})
				}
			}
		}
	}
	return out
}

// themeStories is R4 (memories_recall.theme_stories).
func themeStories(photos []*Photo, today Date) []recalled {
	var out []recalled
	ordered := timed(photos)
	for _, theme := range Themes {
		byYear := map[int][]*Photo{}
		for _, p := range ordered {
			if slices.Contains(p.Labels, theme) && p.TakenAt.Year() < today.Year() {
				byYear[p.TakenAt.Year()] = append(byYear[p.TakenAt.Year()], p)
			}
		}
		for _, year := range slices.Sorted(maps.Keys(byYear)) {
			if ps := byYear[year]; len(ps) >= ThemeMin {
				out = append(out, recalled{"theme", fmt.Sprintf("theme:%s:%d", theme, year), "", ps})
			}
		}
	}
	return out
}
