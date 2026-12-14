package memories

import (
	"hash/fnv"
	"math"
	"math/rand/v2"
	"slices"
	"strings"
)

// L2 (docs/specs/photo-memories.md#6-反馈成员的行为怎么回到排序): a Beta
// distribution per story kind, named person and theme, learnt from what the
// library's members did with the stories they were shown; Thompson sampling
// turns them into a coefficient on the story score. The coefficient orders
// the stories that passed the quality line and never lets one in.
const (
	// LeastCoefficient and MostCoefficient bound the coefficient: 0.5 + θ.
	LeastCoefficient, MostCoefficient = 0.5, 1.5
)

// Prior is the Beta prior every arm starts from. Its weight (Alpha + Beta)
// is how many observations it takes to move a coefficient halfway; a family
// sees at most three stories a day, so it is kept heavy until a month of
// real behaviour says otherwise (docs/architecture/photo-memories.md#学习).
var Prior = Counts{Alpha: 5, Beta: 5}

// What each thing a member did adds to the arms of the story: watching to
// the end, keeping it (favourite, album) count for it; a story shown and
// never opened counts a little against it; hiding it counts against all its
// arms and "less" against its kind.
const (
	OpenedWeight    = 1.0
	FinishedWeight  = 1.0
	KeptWeight      = 2.0
	UnopenedWeight  = 0.5
	HiddenWeight    = 3.0
	LessKindWeight  = 3.0
	learnSeedPrefix = "memories-learn/v1"
)

// Counts are the successes (Alpha) and failures (Beta) of one arm, or a
// prior.
type Counts struct{ Alpha, Beta float64 }

// Learning is what L2 and L3 learnt of one library.
type Learning struct {
	// Arms are the observations by arm (ArmsOf); the prior is added when
	// sampling.
	Arms map[string]Counts
	// Seed keeps the samples apart between libraries; the same library
	// samples the same coefficients all day.
	Seed string
	// Preference is L3, nil while there are too few positives.
	Preference *Preference
}

// ArmsOf names the arms of a story key: its kind, then its people or theme.
func ArmsOf(key string) []string {
	kind, rest, _ := strings.Cut(key, ":")
	switch {
	case strings.HasPrefix(kind, "person_"):
		arms := []string{"kind:person"}
		for person := range strings.SplitSeq(rest, "+") {
			if person != "" {
				arms = append(arms, "person:"+person)
			}
		}
		return arms
	case kind == "theme":
		return []string{"kind:theme", "theme:" + rest}
	}
	return []string{"kind:" + kind}
}

// Observe adds what one member did with one shown story to the arms.
func (l *Learning) Observe(key string, opened, finished, kept, hidden, less bool) {
	if l.Arms == nil {
		l.Arms = map[string]Counts{}
	}
	arms := ArmsOf(key)
	add := func(arm string, alpha, beta float64) {
		c := l.Arms[arm]
		c.Alpha += alpha
		c.Beta += beta
		l.Arms[arm] = c
	}
	var alpha, beta float64
	if opened {
		alpha += OpenedWeight
	} else {
		beta += UnopenedWeight
	}
	if finished {
		alpha += FinishedWeight
	}
	if kept {
		alpha += KeptWeight
	}
	if hidden {
		beta += HiddenWeight
	}
	for _, arm := range arms {
		add(arm, alpha, beta)
	}
	if less {
		add(arms[0], 0, LessKindWeight)
	}
}

// Coefficient is the story's Thompson sample for today: 0.5 plus the mean
// of one Beta sample per arm, so 0.5–1.5 and about 1 without data. The
// sample is drawn from a source seeded by the library, the day and the arm.
func (l *Learning) Coefficient(today Date, key string) float64 {
	arms := ArmsOf(key)
	total := 0.0
	for _, arm := range arms {
		c := l.Arms[arm]
		h := fnv.New64a()
		_, _ = h.Write([]byte(learnSeedPrefix + "\x00" + l.Seed + "\x00" + today.Format("2006-01-02") + "\x00" + arm))
		//nolint:gosec // G404: a seeded sample, the same all day; nothing to guess.
		rng := rand.New(rand.NewPCG(h.Sum64(), 0x6d656d6f72696573))
		total += BetaSample(rng, Prior.Alpha+c.Alpha, Prior.Beta+c.Beta)
	}
	return min(MostCoefficient, max(LeastCoefficient, LeastCoefficient+total/float64(len(arms))))
}

// BetaSample draws from Beta(a, b), a, b > 0, as X/(X+Y) of two Gamma draws.
func BetaSample(rng *rand.Rand, a, b float64) float64 {
	x, y := gammaSample(rng, a), gammaSample(rng, b)
	if x+y == 0 {
		return a / (a + b)
	}
	return x / (x + y)
}

