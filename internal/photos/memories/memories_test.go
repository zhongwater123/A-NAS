package memories

import (
	"encoding/json"
	"math"
	"os"
	"strings"
	"testing"
)

func TestV1(t *testing.T) {
	s, err := V1()
	if err != nil {
		t.Fatal(err)
	}
	if s.Version != "memories-signals/v1" || len(s.Weights) != 768 || s.DocumentLine != 0.72 || s.NudityLine != 0.6723 {
		t.Fatalf("V1 = %s, %d weights, lines %v %v", s.Version, len(s.Weights), s.DocumentLine, s.NudityLine)
	}
	for _, kept := range []string{"书页", "手写笔记", "试卷"} {
		for _, phrase := range s.Queries[GroupDocument] {
			if phrase == kept {
				t.Errorf("document queries hold %q, which memories keep", kept)
			}
		}
	}
	if texts := s.Texts(); len(texts) < 50 || texts[0] == "" {
		t.Errorf("Texts() = %d phrases", len(texts))
	}
}

// The fixture is ai/tests/test_memories_signals_export.py's: the offline
// experiment's scores for small vectors over the real phrase lists.
func TestScoreMatchesTheOfflineExperiment(t *testing.T) {
	raw, err := os.ReadFile("testdata/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Signals      json.RawMessage      `json:"signals"`
		QueryVectors map[string][]float32 `json:"queryVectors"`
		Photos       []struct {
			Vector []float32 `json:"vector"`
			Values Values    `json:"values"`
		} `json:"photos"`
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	s, err := Parse(fixture.Signals)
	if err != nil {
		t.Fatal(err)
	}
	if len(fixture.Photos) == 0 {
		t.Fatal("no photos in the fixture")
	}
	for i, photo := range fixture.Photos {
		got, ok := s.Score(photo.Vector, fixture.QueryVectors)
		if !ok {
			t.Fatalf("photo %d: not scored", i)
		}
		for name, pair := range map[string][2]*float64{
			"importance": {got.Importance, photo.Values.Importance}, "document": {got.Document, photo.Values.Document},
			"aesthetic": {got.Aesthetic, photo.Values.Aesthetic}, "nudity": {got.Nudity, photo.Values.Nudity},
			"injury": {got.Injury, photo.Values.Injury},
		} {
			if pair[0] == nil || pair[1] == nil || math.Abs(*pair[0]-*pair[1]) > 1e-6 {
				t.Errorf("photo %d %s = %v, want %v", i, name, deref(pair[0]), deref(pair[1]))
			}
		}
	}
	// Without every phrase's vector, or with a vector of another length, nothing is scored.
	delete(fixture.QueryVectors, s.Queries[GroupInjury][0])
	if _, ok := s.Score(fixture.Photos[0].Vector, fixture.QueryVectors); ok {
		t.Error("scored without every phrase")
	}
	if _, ok := s.Score(make([]float32, 3), fixture.QueryVectors); ok {
		t.Error("scored a vector of another length")
	}
}

func TestBlocked(t *testing.T) {
	s := Signals{DocumentLine: 0.72, NudityLine: 0.6723}
	for _, tc := range []struct {
		document, nudity *float64
		want             string
	}{
		{new(0.72), new(0.1), GroupDocument},
		{new(0.9), new(0.6723), GroupNudity},
		{new(0.71), new(0.67), ""},
		{nil, nil, ""},
	} {
		if got := s.Blocked(Values{Document: tc.document, Nudity: tc.nudity}); got != tc.want {
			t.Errorf("Blocked(%v, %v) = %q, want %q", deref(tc.document), deref(tc.nudity), got, tc.want)
		}
	}
}

func TestParseRejectsBrokenSignals(t *testing.T) {
	good := `{"version":"v","model":"m","head":{"weights":[1],"bias":0},"lines":{"document":0.7,"nudity":0.6},
"queries":{"document":["a"],"aesthetic_positive":["b"],"aesthetic_negative":["c"],"nudity":["d"],"injury":["e"]}}`
	if _, err := Parse([]byte(good)); err != nil {
		t.Fatalf("Parse(good) = %v", err)
	}
	for name, text := range map[string]string{
		"no model":      strings.Replace(good, `"model":"m"`, `"model":""`, 1),
		"no bias":       strings.Replace(good, `,"bias":0`, ``, 1),
		"no line":       strings.Replace(good, `"nudity":0.6`, `"x":0.6`, 1),
		"missing group": strings.Replace(good, `,"injury":["e"]`, ``, 1),
		"empty phrase":  strings.Replace(good, `["e"]`, `[""]`, 1),
		"empty group":   strings.Replace(good, `["e"]`, `[]`, 1),
		"not json":      "{",
	} {
		if _, err := Parse([]byte(text)); err == nil {
			t.Errorf("%s: Parse accepted it", name)
		}
	}
}

func deref(v *float64) any {
	if v == nil {
		return nil
	}
	return *v
}
