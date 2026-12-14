package memories

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"unicode"
)

// The facts a story's title may say (docs/architecture/photo-memories.md#标题),
// as the offline experiment's stage 5 gathers them (ai/eval/memories_generate.py
// facts_for and key_photos) and the AI Worker reads them
// (ai/anas_ai/memories_title.py). The daily pass knows where and when the
// photos were taken; people stay person IDs and the label its ID, which the
// title job names, so that a person hidden or renamed since is not written.

// TitleKeyPhotos is how many key photos the title is written from
// (memories_generate.KEY_PHOTOS): the cover, then the other picks in order.
const TitleKeyPhotos = 3

// wallClock is how facts write a time: the photos' local wall clock.
const wallClock = "2006-01-02T15:04:05"

// TitleFacts is what the title job sends the Worker about one story.
type TitleFacts struct {
	// Kind is the experiment's: on_this_day, event, trip, theme, or
	// person_recent, person_together and person_years for person stories.
	Kind       string   `json:"kind"`
	Start      string   `json:"start"`
	End        string   `json:"end"`
	Photos     int      `json:"photos"`
	People     []Count  `json:"people,omitempty"` // person IDs, by the picks they are in
	Cities     []Count  `json:"cities,omitempty"` // place names, by located picks
	Located    int      `json:"located"`
	HomeCities []string `json:"homeCities,omitempty"`
	Subjects   []string `json:"subjects,omitempty"` // person stories: the person IDs of the key
	Label      string   `json:"label,omitempty"`    // theme stories: the label ID
	// Trip stories: the destinations with Chinese names by days (at most
	// three, and none when the main one has no Chinese name), the trip's
	// days, its countries (ISO codes) by days, how many times the library
	// has been to the main destination and when it went last.
	Destinations    []string   `json:"destinations,omitempty"`
	DestinationDays []int      `json:"destinationDays,omitempty"`
	Days            int        `json:"days,omitempty"`
	Countries       []string   `json:"countries,omitempty"`
	Visit           int        `json:"visit,omitempty"`
	PreviousVisit   string     `json:"previousVisit,omitempty"`
	MainLevel       string     `json:"mainLevel,omitempty"`
	KeyPhotos       []KeyPhoto `json:"keyPhotos"`
}

// Count is a name and how many picks have it, written [name, count].
type Count struct {
	Name  string
	Count int
}

func (c Count) MarshalJSON() ([]byte, error) { return json.Marshal([2]any{c.Name, c.Count}) }

func (c *Count) UnmarshalJSON(data []byte) error {
	var pair []json.RawMessage
	if err := json.Unmarshal(data, &pair); err != nil {
		return err
	}
	if len(pair) != 2 {
		return fmt.Errorf("a count has %d parts, want 2", len(pair))
	}
	if err := json.Unmarshal(pair[0], &c.Name); err != nil {
		return err
	}
	return json.Unmarshal(pair[1], &c.Count)
}

// KeyPhoto is one key photo of a title: its asset, capture time, place name
// and coordinates (for the experiment's season and time-of-day checks).
type KeyPhoto struct {
	Asset   string   `json:"asset"`
	TakenAt string   `json:"takenAt,omitempty"`
	Place   string   `json:"place,omitempty"`
	Lat     *float64 `json:"latitude,omitempty"`
	Lon     *float64 `json:"longitude,omitempty"`
}

// TitleFacts gathers what a chosen story's title may say.
func (p *Prepared) TitleFacts(s Story) TitleFacts {
	byKey := map[string]*Photo{}
	for _, key := range s.Picks {
		if i, ok := p.byKey[key]; ok {
			byKey[key] = p.photos[i]
		}
	}
	f := TitleFacts{Kind: titleKind(s), Photos: len(s.Picks)}
	var first, last Photo
	people, cities := map[string]int{}, map[string]int{}
	for _, key := range s.Picks {
		photo := byKey[key]
		if photo == nil {
			continue
		}
		if photo.Timed() {
			if first.TakenAt.IsZero() || photo.TakenAt.Before(first.TakenAt) {
				first = *photo
			}
			if photo.TakenAt.After(last.TakenAt) {
				last = *photo
			}
		}
		seen := map[string]bool{}
		for _, face := range photo.Faces {
			if face.Person != "" && face.Named && !face.Hidden && !seen[face.Person] {
				seen[face.Person] = true
				people[face.Person]++
			}
		}
		if place, ok := p.located.placeOf[key]; ok && place.Name() != "" {
			cities[place.Name()]++
			f.Located++
		}
	}
	start, end := first.TakenAt, last.TakenAt
	if start.IsZero() {
		start, end = s.Anchor, s.Anchor
	}
	f.People, f.Cities = sortedCounts(people), sortedCounts(cities)
	for id := range p.located.homes[monthIndex(DateOf(start))] {
		if name := p.located.byID[id].Name(); name != "" && !slices.Contains(f.HomeCities, name) {
			f.HomeCities = append(f.HomeCities, name)
		}
	}
	slices.Sort(f.HomeCities)
	switch s.Kind {
	case "person":
		if parts := strings.SplitN(s.Key, ":", 2); len(parts) == 2 {
			f.Subjects = strings.Split(parts[1], "+")
		}
	case "theme":
		f.Label = strings.TrimPrefix(s.Key, "theme:")
	case "trip":
		if i := slices.IndexFunc(p.trips, func(t Trip) bool { return t.Key == s.Key }); i >= 0 {
			start, end = p.trips[i].Start, p.trips[i].End
			p.tripFacts(&f, i)
		}
	}
	f.Start, f.End = start.Format(wallClock), end.Format(wallClock)
	ordered := []string{}
	if slices.Contains(s.Picks, s.Cover) {
		ordered = append(ordered, s.Cover)
	}
	for _, key := range s.Picks {
		if key != s.Cover {
			ordered = append(ordered, key)
		}
	}
	for _, key := range ordered[:min(len(ordered), TitleKeyPhotos)] {
		k := KeyPhoto{Asset: key}
		if photo := byKey[key]; photo != nil {
			if photo.Timed() {
				k.TakenAt = photo.TakenAt.Format(wallClock)
			}
			k.Lat, k.Lon = photo.Lat, photo.Lon
		}
		if place, ok := p.located.placeOf[key]; ok {
			k.Place = place.Name()
		}
		f.KeyPhotos = append(f.KeyPhotos, k)
	}
	return f
}