// gammaSample draws from Gamma(shape, 1) (Marsaglia and Tsang, 2000); a
// shape below 1 is boosted by U^(1/shape).
func gammaSample(rng *rand.Rand, shape float64) float64 {
	if shape < 1 {
		return gammaSample(rng, shape+1) * math.Pow(rng.Float64(), 1/shape)
	}
	d := shape - 1.0/3
	c := 1 / math.Sqrt(9*d)
	for {
		x := rng.NormFloat64()
		v := 1 + c*x
		if v <= 0 {
			continue
		}
		v = v * v * v
		u := rng.Float64()
		if u < 1-0.0331*x*x*x*x || math.Log(u) < 0.5*x*x+d*(1-v+math.Log(v)) {
			return d * v
		}
	}
}

// L3: the photos the members kept are positives, the ones they took out of
// a story or deleted are negatives.
const (
	// LeastPositives turns the preference on; ManyPositives splits the
	// positives into at most Centres interest centres, so that liking the
	// children and the mountains is not averaged into neither.
	LeastPositives = 20
	ManyPositives  = 60
	Centres        = 3
	centreRounds   = 20
)

// Preference is a library's content preference: the interest centres and
// the mean of the negatives, all unit vectors.
type Preference struct {
	Centres  [][]float32
	Negative []float32
}

// NewPreference learns the preference from the vectors of the positives and
// negatives, in a stable order; nil with fewer than LeastPositives
// positives.
func NewPreference(positives, negatives [][]float32) *Preference {
	positives = slices.DeleteFunc(slices.Clone(positives), func(v []float32) bool { return len(v) == 0 })
	if len(positives) < LeastPositives {
		return nil
	}
	p := &Preference{}
	if len(positives) >= ManyPositives {
		p.Centres = kMeans(positives, Centres)
	} else {
		p.Centres = [][]float32{unitMean(positives)}
	}
	if negatives = slices.DeleteFunc(slices.Clone(negatives), func(v []float32) bool { return len(v) == 0 }); len(negatives) > 0 {
		p.Negative = unitMean(negatives)
	}
	return p
}

// Score is how close a photo's unit vector is to the nearest interest
// centre, less how close it is to the negatives: −2 to 2, comparable within
// a library as K1's percentile takes it.
func (p *Preference) Score(v []float32) float64 {
	best := math.Inf(-1)
	for _, c := range p.Centres {
		best = max(best, dot(v, c))
	}
	if p.Negative != nil {
		best -= dot(v, p.Negative)
	}
	return best
}

// kMeans is spherical k-means with a farthest-first start from the first
// vector, so the same positives give the same centres.
func kMeans(vectors [][]float32, k int) [][]float32 {
	centres := [][]float32{unit(vectors[0])}
	for len(centres) < k {
		far, farthest := -1, math.Inf(1)
		for i, v := range vectors {
			near := math.Inf(-1)
			for _, c := range centres {
				near = max(near, dot(v, c))
			}
			if near < farthest {
				far, farthest = i, near
			}
		}
		if far < 0 || farthest > 0.999 {
			break
		}
		centres = append(centres, unit(vectors[far]))
	}
	assign := make([]int, len(vectors))
	for range centreRounds {
		changed := false
		for i, v := range vectors {
			best, bestDot := 0, math.Inf(-1)
			for j, c := range centres {
				if d := dot(v, c); d > bestDot {
					best, bestDot = j, d
				}
			}
			if assign[i] != best {
				assign[i], changed = best, true
			}
		}
		for j := range centres {
			var members [][]float32
			for i, v := range vectors {
				if assign[i] == j {
					members = append(members, v)
				}
			}
			if len(members) > 0 {
				centres[j] = unitMean(members)
			}
		}
		if !changed {
			break
		}
	}
	return centres
}

func unitMean(vectors [][]float32) []float32 {
	sum := make([]float64, len(vectors[0]))
	for _, v := range vectors {
		for i, x := range v {
			sum[i] += float64(x)
		}
	}
	out := make([]float32, len(sum))
	for i, x := range sum {
		out[i] = float32(x / float64(len(vectors)))
	}
	return unit(out)
}

func unit(v []float32) []float32 {
	norm := 0.0
	for _, x := range v {
		norm += float64(x) * float64(x)
	}
	out := make([]float32, len(v))
	if norm == 0 {
		return out
	}
	scale := 1 / math.Sqrt(norm)
	for i, x := range v {
		out[i] = float32(float64(x) * scale)
	}
	return out
}
