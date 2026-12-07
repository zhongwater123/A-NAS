package aiworker_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/aiworker"
	"github.com/zhongwater123/A-NAS/internal/aiworker/aiworkertest"
	"github.com/zhongwater123/A-NAS/internal/photos"
)

func TestInfoAndImageEmbeddingCrossTheSocket(t *testing.T) {
	socket := aiworkertest.Serve(t, func(request aiworker.Request, file *os.File) *aiworker.Response {
		switch request.Op {
		case aiworker.OpInfo:
			return &aiworker.Response{OK: true, Model: "fake-1", Dimensions: 2, MemoryBytes: 1 << 30}
		case aiworker.OpEmbedImage:
			if file == nil {
				return &aiworker.Response{Error: &aiworker.WireError{Code: aiworker.CodeInvalidInput, Message: "no image"}}
			}
			content, _ := io.ReadAll(file)
			return &aiworker.Response{OK: true, Vector: aiworkertest.Encode([]float32{float32(len(content)), 0.5})}
		case aiworker.OpEmbedQuery:
			if file != nil {
				return nil
			}
			return &aiworker.Response{OK: true, Vector: aiworkertest.Encode([]float32{float32(len([]rune(request.Text))), 1})}
		}
		return nil
	})
	client := aiworker.Client{SocketPath: socket}

	info, err := client.Info(context.Background())
	if err != nil || info != (photos.EmbedderInfo{Model: "fake-1", Dimensions: 2, MemoryBytes: 1 << 30}) {
		t.Fatalf("Info() = %+v, %v", info, err)
	}
	image := filepath.Join(t.TempDir(), "thumbnail.jpg")
	if err := os.WriteFile(image, []byte("seven b"), 0o600); err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(image)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = file.Close() }()
	vector, err := client.EmbedImage(context.Background(), file)
	if err != nil || len(vector) != 2 || vector[0] != 7 || vector[1] != 0.5 {
		t.Fatalf("EmbedImage() = %v, %v; want the Worker to read the 7 bytes behind the descriptor", vector, err)
	}
	vector, err = client.EmbedQuery(context.Background(), "海边的猫")
	if err != nil || len(vector) != 2 || vector[0] != 4 {
		t.Fatalf("EmbedQuery() = %v, %v; want the Worker to receive the four characters", vector, err)
	}
}

func TestOnlyAnUnreachableWorkerIsUnavailable(t *testing.T) {
	missing := aiworker.Client{SocketPath: filepath.Join(t.TempDir(), "absent.sock")}
	if _, err := missing.Info(context.Background()); !errors.Is(err, photos.ErrAIUnavailable) {
		t.Fatalf("Info() without a Worker error = %v, want ErrAIUnavailable", err)
	}

	socket := aiworkertest.Serve(t, func(request aiworker.Request, _ *os.File) *aiworker.Response {
		switch request.Op {
		case aiworker.OpInfo:
			return &aiworker.Response{Error: &aiworker.WireError{Code: aiworker.CodeUnavailable, Message: "model file missing"}}
		default:
			return nil // the Worker dies after reading the request
		}
	})
	client := aiworker.Client{SocketPath: socket}
	if _, err := client.Info(context.Background()); !errors.Is(err, photos.ErrAIUnavailable) {
		t.Fatalf("Info() without a model error = %v, want ErrAIUnavailable", err)
	}
	_, err := client.EmbedImage(context.Background(), os.Stdin)
	if err == nil || errors.Is(err, photos.ErrAIUnavailable) {
		t.Fatalf("EmbedImage() after the Worker died error = %v; it must spend an attempt", err)
	}
}

func TestRejectedInputAndTimeouts(t *testing.T) {
	stall := make(chan struct{})
	t.Cleanup(func() { close(stall) })
	socket := aiworkertest.Serve(t, func(request aiworker.Request, _ *os.File) *aiworker.Response {
		if request.Op == aiworker.OpInfo {
			<-stall
			return nil
		}
		return &aiworker.Response{Error: &aiworker.WireError{Code: aiworker.CodeInvalidInput, Message: "not an image"}}
	})
	client := aiworker.Client{SocketPath: socket, Timeout: 200 * time.Millisecond}

	if _, err := client.EmbedImage(context.Background(), os.Stdin); !errors.Is(err, photos.ErrAIRejected) {
		t.Fatalf("EmbedImage() of a bad input error = %v, want ErrAIRejected", err)
	}
	started := time.Now()
	if _, err := client.Info(context.Background()); err == nil || time.Since(started) > 5*time.Second {
		t.Fatalf("Info() from a stalled Worker = %v after %s; want a timeout", err, time.Since(started))
	}
}