// titleKind is the experiment's kind of a story.
func titleKind(s Story) string {
	if s.Kind == "person" {
		kind, _, _ := strings.Cut(s.Key, ":")
		return kind
	}
	return s.Kind
}

func sortedCounts(by map[string]int) []Count {
	out := make([]Count, 0, len(by))
	for name, count := range by {
		out = append(out, Count{name, count})
	}
	slices.SortFunc(out, func(a, b Count) int { return strings.Compare(a.Name, b.Name) })
	return out
}

// destination is one trip destination: its key, Chinese name and level,
// and the days spent there.
type destination struct {
	key, name, level string
	days             int
}

// tripDestinations are trip i's destinations, most days first: the places
// its photos were taken rolled up as places.Place.Destination counts them,
// without the home city unless the trip went nowhere else (the GeoNames
// naming rules, step 7), and its countries by days.
func (p *Prepared) tripDestinations(i int) (found []destination, countries []string) {
	trip := p.trips[i]
	days := map[string]map[Date]bool{}
	names := map[string]destination{}
	countryDays := map[string]map[Date]bool{}
	home := map[string]bool{}
	for id := range p.located.homes[monthIndex(DateOf(trip.Start))] {
		home[p.located.byID[id].Destination] = true
	}
	for _, key := range trip.Photos {
		place, ok := p.located.placeOf[key]
		photo := p.photos[p.byKey[key]]
		if !ok || !photo.Timed() {
			continue
		}
		day := DateOf(photo.TakenAt)
		if days[place.Destination] == nil {
			days[place.Destination] = map[Date]bool{}
		}
		days[place.Destination][day] = true
		names[place.Destination] = destination{key: place.Destination, name: place.DestinationName, level: level(place.Destination)}
		if place.Country != "" {
			if countryDays[place.Country] == nil {
				countryDays[place.Country] = map[Date]bool{}
			}
			countryDays[place.Country][day] = true
		}
	}
	for key, d := range names {
		d.days = len(days[key])
		found = append(found, d)
	}
	if slices.ContainsFunc(found, func(d destination) bool { return !home[d.key] }) {
		found = slices.DeleteFunc(found, func(d destination) bool { return home[d.key] })
	}
	slices.SortFunc(found, func(a, b destination) int {
		if a.days != b.days {
			return b.days - a.days
		}
		return strings.Compare(a.key, b.key)
	})
	for country := range countryDays {
		countries = append(countries, country)
	}
	slices.SortFunc(countries, func(a, b string) int {
		if len(countryDays[a]) != len(countryDays[b]) {
			return len(countryDays[b]) - len(countryDays[a])
		}
		return strings.Compare(a, b)
	})
	return found, countries
}

// tripFacts fills in a trip's destinations, days, countries and visit
// (memories_generate.facts_for and trip_visit).
func (p *Prepared) tripFacts(f *TitleFacts, i int) {
	trip := p.trips[i]
	f.Days = Days(DateOf(trip.Start), DateOf(trip.End)) + 1
	found, countries := p.tripDestinations(i)
	f.Countries = countries
	main := mainDestination(found)
	if main == "" {
		return
	}
	f.MainLevel = found[0].level
	for _, d := range found {
		if len(f.Destinations) < 3 && chinese(d.name) {
			f.Destinations = append(f.Destinations, d.name)
			f.DestinationDays = append(f.DestinationDays, d.days)
		}
	}
	visit := 1
	var previous Trip
	for j := range p.trips[:i] {
		before, _ := p.tripDestinations(j)
		if mainDestination(before) == main {
			visit++
			previous = p.trips[j]
		}
	}
	if visit >= 2 {
		f.Visit, f.PreviousVisit = visit, previous.Start.Format(wallClock)
	}
}

// mainDestination is the first destination's name when it is Chinese.
func mainDestination(found []destination) string {
	if len(found) == 0 || !chinese(found[0].name) {
		return ""
	}
	return found[0].name
}

// level is the level a destination key names (memories_trips' levels).
func level(key string) string {
	kind, _, found := strings.Cut(key, ":")
	if !found {
		return "place"
	}
	return kind
}

func chinese(name string) bool {
	return strings.ContainsFunc(name, func(r rune) bool { return unicode.Is(unicode.Han, r) })
}

// PlaceNames are the Chinese names of the places the library's photos were
// taken at, a place's own and its destination's: a title must not use one
// its story does not give (memories_generate.Context.place_names).
func (p *Prepared) PlaceNames() []string {
	seen := map[string]bool{}
	for _, place := range p.located.placeOf {
		for _, name := range []string{place.DisplayName, place.DestinationName} {
			if chinese(name) {
				seen[name] = true
			}
		}
	}
	names := make([]string, 0, len(seen))
	for name := range seen {
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}
