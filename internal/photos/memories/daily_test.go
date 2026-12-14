package memories

import (
	"compress/gzip"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"math"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos/places"
)

// dailyCase is testdata/daily.json.gz, written by
// ai/eval/memories_daily_export.py: a synthetic library and what the offline
// experiment's pipeline makes of it.
type dailyCase struct {
	Version string `json:"version"`
	Dims    int    `json:"dims"`
	Start   string `json:"start"`
	Days    int    `json:"days"`
	Places  string `json:"places"`
	Photos  []struct {
		Key         string   `json:"key"`
		TakenAt     string   `json:"takenAt"`
		Width       int      `json:"width"`
		Height      int      `json:"height"`
		Lat         *float64 `json:"lat"`
		Lon         *float64 `json:"lon"`
		PHash       string   `json:"phash"`
		Labels      []string `json:"labels"`
		Importance  *float64 `json:"importance"`
		Sharpness   *float64 `json:"sharpness"`
		ClippedHigh *float64 `json:"clippedHigh"`
		ClippedLow  *float64 `json:"clippedLow"`
		Faces       []struct {
			Box    [4]float64 `json:"box"`
			Person string     `json:"person"`
			Named  bool       `json:"named"`
			Blink  *float64   `json:"blink"`
		} `json:"faces"`
	} `json:"photos"`
	Vectors string     `json:"vectors"`
	Stacks  [][]string `json:"stacks"`
	Trips   []struct {
		Key    string   `json:"key"`
		Start  string   `json:"start"`
		End    string   `json:"end"`
		Photos []string `json:"photos"`
	} `json:"trips"`
	Standing []struct {
		Kind    string   `json:"kind"`
		Key     string   `json:"key"`
		Anchor  string   `json:"anchor"`
		Picks   []string `json:"picks"`
		Cover   string   `json:"cover"`
		Content float64  `json:"content"`
	} `json:"standing"`
	Shown []struct {
		Day        string   `json:"day"`
		Kind       string   `json:"kind"`
		Key        string   `json:"key"`
		Score      float64  `json:"score"`
		Content    float64  `json:"content"`
		Candidates int      `json:"candidates"`
		Picks      []string `json:"picks"`
		Cover      string   `json:"cover"`
	} `json:"shown"`
}

func parseTime(t *testing.T, value string) time.Time {
	t.Helper()
	for _, layout := range []string{"2006-01-02T15:04:05.999999", "2006-01-02 15:04:05.999999", "2006-01-02"} {
		if parsed, err := time.Parse(layout, value); err == nil {
			return parsed
		}
	}
	t.Fatalf("time %q", value)
	return time.Time{}
}

