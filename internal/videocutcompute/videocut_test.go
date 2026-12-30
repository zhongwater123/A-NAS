//go:build linux

package videocutcompute_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"syscall"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// startWorker starts the Python Worker on a socket of its own, bound before
// it starts as its unit's socket is, after prelude (Python with the Worker's
// module imported as worker); or skips without the AI runtime's python.
func startWorker(t *testing.T, prelude string) videocutcompute.Client {
	t.Helper()
	python := os.Getenv("ANAS_VIDEOCUT_PYTHON")
	if python == "" {
		python = "python3"
	}
	if err := exec.Command(python, "-c", "import numpy, PIL").Run(); err != nil {
		t.Skipf("%s cannot import NumPy and Pillow: the AI runtime's python can (ANAS_VIDEOCUT_PYTHON)", python)
	}
	dir, err := os.MkdirTemp("", "compute")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	socket := filepath.Join(dir, "compute.sock")
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: socket, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	inherited, err := listener.File()
	if err != nil {
		t.Fatal(err)
	}
	program := "from anas_videocut import worker\n" + prelude + "\nworker.main([])"
	worker := exec.Command("sh", "-c", `export LISTEN_PID=$$; exec "$0" "$@"`, python, "-c", program)
	worker.Dir = filepath.Join("..", "..", "ai")
	worker.Env = append(os.Environ(), "PYTHONDONTWRITEBYTECODE=1", "LISTEN_FDS=1")
	worker.ExtraFiles = []*os.File{inherited}
	worker.Stderr = os.Stderr
	// The Worker ends with the test binary, which a test timeout ends without cleanups.
	worker.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
	if err := worker.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = worker.Process.Kill(); _ = worker.Wait(); _ = listener.Close(); _ = inherited.Close() })
	return videocutcompute.Client{SocketPath: socket}
}

// The VideoCut service's calls (app.Compute) against the Worker: the
// case is ai/tests/test_videocut_worker.py's tiny_case, one picture of two
// two-second slots from a card of two beats.
func TestTheVideoCutServicesCallsReachTheWorker(t *testing.T) {
	client := startWorker(t, "")
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()

	card := videocutcompute.CatalogCard{ID: "c1", Video: "v", Start: 0, End: 20, Times: []float64{3, 12}, Frames: []string{"f1", "f2"},
		Answer: json.RawMessage(`{"beats":[{"shot_size":"远景","what":"海"},{"shot_size":"全景","what":"船"}]}`)}
	usable, err := client.Catalog(ctx, videocutcompute.CatalogRequest{Cards: []videocutcompute.CatalogCard{card}, Measures: map[string]json.RawMessage{}})
	if err != nil || len(usable) != 1 || usable[0] != "c1" {
		t.Fatalf("Catalog() = %v, %v", usable, err)
	}

	const dims = 8
	request := videocutcompute.FillRequest{FPS: 30, Cards: map[string]videocutcompute.CatalogCard{"c1": card}, Catalog: []string{"c1"},
		Music:   json.RawMessage(`{"parts":[{"level":"主歌"}]}`),
		Planned: json.RawMessage(`{"answer":{"parts":[{"name":"开场","pictures":[{"beats":["c1/1","c1/2"],"shows":"海","link":""}]}]},"slots":[[[[0.0,2.0],[2.0,4.0]]]]}`),
		Picked:  json.RawMessage(`{"parts":[{"scenes":[{"cards":["c1"],"query":"海边"}]}]}`),
		Known:   map[string][2]float64{}}
	var vectors []float32
	for i := range 10 {
		request.Rows = append(request.Rows, videocutcompute.FillRow{Video: "v", Start: float64(2 * i), End: float64(2*i + 2)})
		row := make([]float32, dims)
		var norm float64
		for d := range dims {
			row[d] = 0.1
			if d == i {
				row[d] = 1.1
			}
			norm += float64(row[d] * row[d])
		}
		for d := range row {
			row[d] /= float32(math.Sqrt(norm))
		}
		vectors = append(vectors, row...)
	}
	var answer videocutcompute.FillAnswer
	for range 10 {
		if answer, err = client.Fill(ctx, request, vectors, dims); err != nil {
			t.Fatal(err)
		}
		if answer.Need == nil {
			break
		}
		// The keyframe's whole span is clear.
		key := make([]byte, videocutcompute.FrameWidth*videocutcompute.FrameHeight)
		after := make([]byte, 3*len(key))
		span, err := client.Clear(ctx, videocutcompute.ClearRequest{Key: answer.Need.Key, Lo: answer.Need.Lo, Hi: answer.Need.Hi}, key, after, nil, 3, 0)
		if err != nil {
			t.Fatal(err)
		}
		if span != [2]float64{answer.Need.Lo, answer.Need.Hi} {
			t.Fatalf("Clear() = %v for %+v", span, answer.Need)
		}
		request.Known[answer.Need.Name] = span
	}
	if answer.Need != nil || len(answer.Short) != 0 || len(answer.Clips) == 0 {
		t.Fatalf("Fill() = %+v", answer)
	}
	frames := 0
	for _, raw := range answer.Clips {
		// The one field this reads of a clip (domain.Clip in VideoCut, which
		// this leaf package does not import, #639).
		var clip struct {
			Share float64 `json:"share"`
		}
		if err := json.Unmarshal(raw, &clip); err != nil {
			t.Fatal(err)
		}
		frames += int(math.Round(clip.Share * 30))
	}
	if frames != 120 {
		t.Fatalf("the clips take %d frames: %s", frames, answer.Clips)
	}

	// Pinned the other way round (#596), each slot is led by its pin.
	request.Pins = []videocutcompute.FillPin{{Part: 1, Picture: 1, Slot: [2]float64{0, 2}, Beat: "c1/2"}, {Part: 1, Picture: 1, Slot: [2]float64{2, 4}, Beat: "c1/1"}}
	request.Known = map[string][2]float64{}
	for range 10 {
		if answer, err = client.Fill(ctx, request, vectors, dims); err != nil {
			t.Fatal(err)
		}
		if answer.Need == nil {
			break
		}
		request.Known[answer.Need.Name] = [2]float64{answer.Need.Lo, answer.Need.Hi}
	}
	var leads []string
	for _, raw := range answer.Clips {
		var clip struct {
			Beat string     `json:"beat"`
			Slot [2]float64 `json:"slot"`
		}
		if err := json.Unmarshal(raw, &clip); err != nil {
			t.Fatal(err)
		}
		leads = append(leads, fmt.Sprintf("%s@%v", clip.Beat, clip.Slot))
	}
	if answer.Need != nil || len(answer.Short) != 0 || !slices.Equal(leads, []string{"c1/2@[0 2]", "c1/1@[2 4]"}) {
		t.Fatalf("Fill() with pins = %v, %+v", leads, answer)
	}
	request.Pins[1].Slot = [2]float64{2.5, 4}
	if _, err := client.Fill(ctx, request, vectors, dims); !errors.Is(err, videocutcompute.ErrWorkerRefused) {
		t.Fatalf("Fill() with a gap between pins = %v", err)
	}

	alike, err := client.Likeness(ctx, vectors[:2*dims], vectors[:dims], dims)
	if err != nil {
		t.Fatal(err)
	}
	want := 0.0
	for d := range dims {
		want += float64((vectors[d] + vectors[dims+d]) / 2 * vectors[d])
	}
	var norm float64
	for d := range dims {
		mean := float64((vectors[d] + vectors[dims+d]) / 2)
		norm += mean * mean
	}
	if want /= math.Sqrt(norm); math.Abs(alike-want) > 1e-5 {
		t.Fatalf("Likeness() = %v, want %v", alike, want)
	}
}

