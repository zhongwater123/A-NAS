// Package places names where a photo was taken: the nearest GeoNames place
// within a radius, the city a trip counts it under, and their Chinese names
// (docs/architecture/photo-memories.md#地点). The table comes from
// ai/eval/memories_places_export.py, which runs the offline experiment's
// naming rules over every place of GeoNames cities1000, so this side only
// looks the answers up. Nothing here reaches the network.
//
// GeoNames is licensed CC BY 4.0; the product credits it where it shows
// these names.
package places

import (
	"bufio"
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"strconv"
	"strings"
)

// DefaultRadiusKM is how far a photo may be from a place and still be named
// by it (memories_signals.PLACE_KM).
const DefaultRadiusKM = 50.0

const earthKM = 6371.0088

var header = []string{"id", "lat", "lon", "country", "feature", "population", "parent", "destination",
	"destination_name", "display_name"}

// Place is one GeoNames place as the table names it.
type Place struct {
	ID         int
	Lat, Lon   float64
	Country    string // ISO 3166 code; Hong Kong and Macao are HK and MO
	Feature    string // GeoNames feature code: PPL, PPLA, PPLC, PPLX (a section of a city), ...
	Population int
	// Destination is the key a trip counts the place under: a place ID, or
	// "admin2:CN.<admin1>.<admin2>", "admin1:<country>.<admin1>", "region:HK".
	Destination string
	// DestinationName is that destination's name, in Chinese where GeoNames
	// has one; empty when it has none at all.
	DestinationName string
	// DisplayName is what a card calls the place itself: its own Chinese name
	// when a reader knows it, else its destination's.
	DisplayName string
	parent      int
}

// Name is what a card calls the place: DisplayName, else DestinationName.
func (p Place) Name() string {
	if p.DisplayName != "" {
		return p.DisplayName
	}
	return p.DestinationName
}

// Index finds the nearest place over cells of one degree.
type Index struct {
	byID  map[int]*Place
	cells map[[2]int][]*Place
}

// Open reads a gzip-compressed table from path.
func Open(path string) (*Index, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = file.Close() }()
	compressed, err := gzip.NewReader(file)
	if err != nil {
		return nil, fmt.Errorf("place table %s: %w", path, err)
	}
	defer func() { _ = compressed.Close() }()
	index, err := Read(compressed)
	if err != nil {
		return nil, fmt.Errorf("place table %s: %w", path, err)
	}
	return index, nil
}

// Read parses an uncompressed table.
func Read(r io.Reader) (*Index, error) {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	if !scanner.Scan() {
		if err := scanner.Err(); err != nil {
			return nil, err
		}
		return nil, errors.New("empty table")
	}
	if got := scanner.Text(); got != strings.Join(header, "\t") {
		return nil, fmt.Errorf("unexpected header %q", got)
	}
	index := &Index{byID: map[int]*Place{}, cells: map[[2]int][]*Place{}}
	line := 1
	for scanner.Scan() {
		line++
		place, err := parse(scanner.Text())
		if err != nil {
			return nil, fmt.Errorf("line %d: %w", line, err)
		}
		if _, dup := index.byID[place.ID]; dup {
			return nil, fmt.Errorf("line %d: place %d twice", line, place.ID)
		}
		index.byID[place.ID] = place
		cell := cellOf(place.Lat, place.Lon)
		index.cells[cell] = append(index.cells[cell], place)
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	for _, place := range index.byID {
		if place.parent != 0 {
			if _, ok := index.byID[place.parent]; !ok {
				return nil, fmt.Errorf("place %d rolls up to %d, which the table does not have", place.ID, place.parent)
			}
		}
	}
	return index, nil
}

func parse(text string) (*Place, error) {
	cols := strings.Split(text, "\t")
	if len(cols) != len(header) {
		return nil, fmt.Errorf("%d fields, want %d", len(cols), len(header))
	}
	var place Place
	var err error
	if place.ID, err = strconv.Atoi(cols[0]); err != nil {
		return nil, fmt.Errorf("id: %w", err)
	}
	if place.Lat, err = strconv.ParseFloat(cols[1], 64); err != nil || math.Abs(place.Lat) > 90 {
		return nil, fmt.Errorf("latitude %q", cols[1])
	}
	if place.Lon, err = strconv.ParseFloat(cols[2], 64); err != nil || math.Abs(place.Lon) > 180 {
		return nil, fmt.Errorf("longitude %q", cols[2])
	}
	place.Country, place.Feature = cols[3], cols[4]
	if place.Population, err = strconv.Atoi(cols[5]); err != nil {
		return nil, fmt.Errorf("population: %w", err)
	}
	if cols[6] != "" {
		if place.parent, err = strconv.Atoi(cols[6]); err != nil {
			return nil, fmt.Errorf("parent: %w", err)
		}
	}
	place.Destination, place.DestinationName, place.DisplayName = cols[7], cols[8], cols[9]
	if place.Destination == "" {
		return nil, errors.New("no destination")
	}
	return &place, nil
}

// Len is how many places the table holds.
func (x *Index) Len() int { return len(x.byID) }

// Nearest returns the nearest place within radiusKM of (lat, lon) and its
// distance; a section of a city answers as its city, with the distance to
// the section. With country set, only that country's places count. Ties go
// to the smaller GeoNames ID, as in the offline experiment.
func (x *Index) Nearest(lat, lon, radiusKM float64, country string) (Place, float64, bool) {
	var best *Place
	bestKM := math.Inf(1)
	for _, place := range x.around(lat, lon, radiusKM) {
		if country != "" && place.Country != country {
			continue
		}
		km := HaversineKM(lat, lon, place.Lat, place.Lon)
		if km <= radiusKM && (km < bestKM || (km == bestKM && place.ID < best.ID)) {
			best, bestKM = place, km
		}
	}
	if best == nil {
		return Place{}, 0, false
	}
	if best.parent != 0 {
		return *x.byID[best.parent], bestKM, true
	}
	return *best, bestKM, true
}

// around yields the places in the cells that cover radiusKM around (lat,
// lon); columns wrap at the date line.
func (x *Index) around(lat, lon, radiusKM float64) []*Place {
	cell := cellOf(lat, lon)
	rows := int(math.Ceil(radiusKM/111.0)) + 1
	cols := int(math.Ceil(radiusKM/(111.0*math.Max(0.05, math.Cos(lat*math.Pi/180))))) + 1
	const width, half = 360, 180
	cols = min(cols, half)
	seen := map[int]bool{}
	var found []*Place
	for dr := -rows; dr <= rows; dr++ {
		for dc := -cols; dc <= cols; dc++ {
			c := ((cell[1]+dc+half)%width+width)%width - half
			if seen[(cell[0]+dr)*1000+c] {
				continue
			}
			seen[(cell[0]+dr)*1000+c] = true
			found = append(found, x.cells[[2]int{cell[0] + dr, c}]...)
		}
	}
	return found
}

func cellOf(lat, lon float64) [2]int {
	return [2]int{int(math.Floor(lat)), int(math.Floor(lon))}
}

// HaversineKM is the great-circle distance between two points in degrees.
func HaversineKM(lat1, lon1, lat2, lon2 float64) float64 {
	p1, p2 := lat1*math.Pi/180, lat2*math.Pi/180
	dp, dl := p2-p1, (lon2-lon1)*math.Pi/180
	a := math.Sin(dp/2)*math.Sin(dp/2) + math.Cos(p1)*math.Cos(p2)*math.Sin(dl/2)*math.Sin(dl/2)
	return 2 * earthKM * math.Asin(math.Min(1, math.Sqrt(a)))
}
