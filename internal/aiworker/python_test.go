package aiworker_test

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
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/aiworker"
	"github.com/zhongwater123/A-NAS/internal/aiworker/aiworkertest"
	"github.com/zhongwater123/A-NAS/internal/photos"
)

// The Go client and the Python Worker in ai/ must agree on framing, vector
// and box encoding, descriptor passing, error codes and release; the fakes
// need no model.
func TestPythonWorkerSpeaksTheProtocol(t *testing.T) {
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 is not installed")
	}
	dir, err := os.MkdirTemp("", "ai")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	socket := filepath.Join(dir, "ai.sock")
	// The Worker gets the socket already listening, as systemd's anas-ai.socket
	// passes it in production, so connections queue until it accepts them.
	// LISTEN_PID must be the Worker's own, which only the shell it execs from knows.
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: socket, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	listener.SetUnlinkOnClose(false)
	inherited, err := listener.File()
	if err != nil {
		t.Fatal(err)
	}
	worker := exec.Command("sh", "-c", `export LISTEN_PID=$$; exec "$0" "$@"`, python, "-m", "anas_ai.worker",
		"--fake", "--fake-detector", "--fake-faces", "--fake-animals", "--fake-reader", "--fake-signals",
		"--idle-seconds", "60")
	worker.Dir = filepath.Join("..", "..", "ai")
	worker.Env = append(os.Environ(), "PYTHONDONTWRITEBYTECODE=1", "LISTEN_FDS=1")
	worker.ExtraFiles = []*os.File{inherited}
	worker.Stderr = os.Stderr
	err = worker.Start()
	// Only the Worker holds the socket now: if it dies, connections are
	// refused at once instead of waiting in the queue.
	_ = inherited.Close()
	_ = listener.Close()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = worker.Process.Kill() })
	exited := make(chan error, 1)
	go func() { exited <- worker.Wait() }()

	client := aiworker.Client{SocketPath: socket}
	starting, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	info, err := client.Info(starting)
	if err != nil || info.Model != "fake-sha256-768" || info.Dimensions != 768 || info.Detector != "fake-detector-sha256" ||
		info.Faces != "fake-faces-sha256" || info.Animals != "fake-animals-sha256" || info.Signals != "fake-signals-sha256" {
		t.Fatalf("Info() = %+v, %v", info, err)
	}
	open := func(content string) *os.File {
		t.Helper()
		path := filepath.Join(t.TempDir(), "thumbnail.jpg")
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		file, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = file.Close() })
		return file
	}
	embed := func(content string) []float32 {
		t.Helper()
		vector, err := client.EmbedImage(context.Background(), open(content))
		if err != nil {
			t.Fatalf("EmbedImage() error = %v", err)
		}
		return vector
	}
	query := func(text string) []float32 {
		t.Helper()
		vector, err := client.EmbedQuery(context.Background(), text)
		if err != nil || len(vector) != 768 {
			t.Fatalf("EmbedQuery(%q) = %d values, %v", text, len(vector), err)
		}
		return vector
	}
	if a, b, c := query("海边的猫"), query("海边的猫"), query("车库里的电动车"); a[0] != b[0] || a[0] == c[0] {
		t.Fatal("equal queries must give equal vectors and different queries different ones")
	}
	first, again, other := embed("thumbnail"), embed("thumbnail"), embed("another thumbnail")
	var norm float64
	for _, value := range first {
		norm += float64(value) * float64(value)
	}
	if len(first) != 768 || math.Abs(norm-1) > 1e-4 {
		t.Fatalf("vector of %d values with squared norm %f", len(first), norm)
	}
	if first[0] != again[0] || first[767] != again[767] || first[0] == other[0] {
		t.Fatal("equal images must give equal vectors and different images different ones")
	}

	// The Python fake detector and aiworkertest derive the same boxes.
	for _, content := range []string{"photo 1", "photo 2", "photo 3", "photo 4", "photo 5"} {
		model, boxes, err := client.DetectObjects(context.Background(), open(content))
		want := aiworkertest.HashBoxes([]byte(content))
		if err != nil || model != "fake-detector-sha256" || len(boxes) != len(want) {
			t.Fatalf("DetectObjects(%q) = %q, %v, %v; want %d boxes", content, model, boxes, err, len(want))
		}
		for i, box := range boxes {
			if box.Class != int(want[i][0]) || math.Abs(float64(box.Score)-want[i][1]) > 1e-4 ||
				math.Abs(float64(box.X0)-want[i][2]) > 1e-4 || math.Abs(float64(box.Y1)-want[i][5]) > 1e-4 {
				t.Fatalf("DetectObjects(%q) box %d = %+v, want %v", content, i, box, want[i])
			}
		}
	}
	// Faces and animal vectors arrive whole: unit vectors, boxes in the image.
	unit := func(vector []float32) bool {
		var norm float64
		for _, value := range vector {
			norm += float64(value) * float64(value)
		}
		return math.Abs(norm-1) < 1e-3
	}
	faces := 0
	for _, content := range []string{"photo 1", "photo 2", "photo 3", "photo 4", "photo 5", "photo 6"} {
		model, found, err := client.DetectFaces(context.Background(), open(content))
		if err != nil || model != "fake-faces-sha256" {
			t.Fatalf("DetectFaces(%q) = %q, %v", content, model, err)
		}
		for _, face := range found {
			if len(face.Vector) != 128 || !unit(face.Vector) || face.Box[2] <= face.Box[0] || face.Landmarks[9] == 0 {
				t.Fatalf("DetectFaces(%q) face = %+v", content, face)
			}
		}
		faces += len(found)
	}
	if faces == 0 {
		t.Fatal("the fake found no faces in six photos")
	}
	model, vectors, err := client.EmbedAnimals(context.Background(), open("photo 1"), [][4]float32{{0.1, 0.2, 0.5, 0.9}, {0.5, 0, 1, 0.5}})
	if err != nil || model != "fake-animals-sha256" || len(vectors) != 2 || len(vectors[1]) != 64 || !unit(vectors[1]) {
		t.Fatalf("EmbedAnimals() = %q, %d vectors, %v", model, len(vectors), err)
	}

	// The memories' signals: one blink per face box sent, nulls where nothing was computed.
	model, signals, err := client.PhotoSignals(context.Background(), open("photo 1"), [][4]float32{{0.1, 0.1, 0.4, 0.5}, {0.5, 0.2, 0.9, 0.7}})
	if err != nil || model != "fake-signals-sha256" || len(signals.Blink) != 2 || signals.SharpnessFace == nil ||
		len(signals.PHash) != 16 || signals.NSFW["fake-nsfw"] == 0 {
		t.Fatalf("PhotoSignals(two faces) = %q, %+v, %v", model, signals, err)
	}
	if _, again, err := client.PhotoSignals(context.Background(), open("photo 1"), nil); err != nil ||
		again.SharpnessFace != nil || len(again.Blink) != 0 || again.PHash != signals.PHash {
		t.Fatalf("PhotoSignals(no faces) = %+v, %v; want the same hash, no face values", again, err)
	}

	// A card's key frames travel one descriptor each, up to 20 in a message.
	describe := func(count int, marker string) (string, string, json.RawMessage, error) {
		t.Helper()
		frames := make([]*os.File, count)
		card := photos.CardLayout{Duration: float64(2 * count)}
		for i := range frames {
			frames[i] = open(fmt.Sprintf("%skey frame %d", marker, i))
			card.Offsets, card.Groups = append(card.Offsets, float64(2*i)), append(card.Groups, i+1)
		}
		return client.DescribeFrames(context.Background(), frames, card)
	}
	for _, count := range []int{3, 20} {
		model, template, description, err := describe(count, "")
		var answer struct {
			Beats []struct {
				Frames []int `json:"frames"`
			} `json:"beats"`
			Summary string `json:"summary"`
		}
		if err != nil || model != "fake-reader-sha256" || template != "montage-card/v1" ||
			json.Unmarshal(description, &answer) != nil || len(answer.Beats) != count ||
			answer.Beats[count-1].Frames[0] != count || answer.Summary == "" {
			t.Fatalf("DescribeFrames(%d frames) = %q, %q, %s, %v", count, model, template, description, err)
		}
	}
	if _, _, _, err := describe(21, ""); !errors.Is(err, photos.ErrAIRejected) || !strings.Contains(err.Error(), "descriptors") {
		t.Fatalf("DescribeFrames(21 frames) error = %v, want the Worker's invalid_request", err)
	}
	if _, _, _, err := describe(3, "fake:invalid"); !errors.Is(err, photos.ErrAIInvalidResult) {
		t.Fatalf("DescribeFrames() of an answer past the schema error = %v, want the Worker's invalid_result", err)
	}
	if _, _, _, err := describe(3, "fake:too-long"); !errors.Is(err, photos.ErrAIRejected) {
		t.Fatalf("DescribeFrames() past the context error = %v, want ErrAIRejected", err)
	}

	// The memories' titles answer as the shared fixture says, which
	// ai/tests/test_memories_title.py checks on the Worker's side.
	var fixture struct {
		DescribePhotos struct {
			Photos []string `json:"photos"`
			Answer struct {
				Model    string    `json:"model"`
				Template string    `json:"template"`
				Captions []*string `json:"captions"`
			} `json:"answer"`
		} `json:"describe_photos"`
		WriteTitle struct {
			Request photos.TitleRequest `json:"request"`
			Answer  struct {
				Model    string              `json:"model"`
				Template string              `json:"template"`
				Title    photos.WrittenTitle `json:"title"`
			} `json:"answer"`
		} `json:"write_title"`
	}
	data, err := os.ReadFile(filepath.Join("..", "photos", "testdata", "memories-title", "protocol.json"))
	if err != nil || json.Unmarshal(data, &fixture) != nil {
		t.Fatalf("the titles' fixture: %v", err)
	}
	var thumbnails []*os.File
	for _, content := range fixture.DescribePhotos.Photos {
		thumbnails = append(thumbnails, open(content))
	}
	model, template, captions, err := client.DescribePhotos(context.Background(), thumbnails)
	want := fixture.DescribePhotos.Answer
	if err != nil || model != want.Model || template != want.Template || !reflect.DeepEqual(captions, want.Captions) {
		t.Fatalf("DescribePhotos() = %q, %q, %v, %v; want %+v", model, template, captions, err, want)
	}
	model, template, title, err := client.WriteTitle(context.Background(), fixture.WriteTitle.Request)
	wantTitle := fixture.WriteTitle.Answer
	if err != nil || model != wantTitle.Model || template != wantTitle.Template || !reflect.DeepEqual(title, wantTitle.Title) {
		t.Fatalf("WriteTitle() = %q, %q, %+v, %v; want %+v", model, template, title, err, wantTitle)
	}
	if _, _, _, err := client.DescribePhotos(context.Background(), append(thumbnails, thumbnails...)); !errors.Is(err, photos.ErrAIRejected) {
		t.Fatalf("DescribePhotos(6 photos) error = %v, want the Worker's invalid_request", err)
	}
	broken := fixture.WriteTitle.Request
	broken.Facts = json.RawMessage(`{"kind": "holiday"}`)
	if _, _, _, err := client.WriteTitle(context.Background(), broken); !errors.Is(err, photos.ErrAIRejected) {
		t.Fatalf("WriteTitle(unknown kind) error = %v, want the Worker's invalid_request", err)
	}

	if err := client.Release(context.Background(), false); err != nil {
		t.Fatalf("Release(detector) error = %v", err)
	}
	if err := client.Release(context.Background(), true); err != nil {
		t.Fatalf("Release(all) error = %v", err)
	}
	select {
	case err := <-exited:
		if err != nil {
			t.Fatalf("the Worker did not exit cleanly after releasing everything: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the Worker was still running 10 s after releasing everything")
	}
}