// Use the same fixture as ai/tests/test_videocut_retrieval.py across the real socket.
// Only the model and tokenizer are substituted in the standard test runtime.
func TestRetrieveAcrossWorker(t *testing.T) {
	raw, err := os.ReadFile("../../ai/tests/jd.json")
	if err != nil {
		t.Fatal(err)
	}
	var request videocutcompute.RetrievalRequest
	if err := json.Unmarshal(raw, &request); err != nil {
		t.Fatal(err)
	}
	prelude := `
from anas_videocut import retrieval
import numpy as np
def encode(texts):
    return np.array([[1, 0] if "鲸鱼" in t else [0, 1] for t in texts])
retrieval.providers = lambda: (encode, list)
`
	if os.Getenv("ANAS_JD_MODEL") != "" {
		prelude = ""
	}
	client := startWorker(t, prelude)
	if err := client.PrepareRetrieval(t.Context(), nil); err != nil {
		t.Fatalf("prepare: %v", err)
	}
	got, err := client.Retrieve(t.Context(), request)
	if err != nil || len(got) != 3 || got[0].Index != 1 || got[0].Score != 3.0/61 || got[0].Text.Dense <= 0 || got[0].Text.BM25 <= 0 || got[2].Text.BM25 != 0 {
		t.Fatalf("retrieve: %v, %v", got, err)
	}
	request.Query = "不存在"
	request.Peak = .5
	got, err = client.Retrieve(t.Context(), request)
	if err != nil || len(got) != 0 {
		t.Fatalf("empty: %v, %v", got, err)
	}
}

