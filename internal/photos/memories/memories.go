// Package memories holds what the photo service needs to score a photo for
// the memories from the image vector it already keeps
// (docs/architecture/photo-memories.md#回忆信号): the importance head (K1),
// the document score (S3), the aesthetic score (S6) and the sensitive-picture
// query (S7's first path), with the hard lines S3 and S7 draw.
//
// signals.v1.json is written by ai/eval/memories_signals_export.py from the
// offline experiment's own definitions; both sides' tests read
// testdata/vectors.json, so the scores here are the experiment's.
package memories

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"math"
	"slices"
)

//go:embed signals.v1.json
var signalsV1 []byte

// The query groups; each scores a photo by its best match among the group's phrases.
const (
	GroupDocument          = "document"
	GroupAestheticPositive = "aesthetic_positive"
	GroupAestheticNegative = "aesthetic_negative"
	GroupNudity            = "nudity"
	GroupInjury            = "injury"
)

var groups = []string{GroupAestheticNegative, GroupAestheticPositive, GroupDocument, GroupInjury, GroupNudity}

// Signals is a set of weights, phrases and lines for one vector model.
type Signals struct {
	// Version names the definitions; a photo scored under another version is
	// scored again.
	Version string
	// Model is the image vector model the head and lines were set for; with
	// any other model no photo is scored.
	Model   string
	Weights []float64
	Bias    float64
	// Queries maps each group to its phrases, encoded as search queries are.
	Queries map[string][]string
	// DocumentLine and NudityLine are S3's and S7's hard lines: a photo whose
	// score reaches one stays out of the memories.
	DocumentLine, NudityLine float64
}

// V1 returns the signals built into this program.
func V1() (Signals, error) { return Parse(signalsV1) }

// Parse reads signals written by ai/eval/memories_signals_export.py.
func Parse(data []byte) (Signals, error) {
	var raw struct {
		Version string `json:"version"`
		Model   string `json:"model"`
		Head    struct {
			Weights []float64 `json:"weights"`
			Bias    *float64  `json:"bias"`
		} `json:"head"`
		Queries map[string][]string `json:"queries"`
		Lines   struct {
			Document *float64 `json:"document"`
			Nudity   *float64 `json:"nudity"`
		} `json:"lines"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return Signals{}, fmt.Errorf("memories signals: %w", err)
	}
	if raw.Version == "" || raw.Model == "" || len(raw.Head.Weights) == 0 || raw.Head.Bias == nil ||
		raw.Lines.Document == nil || raw.Lines.Nudity == nil {
		return Signals{}, fmt.Errorf("memories signals need a version, a model, a head and both lines")
	}
	for _, w := range append(slices.Clone(raw.Head.Weights), *raw.Head.Bias, *raw.Lines.Document, *raw.Lines.Nudity) {
		if math.IsNaN(w) || math.IsInf(w, 0) {
			return Signals{}, fmt.Errorf("memories signals: a weight or line is not a number")
		}
	}
	if len(raw.Queries) != len(groups) {
		return Signals{}, fmt.Errorf("memories signals need the groups %v", groups)
	}
	for _, group := range groups {
		phrases := raw.Queries[group]
		if len(phrases) == 0 {
			return Signals{}, fmt.Errorf("memories signals: group %q has no phrases", group)
		}
		for _, phrase := range phrases {
			if phrase == "" {
				return Signals{}, fmt.Errorf("memories signals: group %q has an empty phrase", group)
			}
		}
	}
	return Signals{
		Version: raw.Version, Model: raw.Model, Weights: raw.Head.Weights, Bias: *raw.Head.Bias,
		Queries: raw.Queries, DocumentLine: *raw.Lines.Document, NudityLine: *raw.Lines.Nudity,
	}, nil
}

// Texts lists every phrase once, in a fixed order, for the Worker to encode.
func (s Signals) Texts() []string {
	seen := map[string]bool{}
	var texts []string
	for _, group := range groups {
		for _, phrase := range s.Queries[group] {
			if !seen[phrase] {
				seen[phrase] = true
				texts = append(texts, phrase)
			}
		}
	}
	return texts
}

// Values are one photo's vector signals. A value that could not be computed
// is nil, never 0 (the spec's D2).
type Values struct {
	Importance *float64 `json:"importance"`
	Document   *float64 `json:"document"`
	Aesthetic  *float64 `json:"aesthetic"`
	Nudity     *float64 `json:"nudity"`
	Injury     *float64 `json:"injury"`
}

// Score computes a photo's values from its L2-normalised vector and the
// phrases' vectors. It reports false when the vector's length is not the
// head's or a phrase has no vector yet.
func (s Signals) Score(vector []float32, phrases map[string][]float32) (Values, bool) {
	if len(vector) != len(s.Weights) {
		return Values{}, false
	}
	best := map[string]float64{}
	for _, group := range groups {
		top := math.Inf(-1)
		for _, phrase := range s.Queries[group] {
			query, ok := phrases[phrase]
			if !ok || len(query) != len(vector) {
				return Values{}, false
			}
			top = math.Max(top, dot32(vector, query))
		}
		best[group] = top
	}
	importance := s.Bias
	for i, w := range s.Weights {
		importance += float64(vector[i]) * w
	}
	aesthetic := best[GroupAestheticPositive] - best[GroupAestheticNegative]
	return Values{
		Importance: &importance, Document: ptr(best[GroupDocument]), Aesthetic: &aesthetic,
		Nudity: ptr(best[GroupNudity]), Injury: ptr(best[GroupInjury]),
	}, true
}

// Blocked reports which hard line, if any, keeps a photo out: "document" (S3)
// or "nudity" (S7's vector path).
func (s Signals) Blocked(v Values) string {
	switch {
	case v.Nudity != nil && *v.Nudity >= s.NudityLine:
		return GroupNudity
	case v.Document != nil && *v.Document >= s.DocumentLine:
		return GroupDocument
	}
	return ""
}

// dot32 is the cosine of two L2-normalised vectors, summed in float64.
func dot32(a, b []float32) float64 {
	var sum float64
	for i := range a {
		sum += float64(a[i]) * float64(b[i])
	}
	return sum
}

func ptr(v float64) *float64 { return &v }
