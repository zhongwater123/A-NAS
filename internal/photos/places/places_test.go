package places

import (
	"encoding/json"
	"math"
	"os"
	"strings"
	"testing"
)

// The table and queries are shared with ai/tests/test_memories_places_export.py,
// which checks them against the offline experiment's PlaceIndex.
func TestNearestMatchesTheOfflineRules(t *testing.T) {
	file, err := os.Open("testdata/places.tsv")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = file.Close() }()
	index, err := Read(file)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile("testdata/nearest.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		RadiusKM float64 `json:"radius_km"`
		Queries  []struct {
			Lat, Lon float64
			Country  string
			ID       *int
			KM       *float64
		} `json:"queries"`
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	if fixture.RadiusKM != DefaultRadiusKM || len(fixture.Queries) == 0 {
		t.Fatalf("fixture radius %v, %d queries", fixture.RadiusKM, len(fixture.Queries))
	}
	for _, q := range fixture.Queries {
		place, km, ok := index.Nearest(q.Lat, q.Lon, fixture.RadiusKM, q.Country)
		switch {
		case q.ID == nil && ok:
			t.Errorf("Nearest(%v, %v) = %d, want none", q.Lat, q.Lon, place.ID)
		case q.ID != nil && (!ok || place.ID != *q.ID || math.Abs(km-*q.KM) > 1e-3):
			t.Errorf("Nearest(%v, %v, %q) = %d at %.4f km, %v; want %d at %.4f", q.Lat, q.Lon, q.Country, place.ID, km, ok, *q.ID, *q.KM)
		}
	}
}

func TestNames(t *testing.T) {
	file, err := os.Open("testdata/places.tsv")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = file.Close() }()
	index, err := Read(file)
	if err != nil {
		t.Fatal(err)
	}
	section, _, _ := index.Nearest(30.021, 120.021, DefaultRadiusKM, "")
	if section.ID != 1 || section.Destination != "admin2:CN.02.0201" || section.Name() != "湖景" {
		t.Errorf("a section of a city = %+v", section)
	}
	harbour, _, _ := index.Nearest(22.31, 114.18, DefaultRadiusKM, "")
	if harbour.DestinationName != "香港" || harbour.Name() != "港咀" {
		t.Errorf("a Hong Kong place = %+v", harbour)
	}
}

func TestReadRejectsBrokenTables(t *testing.T) {
	head := strings.Join(header, "\t") + "\n"
	for name, text := range map[string]string{
		"empty":          "",
		"other header":   "id\tlat\n",
		"short line":     head + "1\t30\t120\n",
		"bad latitude":   head + "1\t95\t120\tCN\tPPL\t0\t\tx\ty\tz\n",
		"no destination": head + "1\t30\t120\tCN\tPPL\t0\t\t\ty\tz\n",
		"duplicate":      head + "1\t30\t120\tCN\tPPL\t0\t\tx\ty\tz\n1\t30\t120\tCN\tPPL\t0\t\tx\ty\tz\n",
		"lost parent":    head + "1\t30\t120\tCN\tPPLX\t0\t9\tx\ty\tz\n",
	} {
		if _, err := Read(strings.NewReader(text)); err == nil {
			t.Errorf("%s: Read() accepted it", name)
		}
	}
}

// FuzzRead: whatever the table holds, Read returns an index or an error.
func FuzzRead(f *testing.F) {
	head := strings.Join(header, "\t") + "\n"
	f.Add(head + "1\t30\t120\tCN\tPPL\t0\t\tx\ty\tz\n")
	f.Add(head + "1\t30\t120\tCN\tPPLX\t0\t1\tx\ty\tz\n")
	f.Fuzz(func(t *testing.T, text string) {
		index, err := Read(strings.NewReader(text))
		if err == nil {
			index.Nearest(30, 120, DefaultRadiusKM, "")
		}
	})
}