func TestDetectionAndReleaseCrossTheSocket(t *testing.T) {
	// The fake serves each connection on its own goroutine.
	var mu sync.Mutex
	var released []string
	socket := aiworkertest.Serve(t, func(request aiworker.Request, file *os.File) *aiworker.Response {
		if request.Op == aiworker.OpRelease {
			mu.Lock()
			released = append(released, request.What)
			mu.Unlock()
		}
		return aiworkertest.WithDetector(aiworkertest.Deterministic("fake-1", 2), "detector-1")(request, file)
	})
	client := aiworker.Client{SocketPath: socket}
	info, err := client.Info(context.Background())
	if err != nil || info.Detector != "detector-1" {
		t.Fatalf("Info() = %+v, %v; want the detector named", info, err)
	}
	image := filepath.Join(t.TempDir(), "input.jpg")
	content := []byte("an upright photo with things in it")
	if err := os.WriteFile(image, content, 0o600); err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(image)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = file.Close() }()
	model, boxes, err := client.DetectObjects(context.Background(), file)
	want := aiworkertest.HashBoxes(content)
	if err != nil || model != "detector-1" || len(boxes) != len(want) {
		t.Fatalf("DetectObjects() = %q, %v, %v; want %d boxes", model, boxes, err, len(want))
	}
	for i, box := range boxes {
		if box.Class != int(want[i][0]) || box.Score != float32(want[i][1]) || box.X1 != float32(want[i][4]) {
			t.Fatalf("box %d = %+v, want %v", i, box, want[i])
		}
	}
	if err := client.Release(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	if err := client.Release(context.Background(), true); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	got := slices.Clone(released)
	mu.Unlock()
	if len(got) != 2 || got[0] != "detector" || got[1] != "all" {
		t.Fatalf("released %v", got)
	}

	malformed := aiworkertest.Serve(t, func(aiworker.Request, *os.File) *aiworker.Response {
		return &aiworker.Response{OK: true, Model: "detector-1", Boxes: [][]float64{{1.5, 0.9, 0, 0, 1, 1}}}
	})
	if _, _, err := (aiworker.Client{SocketPath: malformed}).DetectObjects(context.Background(), file); err == nil {
		t.Fatal("DetectObjects() accepted a box whose class is not a whole number")
	}
}

// The photo service stops a detection when someone starts using the device by
// cancelling its context: the client hangs up, which the Worker watches for.
func TestFacesCrossTheSocket(t *testing.T) {
	socket := aiworkertest.Serve(t, aiworkertest.WithFaces(aiworkertest.Deterministic("fake-1", 2), "faces-1"))
	client := aiworker.Client{SocketPath: socket}
	info, err := client.Info(context.Background())
	if err != nil || info.Faces != "faces-1" || info.Detector != "" {
		t.Fatalf("Info() = %+v, %v; want the face models named", info, err)
	}
	dir := t.TempDir()
	found := 0
	for i := range 12 {
		content := []byte(fmt.Sprintf("an upright photo %d", i))
		path := filepath.Join(dir, fmt.Sprintf("input-%d.jpg", i))
		if err := os.WriteFile(path, content, 0o600); err != nil {
			t.Fatal(err)
		}
		file, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		model, faces, err := client.DetectFaces(context.Background(), file)
		_ = file.Close()
		want := aiworkertest.HashFaces(content)
		if err != nil || model != "faces-1" || len(faces) != len(want) {
			t.Fatalf("DetectFaces() = %q, %v, %v; want %d faces", model, faces, err, len(want))
		}
		for j, face := range faces {
			if face.Box[2] != float32(want[j].Box[2]) || face.Landmarks[9] != float32(want[j].Landmarks[9]) ||
				face.Score != float32(want[j].Score) || len(face.Vector) != aiworkertest.FaceDimensions {
				t.Fatalf("face %d = %+v, want %+v", j, face, want[j])
			}
		}
		found += len(faces)
	}
	if found == 0 {
		t.Fatal("the fake found no faces in twelve photos")
	}
}

