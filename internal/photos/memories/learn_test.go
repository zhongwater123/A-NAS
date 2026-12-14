package memories

import (
	"math"
	"math/rand/v2"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestBetaSamplesFollowTheDistribution(t *testing.T) {
	rng := rand.New(rand.NewPCG(1, 2))
	for _, c := range []struct{ a, b float64 }{{2, 5}, {5, 5}, {0.5, 0.5}, {40, 3}} {
		const n = 40000
		sum, squares := 0.0, 0.0
		for range n {
			x := BetaSample(rng, c.a, c.b)
			if x < 0 || x > 1 {
				t.Fatalf("Beta(%v, %v) gave %v", c.a, c.b, x)
			}
			sum += x
			squares += x * x
		}
		mean := sum / n
		variance := squares/n - mean*mean
		wantMean := c.a / (c.a + c.b)
		wantVariance := c.a * c.b / ((c.a + c.b) * (c.a + c.b) * (c.a + c.b + 1))
		if math.Abs(mean-wantMean) > 0.01 || math.Abs(variance-wantVariance) > 0.1*wantVariance+0.001 {
			t.Errorf("Beta(%v, %v): mean %.4f, variance %.4f; want %.4f, %.4f", c.a, c.b, mean, variance, wantMean, wantVariance)
		}
	}
}

func TestArmsNameTheKindThePeopleAndTheTheme(t *testing.T) {
	for key, want := range map[string][]string{
		"on_this_day:10-08:2023":              {"kind:on_this_day"},
		"trip:2024-05-10":                     {"kind:trip"},
		"person_together:person:a+person:b":   {"kind:person", "person:person:a", "person:person:b"},
		"person_recent:person:a":              {"kind:person", "person:person:a"},
		"theme:sea":                           {"kind:theme", "theme:sea"},
		"event:2024-10-08T10:00:00+08:00#1-2": {"kind:event"},
	} {
		if got := ArmsOf(key); !slices.Equal(got, want) {
			t.Errorf("ArmsOf(%q) = %v, want %v", key, got, want)
		}
	}
}

// meanCoefficient is the coefficient of key averaged over a year of days.
func meanCoefficient(t *testing.T, l *Learning, key string) float64 {
	t.Helper()
	day := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	sum := 0.0
	for range 365 {
		c := l.Coefficient(day, key)
		if c < LeastCoefficient || c > MostCoefficient {
			t.Fatalf("coefficient %v of %s on %s", c, key, day.Format(time.DateOnly))
		}
		if again := l.Coefficient(day, key); again != c {
			t.Fatalf("the same day sampled %v, then %v", c, again)
		}
		sum += c
		day = day.AddDate(0, 0, 1)
	}
	return sum / 365
}

func TestTheCoefficientStartsAtOneAndFewObservationsHardlyMoveIt(t *testing.T) {
	empty := &Learning{Seed: "library:a"}
	if got := meanCoefficient(t, empty, "trip:2024-05-10"); math.Abs(got-1) > 0.03 {
		t.Errorf("without data the trip coefficient averages %.3f, want about 1", got)
	}
	// One story finished and kept: the heavy prior moves it only a little.
	once := &Learning{Seed: "library:a"}
	once.Observe("trip:2024-05-10", true, true, true, false, false)
	if got := meanCoefficient(t, once, "trip:2024-05-10"); got < 1.03 || got > 1.15 {
		t.Errorf("after one kept trip the coefficient averages %.3f, want a little above 1", got)
	}
	// A month of kept trips, and events hidden: trips up, events down, and
	// a kind nobody touched stays where it was.
	month := &Learning{Seed: "library:a"}
	for range 30 {
		month.Observe("trip:2024-05-10", true, true, true, false, false)
		month.Observe("event:2024-10-08T10:00:00+08:00#1-2", false, false, false, true, false)
	}
	if got := meanCoefficient(t, month, "trip:2023-01-01"); got < 1.3 {
		t.Errorf("after a month of kept trips the trip coefficient averages %.3f", got)
	}
	if got := meanCoefficient(t, month, "event:2025-01-01T09:00:00+08:00#1-1"); got > 0.7 {
		t.Errorf("after a month of hidden events the event coefficient averages %.3f", got)
	}
	if got := meanCoefficient(t, month, "on_this_day:10-08:2023"); math.Abs(got-1) > 0.03 {
		t.Errorf("on this day, untouched, averages %.3f", got)
	}
	// "Less" weighs on the kind, not on the people of the story.
	less := &Learning{Seed: "library:a"}
	for range 10 {
		less.Observe("person_together:person:a+person:b", true, false, false, false, true)
	}
	if kind, person := less.Arms["kind:person"], less.Arms["person:person:a"]; kind.Beta <= person.Beta {
		t.Errorf("less: kind %+v, person %+v", kind, person)
	}
	// Other libraries sample apart.
	other := &Learning{Seed: "library:b"}
	day := time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC)
	if empty.Coefficient(day, "trip:x") == other.Coefficient(day, "trip:x") {
		t.Error("two libraries drew the same sample")
	}
}

