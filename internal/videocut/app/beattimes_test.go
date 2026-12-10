package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// TestBeatTimesOfACardDescribedFromSomeOfItsFrames reads the photo library's
// montage-card/v3 sample, which the AI Worker's tests produce: a card of 14
// key frames described from 11, whose beats name their frames among the 14.
func TestBeatTimesOfACardDescribedFromSomeOfItsFrames(t *testing.T) {
	content, err := os.ReadFile(filepath.Join("..", "..", "photos", "testdata", "montage-card-v3.json"))
	if err != nil {
		t.Fatal(err)
	}
	var sample struct {
		Offsets     []float64       `json:"offsets"`
		Kept        []int           `json:"kept"`
		Description json.RawMessage `json:"description"`
	}
	if err := json.Unmarshal(content, &sample); err != nil {
		t.Fatal(err)
	}
	want := make([]float64, len(sample.Kept))
	for n, k := range sample.Kept {
		want[n] = sample.Offsets[k]
	}
	if seen, ok := beatTimes(sample.Description, sample.Offsets); !ok || !slices.Equal(seen, want) {
		t.Fatalf("beatTimes() = %v, %v; want %v", seen, ok, want)
	}
}