func TestAnimalsCrossTheSocket(t *testing.T) {
	socket := aiworkertest.Serve(t, aiworkertest.WithAnimals(aiworkertest.Deterministic("fake-1", 2), "animals-1"))
	client := aiworker.Client{SocketPath: socket}
	info, err := client.Info(context.Background())
	if err != nil || info.Animals != "animals-1" || info.Faces != "" {
		t.Fatalf("Info() = %+v, %v; want the animal model named", info, err)
	}
	content := []byte("an upright photo")
	path := filepath.Join(t.TempDir(), "input.jpg")
	if err := os.WriteFile(path, content, 0o600); err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = file.Close() }()
	boxes := [][4]float32{{0.25, 0.5, 0.75, 1}, {0, 0, 0.5, 0.5}}
	model, vectors, err := client.EmbedAnimals(context.Background(), file, boxes)
	if err != nil || model != "animals-1" || len(vectors) != len(boxes) {
		t.Fatalf("EmbedAnimals() = %q, %v, %v; want a vector per box", model, vectors, err)
	}
	for i, box := range boxes {
		want := aiworkertest.HashAnimal(content, [4]float64{float64(box[0]), float64(box[1]), float64(box[2]), float64(box[3])})
		if vectors[i][0] != want[0] || vectors[i][aiworkertest.AnimalDimensions-1] != want[aiworkertest.AnimalDimensions-1] {
			t.Fatalf("vector %d = %v, want %v", i, vectors[i], want)
		}
	}
}

func TestCancellingADetectionHangsUp(t *testing.T) {
	dir, err := os.MkdirTemp("", "ai")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	socket := filepath.Join(dir, "ai.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	hungUp := make(chan struct{})
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		// Read the request, then wait for the client to go away.
		_, _ = io.Copy(io.Discard, conn)
		close(hungUp)
	}()
	image := filepath.Join(t.TempDir(), "input.jpg")
	if err := os.WriteFile(image, []byte("photo"), 0o600); err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(image)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = file.Close() }()
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(100*time.Millisecond, cancel)
	_, _, err = (aiworker.Client{SocketPath: socket}).DetectObjects(ctx, file)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("DetectObjects() error = %v, want context.Canceled", err)
	}
	select {
	case <-hungUp:
	case <-time.After(5 * time.Second):
		t.Fatal("the Worker never saw the client hang up")
	}
}

func TestInfoNamesTheCardDescriberApart(t *testing.T) {
	// #952 P0-8: cards described off the device weigh only the Worker.
	socket := aiworkertest.Serve(t, func(request aiworker.Request, _ *os.File) *aiworker.Response {
		if request.Op != aiworker.OpInfo {
			return nil
		}
		return &aiworker.Response{OK: true, Model: "fake-1", Dimensions: 2, MemoryBytes: 1 << 30,
			OCRModel: "reader-1", OCRMemoryBytes: 4 << 30, DescribeModel: "remote:m@describer.example", DescribeMemoryBytes: 1 << 29}
	})
	info, err := aiworker.Client{SocketPath: socket}.Info(context.Background())
	if err != nil || info.Describer != "remote:m@describer.example" || info.DescriberMemoryBytes != 1<<29 || info.OCRMemoryBytes != 4<<30 {
		t.Fatalf("Info() = %+v, %v; want the describer and its memory apart from the reader's", info, err)
	}
}

