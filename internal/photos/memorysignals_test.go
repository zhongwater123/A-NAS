package photos_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"slices"
	"sync"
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

// signallingEmbedder adds the Worker's signal models to the face fake: the
// faces it is sent come back as blinks, so the test sees which boxes it got.
type signallingEmbedder struct {
	*facingEmbedder
	smu         sync.Mutex
	signalModel string
	sent        [][][4]float32
	inputs      [][]byte
}

func (s *signallingEmbedder) Info(ctx context.Context) (photos.EmbedderInfo, error) {
	info, err := s.facingEmbedder.Info(ctx)
	s.smu.Lock()
	defer s.smu.Unlock()
	if err == nil {
		info.Signals = s.signalModel
	}
	return info, err
}

func (s *signallingEmbedder) PhotoSignals(_ context.Context, input *os.File, faces [][4]float32) (string, photos.PixelSignals, error) {
	content, err := io.ReadAll(input)
	if err != nil {
		return "", photos.PixelSignals{}, err
	}
	s.smu.Lock()
	defer s.smu.Unlock()
	s.sent = append(s.sent, faces)
	s.inputs = append(s.inputs, content)
	blinks := make([]*float64, len(faces))
	for i := range faces {
		blink := float64(faces[i][0])
		blinks[i] = &blink
	}
	return s.signalModel, photos.PixelSignals{Sharpness: float64(len(content)), SharpnessTiles: 1, Brightness: 128,
		PHash: "0123456789abcdef", Blink: blinks}, nil
}

func TestPixelSignalsReadThisRoundsFaces(t *testing.T) {
	ctx := context.Background()
	service, root := newPeopleService(t)
	private, _ := libraries(t, service, alice)
	worker := &signallingEmbedder{facingEmbedder: newFacingEmbedder(), signalModel: "signals-1"}
	two := importPhoto(t, service, alice, private.ID, "", "two.png", peoplePhoto(t, 1, 0, 1))
	none := importPhoto(t, service, alice, private.ID, "", "none.png", peoplePhoto(t, 2))
	organise(t, service, worker)

	if len(worker.sent) != 2 || len(worker.faceInputs) != 2 {
		t.Fatalf("signals of %d photos, face scans of %d; want both photos once", len(worker.sent), len(worker.faceInputs))
	}
	for i, input := range worker.inputs {
		if !bytes.Equal(input, worker.faceInputs[i]) {
			t.Errorf("signal input %d is not the face scan's input", i)
		}
	}
	for _, tc := range []struct {
		asset photos.Asset
		faces int
	}{{two, 2}, {none, 0}} {
		model, encoded, ok, err := service.PixelSignals(ctx, tc.asset.ID)
		var stored photos.PixelSignals
		if err != nil || !ok || model != "signals-1" || json.Unmarshal([]byte(encoded), &stored) != nil {
			t.Fatalf("%s: %q, %q, %v, %v", tc.asset.Name, model, encoded, ok, err)
		}
		if len(stored.Blink) != tc.faces {
			t.Errorf("%s: %d blinks, want one per face (%s)", tc.asset.Name, len(stored.Blink), encoded)
		}
	}

	// New signal models come with a release and score every photo again
	// with the stored faces; the face scans stay.
	worker.smu.Lock()
	worker.signalModel = "signals-2"
	worker.smu.Unlock()
	_ = service.Close()
	service = openPeopleService(t, root)
	organise(t, service, worker)
	if len(worker.sent) != 4 || len(worker.faceInputs) != 2 {
		t.Fatalf("after new signal models: %d signal runs, %d face scans; want 4 and 2", len(worker.sent), len(worker.faceInputs))
	}
	// The same boxes, read back from the stored scan (to 65,535ths).
	counts := func(sent [][][4]float32) []int {
		var n []int
		for _, faces := range sent {
			n = append(n, len(faces))
		}
		slices.Sort(n)
		return n
	}
	if got, want := counts(worker.sent[2:]), counts(worker.sent[:2]); !slices.Equal(got, want) {
		t.Errorf("rescored with %v faces, first time %v; want the stored scan's boxes", got, want)
	}
	if model, _, _, _ := service.PixelSignals(ctx, two.ID); model != "signals-2" {
		t.Errorf("model after rescoring = %q", model)
	}
}
