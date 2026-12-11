package photos_test

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/photos/memories"
)

// colourMemories scores the colour embedder's photos: red stands for a
// sensitive picture, blue for a document, and the head likes green.
func colourMemories(t *testing.T, model string) *memories.Signals {
	t.Helper()
	signals, err := memories.Parse([]byte(`{"version": "memories-signals/v1", "model": "` + model + `",
"head": {"weights": [0, 1, 0], "bias": 0.5}, "lines": {"document": 0.9, "nudity": 0.9},
"queries": {"document": ["蓝色文件"], "aesthetic_positive": ["绿色风景"], "aesthetic_negative": ["白色杂物"],
  "nudity": ["红色画面"], "injury": ["白色伤口"]}}`))
	if err != nil {
		t.Fatal(err)
	}
	return &signals
}

func TestMemorySignalsScoreTheStoredVectors(t *testing.T) {
	ctx := context.Background()
	embedder := &colorEmbedder{}
	service, err := photos.Open(filepath.Join(t.TempDir(), "photos"), photos.Options{Now: newClock().Now,
		DisableCapacityReserve: true, AI: embedder, Labels: colourLabels(t, "other"), Memories: colourMemories(t, "colour-1")})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = service.Close() })
	private, _ := libraries(t, service, namedAlice)
	redPhoto := importPhoto(t, service, namedAlice, private.ID, "", "red.png", red)
	bluePhoto := importPhoto(t, service, namedAlice, private.ID, "", "blue.png", blue)
	if scored, err := service.ScoreMemorySignals(ctx, 10); err != nil || scored != 0 {
		t.Fatalf("before any vector: scored %d, %v", scored, err)
	}
	index(t, service, embedder)

	if scored, err := service.ScoreMemorySignals(ctx, 1); err != nil || scored != 1 {
		t.Fatalf("first round: scored %d, %v; want one photo a batch", scored, err)
	}
	if scored, err := service.ScoreMemorySignals(ctx, 10); err != nil || scored != 1 {
		t.Fatalf("second round: scored %d, %v", scored, err)
	}
	if scored, err := service.ScoreMemorySignals(ctx, 10); err != nil || scored != 0 {
		t.Fatalf("third round: scored %d, %v; want nothing left", scored, err)
	}
	signals := colourMemories(t, "colour-1")
	for _, tc := range []struct {
		asset   photos.Asset
		blocked string
	}{{redPhoto, memories.GroupNudity}, {bluePhoto, memories.GroupDocument}} {
		model, encoded, ok, err := service.MemorySignals(ctx, tc.asset.ID)
		if err != nil || !ok || model != "colour-1" {
			t.Fatalf("%s: %q, %v, %v", tc.asset.Name, model, ok, err)
		}
		var values memories.Values
		if err := json.Unmarshal([]byte(encoded), &values); err != nil {
			t.Fatal(err)
		}
		// The head is the bias plus the vector's green, which is small for both.
		if values.Importance == nil || *values.Importance <= 0.5 || *values.Importance >= 0.7 {
			t.Errorf("%s: importance out of range (%s)", tc.asset.Name, encoded)
		}
		if got := signals.Blocked(values); got != tc.blocked {
			t.Errorf("%s: blocked by %q, want %q (%s)", tc.asset.Name, got, tc.blocked, encoded)
		}
	}
}