func TestReadingTextCrossesTheSocket(t *testing.T) {
	var mu sync.Mutex
	var requests []aiworker.Request
	socket := aiworkertest.Serve(t, func(request aiworker.Request, file *os.File) *aiworker.Response {
		switch request.Op {
		case aiworker.OpInfo:
			return &aiworker.Response{OK: true, Model: "fake-1", Dimensions: 2, MemoryBytes: 1 << 30,
				OCRModel: "reader-1", OCRMemoryBytes: 4 << 30}
		case aiworker.OpReadText:
			if file == nil {
				return nil
			}
			mu.Lock()
			requests = append(requests, request)
			mu.Unlock()
			content, _ := io.ReadAll(file)
			return &aiworker.Response{OK: true, Model: "reader-1", Reading: &aiworker.WireReading{
				Text: string(content), Finish: "stop",
				Logprobs: []aiworker.WireTokenProb{{Token: "回", LogProb: -0.25}, {Token: "单", LogProb: 0}},
			}}
		}
		return nil
	})
	client := aiworker.Client{SocketPath: socket}
	info, err := client.Info(context.Background())
	if err != nil || info.OCR != "reader-1" || info.OCRMemoryBytes != 4<<30 || info.MemoryBytes != 1<<30 {
		t.Fatalf("Info() = %+v, %v; want the reader and its memory apart from the other models'", info, err)
	}
	if info.Describer != "" || info.DescriberMemoryBytes != 0 {
		t.Fatalf("Info() = %+v; a Worker that names no describer leaves it to the photo library", info)
	}
	path := filepath.Join(t.TempDir(), "receipt.jpg")
	if err := os.WriteFile(path, []byte("回单"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, schema := range []json.RawMessage{nil, json.RawMessage(`{"金额":""}`)} {
		file, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		model, reading, err := client.ReadText(context.Background(), file, schema)
		_ = file.Close()
		want := photos.Reading{Text: "回单", Finish: "stop", Tokens: []photos.TokenProb{{Token: "回", LogProb: -0.25}, {Token: "单"}}}
		if err != nil || model != "reader-1" || reading.Text != want.Text || reading.Finish != want.Finish ||
			!slices.Equal(reading.Tokens, want.Tokens) {
			t.Fatalf("ReadText(%s) = %q, %+v, %v; want %+v", schema, model, reading, err, want)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if len(requests) != 2 || requests[0].Kind != "text" || requests[0].Schema != nil ||
		requests[1].Kind != "fields" || string(requests[1].Schema) != `{"金额":""}` {
		t.Fatalf("the Worker received %+v; want a text reading, then the fields of the schema", requests)
	}
}

func TestATokenIsATokenAndItsLogProbability(t *testing.T) {
	var reading aiworker.WireReading
	if err := json.Unmarshal([]byte(`{"text":"回","logprobs":[["回",-0.5]],"finish":"stop"}`), &reading); err != nil ||
		len(reading.Logprobs) != 1 || reading.Logprobs[0] != (aiworker.WireTokenProb{Token: "回", LogProb: -0.5}) {
		t.Fatalf("Unmarshal() = %+v, %v", reading, err)
	}
	encoded, err := json.Marshal(reading.Logprobs)
	if err != nil || string(encoded) != `[["回",-0.5]]` {
		t.Fatalf("Marshal() = %s, %v", encoded, err)
	}
	for _, bad := range []string{`[["回"]]`, `[["回",-0.5,1]]`, `[[-0.5,"回"]]`, `[{"token":"回"}]`} {
		if err := json.Unmarshal([]byte(bad), &reading.Logprobs); err == nil {
			t.Errorf("Unmarshal(%s) succeeded", bad)
		}
	}
}

func TestDescribingACardSendsEveryFrameInOrder(t *testing.T) {
	var mu sync.Mutex
	var received []string
	var layout aiworker.Request
	socket := aiworkertest.ServeFiles(t, func(request aiworker.Request, files []*os.File) *aiworker.Response {
		if request.Op != aiworker.OpDescribeFrames {
			return nil
		}
		mu.Lock()
		defer mu.Unlock()
		layout, received = request, nil
		for _, file := range files {
			content, _ := io.ReadAll(file)
			received = append(received, string(content))
		}
		switch received[0] {
		case "past the context":
			return &aiworker.Response{Error: &aiworker.WireError{Code: aiworker.CodeInvalidRequest, Message: "too many"}}
		case "rambling":
			return &aiworker.Response{Error: &aiworker.WireError{Code: aiworker.CodeInvalidResult, Message: "no schema"}}
		}
		return &aiworker.Response{OK: true, Model: "reader-1", Template: "montage-card/v1", Description: json.RawMessage(`{"summary":"雪山"}`)}
	})
	client := aiworker.Client{SocketPath: socket}
	frames := func(contents ...string) []*os.File {
		t.Helper()
		var files []*os.File
		for i, content := range contents {
			path := filepath.Join(t.TempDir(), fmt.Sprintf("key%d.jpg", i))
			if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
				t.Fatal(err)
			}
			file, err := os.Open(path)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = file.Close() })
			files = append(files, file)
		}
		return files
	}
	card := photos.CardLayout{Offsets: []float64{0, 1.5, 3}, Groups: []int{1, 1, 2}, Duration: 4.25}
	model, template, description, err := client.DescribeFrames(context.Background(), frames("一", "二", "三"), card)
	if err != nil || model != "reader-1" || template != "montage-card/v1" || string(description) != `{"summary":"雪山"}` {
		t.Fatalf("DescribeFrames() = %q, %q, %s, %v", model, template, description, err)
	}
	mu.Lock()
	if !slices.Equal(received, []string{"一", "二", "三"}) || !slices.Equal(layout.Offsets, card.Offsets) ||
		!slices.Equal(layout.Groups, card.Groups) || layout.Duration != card.Duration {
		t.Fatalf("the Worker received %q with %+v; want every frame in order and the layout", received, layout)
	}
	mu.Unlock()
	if _, _, _, err := client.DescribeFrames(context.Background(), frames("past the context", "b", "c"), card); !errors.Is(err, photos.ErrAIRejected) {
		t.Fatalf("DescribeFrames() of an invalid request error = %v, want ErrAIRejected", err)
	}
	if _, _, _, err := client.DescribeFrames(context.Background(), frames("rambling", "b", "c"), card); !errors.Is(err, photos.ErrAIInvalidResult) {
		t.Fatalf("DescribeFrames() of an answer past the schema error = %v, want ErrAIInvalidResult", err)
	}
}