// Documents no one has described are found by their pictures, without word
// scores; ai/tests/test_videocut_retrieval.py reads the same sample.
func TestRetrieveAcrossWorkerWithoutDescriptions(t *testing.T) {
	raw, err := os.ReadFile("../../ai/tests/jd-undescribed.json")
	if err != nil {
		t.Fatal(err)
	}
	var request videocutcompute.RetrievalRequest
	if err := json.Unmarshal(raw, &request); err != nil {
		t.Fatal(err)
	}
	client := startWorker(t, `
from anas_videocut import retrieval
import numpy as np
retrieval.providers = lambda: (lambda texts: np.array([[1, 0] if "鲸鱼" in t else [0, 1] for t in texts]), list)
`)
	got, err := client.Retrieve(t.Context(), request)
	if err != nil {
		t.Fatal(err)
	}
	var found []int
	for _, m := range got {
		found = append(found, m.Index)
		if (m.Text == nil) != request.Documents[m.Index].Undescribed {
			t.Errorf("document %d: words %v", m.Index, m.Text)
		}
	}
	if !slices.Equal(found, []int{3, 1, 0, 4}) {
		t.Fatalf("found %v", found)
	}
}

// The bound of a search by pictures is the Worker's;
// ai/tests/test_videocut_retrieval.py reads the same sample.
func TestPassingPeaksAcrossWorker(t *testing.T) {
	raw, err := os.ReadFile("../../ai/tests/picture-gate.json")
	if err != nil {
		t.Fatal(err)
	}
	var sample struct {
		Peaks  []float64
		Passes []bool
	}
	if err := json.Unmarshal(raw, &sample); err != nil {
		t.Fatal(err)
	}
	client := startWorker(t, "")
	passes, err := client.PassingPeaks(t.Context(), sample.Peaks)
	if err != nil || !slices.Equal(passes, sample.Passes) {
		t.Fatalf("PassingPeaks() = %v, %v; want %v", passes, err, sample.Passes)
	}
	if passes, err := client.PassingPeaks(t.Context(), []float64{}); err != nil || len(passes) != 0 {
		t.Fatalf("no searches: %v, %v", passes, err)
	}
}

// Word scores for a document without words, or none for one with, are not an
// answer.
func TestRetrieveRejectsWordScoresThatDoNotFitTheDocument(t *testing.T) {
	for _, c := range []struct {
		text        string
		undescribed bool
	}{{"None", false}, {`{"dense": .5, "bm25": 0}`, true}} {
		client := startWorker(t, `worker.OPS["retrieve"] = lambda request, arrays: {"matches": [{"index": 0, "score": .01, "text": `+c.text+`}]}`)
		_, err := client.Retrieve(t.Context(), videocutcompute.RetrievalRequest{Query: "鲸鱼", Peak: .8, Documents: []videocutcompute.SearchDocument{{Undescribed: c.undescribed}}})
		if !errors.Is(err, videocutcompute.ErrWorkerRefused) {
			t.Fatalf("%+v: %v", c, err)
		}
	}
}

// What was prepared is not turned into vectors again by the search.
func TestASearchUsesThePreparedDocuments(t *testing.T) {
	raw, err := os.ReadFile("../../ai/tests/jd.json")
	if err != nil {
		t.Fatal(err)
	}
	var request videocutcompute.RetrievalRequest
	if err := json.Unmarshal(raw, &request); err != nil {
		t.Fatal(err)
	}
	client := startWorker(t, `
from anas_videocut import retrieval
import numpy as np
prepared = []
def encode(texts):
    if len(texts) > 1:
        if prepared:
            raise RuntimeError("encoded again")
        prepared.extend(texts)
    return np.array([[1, 0] if "鲸鱼" in t else [0, 1] for t in texts])
retrieval.providers = lambda: (encode, list)
`)
	if err := client.PrepareRetrieval(t.Context(), request.Documents); err != nil {
		t.Fatalf("prepare: %v", err)
	}
	if got, err := client.Retrieve(t.Context(), request); err != nil || len(got) != 3 {
		t.Fatalf("retrieve: %v, %v", got, err)
	}
}

// A Worker that cannot load the model says so; the next search tries again.
func TestPrepareRetrievalAcrossWorker(t *testing.T) {
	client := startWorker(t, `
from anas_videocut import retrieval
def broken():
    raise RuntimeError("missing VideoCut search bundle")
retrieval.providers = broken
`)
	if err := client.PrepareRetrieval(t.Context(), nil); !errors.Is(err, videocutcompute.ErrFailed) {
		t.Fatalf("without the model: %v", err)
	}
}

func TestRetrieveRejectsLegacyWorkerWithoutRawScores(t *testing.T) {
	client := startWorker(t, `worker.OPS["retrieve"] = lambda request, arrays: {"matches": [{"index": 0, "score": .02}]}`)
	_, err := client.Retrieve(t.Context(), videocutcompute.RetrievalRequest{Query: "鲸鱼", Documents: []videocutcompute.SearchDocument{{Scene: "海面"}}})
	if !errors.Is(err, videocutcompute.ErrWorkerRefused) {
		t.Fatalf("legacy matches without scores: %v", err)
	}
}