func readDaily(t *testing.T) (dailyCase, []*Photo, *places.Index) {
	t.Helper()
	file, err := os.Open("testdata/daily.json.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = file.Close() }()
	unzipped, err := gzip.NewReader(file)
	if err != nil {
		t.Fatal(err)
	}
	var c dailyCase
	if err := json.NewDecoder(unzipped).Decode(&c); err != nil {
		t.Fatal(err)
	}
	if c.Version != "memories-daily/v1" {
		t.Fatalf("version %q", c.Version)
	}
	raw, err := base64.StdEncoding.DecodeString(c.Vectors)
	if err != nil || len(raw) != 4*c.Dims*len(c.Photos) {
		t.Fatalf("vectors: %d bytes, %v", len(raw), err)
	}
	photos := make([]*Photo, len(c.Photos))
	for i, r := range c.Photos {
		p := &Photo{Key: r.Key, TakenAt: parseTime(t, r.TakenAt), Width: r.Width, Height: r.Height, Lat: r.Lat,
			Lon: r.Lon, Labels: r.Labels, Importance: r.Importance, Sharpness: r.Sharpness,
			ClippedHigh: r.ClippedHigh, ClippedLow: r.ClippedLow, Vector: make([]float32, c.Dims)}
		for d := range c.Dims {
			p.Vector[d] = math.Float32frombits(binary.LittleEndian.Uint32(raw[4*(i*c.Dims+d):]))
		}
		hash, err := strconv.ParseUint(r.PHash, 16, 64)
		if err != nil {
			t.Fatal(err)
		}
		p.PHash = &hash
		for _, f := range r.Faces {
			p.Faces = append(p.Faces, Face{X: f.Box[0], Y: f.Box[1], W: f.Box[2], H: f.Box[3], Person: f.Person,
				Named: f.Named, Kind: "face", Blink: f.Blink})
		}
		photos[i] = p
	}
	index, err := places.Read(strings.NewReader(c.Places))
	if err != nil {
		t.Fatal(err)
	}
	return c, photos, index
}

func TestStacksAndTripsMatchTheExperiment(t *testing.T) {
	c, photos, index := readDaily(t)
	if got := Stacks(photos); !slices.EqualFunc(got, c.Stacks, slices.Equal) {
		t.Errorf("%d stacks, the experiment %d", len(got), len(c.Stacks))
	}
	got := Trips(photos, index)
	if len(got) != len(c.Trips) || len(got) == 0 {
		t.Fatalf("%d trips, the experiment %d", len(got), len(c.Trips))
	}
	for i, trip := range got {
		want := c.Trips[i]
		if trip.Key != want.Key || !trip.Start.Equal(parseTime(t, want.Start)) || !trip.End.Equal(parseTime(t, want.End)) ||
			!slices.Equal(trip.Photos, want.Photos) {
			t.Errorf("trip %d: %s %v-%v (%d photos); the experiment %s %s-%s (%d)", i, trip.Key, trip.Start, trip.End,
				len(trip.Photos), want.Key, want.Start, want.End, len(want.Photos))
		}
	}
}

func TestStandingStoriesMatchTheExperiment(t *testing.T) {
	c, photos, index := readDaily(t)
	got := Prepare(photos, index, Trial(), nil).Standing()
	if len(got) != len(c.Standing) {
		t.Fatalf("%d standing stories, the experiment %d", len(got), len(c.Standing))
	}
	for i, s := range got {
		want := c.Standing[i]
		if s.Kind != want.Kind || s.Key != want.Key || !s.Anchor.Equal(parseTime(t, want.Anchor)) ||
			!slices.Equal(s.Picks, want.Picks) || s.Cover != want.Cover || math.Abs(s.Content-want.Content) > 1e-12 {
			t.Errorf("story %d: %s %s %v cover %s content %.15f\nthe experiment %s %s %v cover %s content %.15f",
				i, s.Kind, s.Key, s.Picks, s.Cover, s.Content, want.Kind, want.Key, want.Picks, want.Cover, want.Content)
		}
	}
}

// People and pets and themes wait for their owner review (gate ②): the
// product recalls neither, the trial both, over the experiment's year.
func TestTheProductRecallsNoPeopleOrThemesUntilReviewed(t *testing.T) {
	c, photos, index := readDaily(t)
	product, trial := Prepare(photos, index, Product, nil), Prepare(photos, index, Trial(), nil)
	start := parseTime(t, c.Start)
	recalled := map[string]int{}
	for offset := range c.Days {
		today := start.AddDate(0, 0, offset)
		for _, s := range product.candidates(today) {
			if s.Kind == "person" || s.Kind == "theme" {
				t.Fatalf("%s: the product recalls %s %s", today.Format(time.DateOnly), s.Kind, s.Key)
			}
		}
		for _, s := range trial.candidates(today) {
			recalled[s.Kind]++
		}
	}
	if recalled["person"] == 0 || recalled["theme"] == 0 {
		t.Fatalf("the trial recalls %v", recalled)
	}
	if Product.BabyMonths || !Trial().BabyMonths {
		t.Fatalf("the babies' memories: product %v, trial %v", Product.BabyMonths, Trial().BabyMonths)
	}
}

// TestEveryDayMatchesTheExperiment runs the year day by day, each day reading
// the history the earlier days wrote, as the photo service does.
func TestEveryDayMatchesTheExperiment(t *testing.T) {
	c, photos, index := readDaily(t)
	prepared := Prepare(photos, index, Trial(), nil)
	start := parseTime(t, c.Start)
	history := History{Cooled: map[string]Date{}}
	var got []string
	want := make([]string, len(c.Shown))
	for i, s := range c.Shown {
		want[i] = s.Day + " " + s.Key
	}
	next := 0
	for offset := range c.Days {
		today := start.AddDate(0, 0, offset)
		chosen, cooled := prepared.Day(today, history)
		for _, s := range chosen {
			day := today.Format("2006-01-02")
			got = append(got, day+" "+s.Key)
			if next < len(c.Shown) && c.Shown[next].Day == day && c.Shown[next].Key == s.Key {
				w := c.Shown[next]
				if !slices.Equal(s.Picks, w.Picks) || s.Cover != w.Cover || s.Candidates != w.Candidates ||
					math.Abs(s.Score-w.Score) > 5e-5 || math.Abs(s.Content-w.Content) > 5e-5 {
					t.Errorf("%s %s: picks %v cover %s candidates %d score %.4f content %.4f\nthe experiment %v %s %d %.4f %.4f",
						day, s.Key, s.Picks, s.Cover, s.Candidates, s.Score, s.Content, w.Picks, w.Cover, w.Candidates,
						w.Score, w.Content)
				}
			}
			next++
			history.Shown = append(history.Shown, Shown{Day: today, Kind: s.Kind, Key: s.Key, Picks: s.Picks})
		}
		for _, key := range cooled {
			history.Cooled[key] = today
		}
	}
	if !slices.Equal(got, want) {
		for i := range max(len(got), len(want)) {
			var g, w string
			if i < len(got) {
				g = got[i]
			}
			if i < len(want) {
				w = want[i]
			}
			if g != w {
				t.Fatalf("shown story %d: %q, the experiment %q (%d against %d stories)", i, g, w, len(got), len(want))
			}
		}
	}
	kinds := map[string]int{}
	for _, s := range c.Shown {
		kinds[s.Kind]++
	}
	for _, kind := range Priority {
		if kinds[kind] == 0 {
			t.Errorf("the case shows no %s story; it should cover every kind", kind)
		}
	}
}

// TestLoadedVectorsChooseTheSameStories reads the vectors as the photo
// service does, a story or a burst at a time, and holds none after.
func TestLoadedVectorsChooseTheSameStories(t *testing.T) {
	c, photos, index := readDaily(t)
	stored := make(map[string][]float32, len(photos))
	for _, p := range photos {
		stored[p.Key], p.Vector = p.Vector, nil
	}
	loads := 0
	load := func(missing []*Photo) error {
		loads++
		for _, p := range missing {
			p.Vector = stored[p.Key]
		}
		return nil
	}
	prepared := Prepare(photos, index, Trial(), load)
	if len(prepared.Standing()) != len(c.Standing) {
		t.Fatalf("%d standing stories, the experiment %d", len(prepared.Standing()), len(c.Standing))
	}
	history := History{Cooled: map[string]Date{}}
	start := parseTime(t, c.Start)
	var got []string
	for offset := range c.Days {
		today := start.AddDate(0, 0, offset)
		chosen, cooled := prepared.Day(today, history)
		for _, s := range chosen {
			got = append(got, today.Format("2006-01-02")+" "+s.Key)
			history.Shown = append(history.Shown, Shown{Day: today, Kind: s.Kind, Key: s.Key, Picks: s.Picks})
		}
		for _, key := range cooled {
			history.Cooled[key] = today
		}
	}
	if err := prepared.Err(); err != nil {
		t.Fatal(err)
	}
	if len(got) != len(c.Shown) {
		t.Fatalf("%d stories shown, the experiment %d", len(got), len(c.Shown))
	}
	for i, s := range c.Shown {
		if got[i] != s.Day+" "+s.Key {
			t.Fatalf("story %d: %s, the experiment %s %s", i, got[i], s.Day, s.Key)
		}
	}
	for _, p := range photos {
		if p.Vector != nil {
			t.Fatalf("%s keeps its vector after the pass", p.Key)
		}
	}
	if loads == 0 {
		t.Fatal("no vector was read")
	}
}
