package memories

import (
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos/places"
)

// titleLibrary is a library that lives in 湖景 (the places fixture's made-up
// city), with a photo there every five days for two years, and two trips:
// three days in 芦渡镇 in May 2023, and two days there and one in Hong Kong
// in May 2024.
func titleLibrary(t *testing.T) ([]*Photo, *places.Index) {
	t.Helper()
	file, err := os.Open("../places/testdata/places.tsv")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = file.Close() }()
	index, err := places.Read(file)
	if err != nil {
		t.Fatal(err)
	}
	at := func(lat, lon float64) (*float64, *float64) { return &lat, &lon }
	var photos []*Photo
	add := func(key string, when time.Time, lat, lon float64) *Photo {
		p := &Photo{Key: key, TakenAt: when, Width: 4000, Height: 3000}
		p.Lat, p.Lon = at(lat, lon)
		photos = append(photos, p)
		return p
	}
	trips := []time.Time{time.Date(2023, 5, 10, 0, 0, 0, 0, time.UTC), time.Date(2024, 5, 10, 0, 0, 0, 0, time.UTC)}
	for day := time.Date(2022, 11, 1, 12, 0, 0, 0, time.UTC); day.Year() < 2025; day = day.AddDate(0, 0, 5) {
		if slices.ContainsFunc(trips, func(trip time.Time) bool { return day.Sub(trip).Abs() < 6*24*time.Hour }) {
			continue
		}
		add("home-"+day.Format("20060102"), day, 30.0, 120.0)
	}
	for n, trip := range trips {
		for d := range 3 {
			lat, lon := 30.3, 120.3
			if n == 1 && d == 2 {
				lat, lon = 22.3, 114.17
			}
			for i := range 9 {
				add(fmt.Sprintf("trip%d-%d-%d", n+1, d, i), trip.AddDate(0, 0, d).Add(time.Duration(9+i)*time.Hour), lat, lon)
			}
		}
	}
	return photos, index
}

func TestTitleFactsSayWhatTheExperimentsCardSays(t *testing.T) {
	photos, index := titleLibrary(t)
	byKey := map[string]*Photo{}
	for _, p := range photos {
		byKey[p.Key] = p
	}
	// An event of four photos at home: 小明 named in two, a hidden person in
	// one, a face nobody named in another.
	var event []string
	for _, p := range photos {
		if len(event) < 4 && p.TakenAt.Year() == 2023 && p.TakenAt.Month() == time.January {
			event = append(event, p.Key)
		}
	}
	byKey[event[0]].Faces = []Face{{Person: "person:ming", Named: true, Kind: "face"}, {Person: "person:ming", Named: true, Kind: "face"}}
	byKey[event[1]].Faces = []Face{{Person: "person:ming", Named: true, Kind: "face"}, {Person: "person:gone", Named: true, Hidden: true}}
	byKey[event[2]].Faces = []Face{{Person: "person:x", Kind: "face"}}
	byKey[event[3]].Lat, byKey[event[3]].Lon = nil, nil
	prepared := Prepare(photos, index, Product, nil)

	facts := prepared.TitleFacts(Story{Kind: "event", Key: "event:2023-01-04", Picks: event, Cover: event[2]})
	if facts.Kind != "event" || facts.Photos != 4 || facts.Start != byKey[event[0]].TakenAt.Format(wallClock) ||
		facts.End != byKey[event[3]].TakenAt.Format(wallClock) {
		t.Errorf("event facts %+v", facts)
	}
	if !slices.Equal(facts.People, []Count{{"person:ming", 2}}) {
		t.Errorf("people %v; want 小明 in two picks, the hidden and the unnamed left out", facts.People)
	}
	if !slices.Equal(facts.Cities, []Count{{"湖景", 3}}) || facts.Located != 3 || !slices.Equal(facts.HomeCities, []string{"湖景"}) {
		t.Errorf("cities %v, located %d, home %v", facts.Cities, facts.Located, facts.HomeCities)
	}
	var keys []string
	for _, k := range facts.KeyPhotos {
		keys = append(keys, k.Asset)
	}
	if !slices.Equal(keys, []string{event[2], event[0], event[1]}) || facts.KeyPhotos[0].Place != "湖景" ||
		facts.KeyPhotos[0].TakenAt != byKey[event[2]].TakenAt.Format(wallClock) || facts.KeyPhotos[0].Lat == nil {
		t.Errorf("key photos %+v; want the cover, then the picks in order, three", facts.KeyPhotos)
	}

	// The second trip: 芦渡镇 two days and Hong Kong one, the second time in 芦渡镇.
	trips := Trips(photos, index)
	if len(trips) != 2 {
		t.Fatalf("trips %+v; want two", trips)
	}
	picks := trips[1].Photos[:6]
	trip := prepared.TitleFacts(Story{Kind: "trip", Key: trips[1].Key, Picks: picks, Cover: picks[0]})
	want := TitleFacts{Kind: "trip", Start: "2024-05-10T09:00:00", End: "2024-05-12T17:00:00", Photos: 6,
		Destinations: []string{"芦渡镇", "香港"}, DestinationDays: []int{2, 1}, Days: 3, Countries: []string{"CN", "HK"},
		Visit: 2, PreviousVisit: "2023-05-10T09:00:00", MainLevel: "place"}
	if trip.Kind != want.Kind || trip.Start != want.Start || trip.End != want.End || trip.Days != want.Days ||
		!slices.Equal(trip.Destinations, want.Destinations) || !slices.Equal(trip.DestinationDays, want.DestinationDays) ||
		!slices.Equal(trip.Countries, want.Countries) || trip.Visit != want.Visit || trip.PreviousVisit != want.PreviousVisit ||
		trip.MainLevel != want.MainLevel {
		t.Errorf("trip facts %+v\nwant %+v", trip, want)
	}
	first := prepared.TitleFacts(Story{Kind: "trip", Key: trips[0].Key, Picks: trips[0].Photos[:6], Cover: trips[0].Photos[0]})
	if first.Visit != 0 || first.PreviousVisit != "" || !slices.Equal(first.Destinations, []string{"芦渡镇"}) {
		t.Errorf("first trip facts %+v; want no earlier visit", first)
	}

	// Person and theme stories name their subjects and label by ID, and the
	// counts travel as [name, count].
	person := prepared.TitleFacts(Story{Kind: "person", Key: "person_together:person:a+person:b", Picks: event, Cover: event[0]})
	if person.Kind != "person_together" || !slices.Equal(person.Subjects, []string{"person:a", "person:b"}) {
		t.Errorf("person facts %+v", person)
	}
	if theme := prepared.TitleFacts(Story{Kind: "theme", Key: "theme:sea", Picks: event}); theme.Label != "sea" {
		t.Errorf("theme label %q", theme.Label)
	}
	data, err := json.Marshal(facts)
	if err != nil {
		t.Fatal(err)
	}
	var back TitleFacts
	if err := json.Unmarshal(data, &back); err != nil || !slices.Equal(back.People, facts.People) {
		t.Errorf("facts round trip %s: %+v, %v", data, back, err)
	}
	if names := prepared.PlaceNames(); !slices.Equal(names, []string{"港咀", "湖景", "芦渡镇", "香港"}) {
		t.Errorf("place names %v", names)
	}
}