func TestLearningOrdersTheStoriesAndLetsNoneIn(t *testing.T) {
	photos, index := titleLibrary(t)
	today := time.Date(2025, 5, 11, 0, 0, 0, 0, time.UTC)
	keys := func(stories []Story) []string {
		var out []string
		for _, s := range stories {
			out = append(out, s.Key)
		}
		return out
	}
	base, _ := Prepare(photos, index, Product, nil).Day(today, History{})
	if want := []string{"on_this_day:05-11:2023", "trip:2024-05-10"}; !slices.Equal(keys(base), want) {
		t.Fatalf("without learning %v, want %v", keys(base), want)
	}
	tripsLiked := &Learning{Seed: "library:a"}
	for range 60 {
		tripsLiked.Observe("trip:2023-05-10", true, true, true, false, false)
		tripsLiked.Observe("on_this_day:01-01:2023", false, false, false, true, false)
	}
	learning := Product
	learning.Learn = true
	// Trips first now. Which trip and which year's day fill the two places
	// follows the order too: the 2023 trip shares photos with 2023's day,
	// so whichever goes first keeps the other out.
	got, _ := Prepare(photos, index, learning, nil).Day(today, History{Learning: tripsLiked})
	if want := []string{"trip:2023-05-10", "on_this_day:05-11:2024"}; !slices.Equal(keys(got), want) {
		t.Errorf("with trips liked %v, want %v", keys(got), want)
	}

	// The 2023 trip's photos matter little now, and it falls under the
	// quality line: liked as trips are, it stays out.
	for _, p := range photos {
		importance := 0.9
		if strings.HasPrefix(p.Key, "trip1-") {
			importance = 0.1
		}
		p.Importance = &importance
	}
	under := map[string]bool{}
	for _, s := range Prepare(photos, index, Product, nil).candidates(today) {
		under[s.Key] = s.Content < QualityLine
	}
	if !under["trip:2023-05-10"] {
		t.Fatalf("the weak trip is over the quality line: %v", under)
	}
	got, _ = Prepare(photos, index, learning, nil).Day(today, History{Learning: tripsLiked})
	if len(got) == 0 {
		t.Fatal("nothing chosen")
	}
	for _, s := range got {
		if under[s.Key] {
			t.Errorf("%s, under the quality line, was chosen with trips liked", s.Key)
		}
	}
	for _, p := range photos {
		p.Importance = nil
	}
	// Learning that dislikes everything changes no story chosen.
	disliked := &Learning{Seed: "library:a"}
	for range 200 {
		disliked.Observe("trip:2023-05-10", false, false, false, true, true)
		disliked.Observe("on_this_day:01-01:2023", false, false, false, true, true)
	}
	got, _ = Prepare(photos, index, learning, nil).Day(today, History{Learning: disliked})
	a, b := keys(got), keys(base)
	slices.Sort(a)
	slices.Sort(b)
	if !slices.Equal(a, b) {
		t.Errorf("with everything disliked %v, want the same stories as %v", a, b)
	}
	// With Learn off, as the product runs, the learning is not read.
	if got, _ := Prepare(photos, index, Product, nil).Day(today, History{Learning: tripsLiked}); !slices.Equal(keys(got), keys(base)) {
		t.Errorf("Learn off: %v", keys(got))
	}
}

func TestThePreferenceNeedsTwentyPositivesAndSplitsSixty(t *testing.T) {
	axis := func(i int, noise float32) []float32 {
		v := make([]float32, 8)
		v[i] = 1
		v[7] = noise
		return v
	}
	var few [][]float32
	for i := range LeastPositives - 1 {
		few = append(few, axis(0, float32(i)/100))
	}
	if NewPreference(few, nil) != nil {
		t.Errorf("%d positives made a preference", len(few))
	}
	one := NewPreference(append(few, axis(0, 0.2)), [][]float32{axis(1, 0)})
	if one == nil || len(one.Centres) != 1 {
		t.Fatalf("20 positives: %+v", one)
	}
	if near, far, against := one.Score(unit(axis(0, 0))), one.Score(unit(axis(2, 0))), one.Score(unit(axis(1, 0))); near <= far || far <= against {
		t.Errorf("scores near %.3f, elsewhere %.3f, like the negatives %.3f", near, far, against)
	}
	// Children and mountains: three groups, three centres, and a photo of
	// any of them scores higher than one of none.
	var many [][]float32
	for i := range ManyPositives {
		many = append(many, axis(i%3, float32(i)/1000))
	}
	split := NewPreference(many, nil)
	if split == nil || len(split.Centres) != Centres {
		t.Fatalf("60 positives: %+v", split)
	}
	for group := range 3 {
		if split.Score(unit(axis(group, 0))) < 0.95 {
			t.Errorf("group %d scores %.3f; it was averaged away", group, split.Score(unit(axis(group, 0))))
		}
	}
	if split.Score(unit(axis(4, 0))) > 0.1 {
		t.Errorf("a photo of none of the groups scores %.3f", split.Score(unit(axis(4, 0))))
	}
}
