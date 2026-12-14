package photos_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

// titlingEmbedder is the reading Worker that also writes the memories'
// titles: every photo gets the same caption, and title says what each call
// of write_title answers.
type titlingEmbedder struct {
	*readingEmbedder
	tmu      sync.Mutex
	caption  *string
	describe error
	title    func(request photos.TitleRequest) (photos.WrittenTitle, error)
	requests []photos.TitleRequest
	photos   []int
}

func (e *titlingEmbedder) DescribePhotos(_ context.Context, files []*os.File) (string, string, []*string, error) {
	for _, file := range files {
		if content, err := io.ReadAll(file); err != nil || len(content) == 0 {
			return "", "", nil, errors.New("a thumbnail could not be read")
		}
	}
	e.tmu.Lock()
	defer e.tmu.Unlock()
	e.photos = append(e.photos, len(files))
	if e.describe != nil {
		return "", "", nil, e.describe
	}
	captions := make([]*string, len(files))
	for i := range captions {
		captions[i] = e.caption
	}
	return e.model, "memories-photo/v1", captions, nil
}

func (e *titlingEmbedder) WriteTitle(_ context.Context, request photos.TitleRequest) (string, string, photos.WrittenTitle, error) {
	e.tmu.Lock()
	e.requests = append(e.requests, request)
	title := e.title
	e.tmu.Unlock()
	written, err := title(request)
	return e.model, "memories-title/v1", written, err
}

func (e *titlingEmbedder) calls() (described, titled int) {
	e.tmu.Lock()
	defer e.tmu.Unlock()
	return len(e.photos), len(e.requests)
}

func answering(title, source string) func(photos.TitleRequest) (photos.WrittenTitle, error) {
	return func(photos.TitleRequest) (photos.WrittenTitle, error) {
		return photos.WrittenTitle{Title: title, Source: source, Rejected: [][]string{}}, nil
	}
}

func TestTheReaderTitlesTodaysMemoriesAndThePhotoServiceChecksThem(t *testing.T) {
	ctx := context.Background()
	service, _ := memoryService(t)
	private, _ := libraries(t, service, namedAlice)
	mine := importDay(t, service, namedAlice, private.ID, 10,
		"IMG_20241008_100000.jpg", "IMG_20241008_100500.jpg", "IMG_20241008_101000.jpg", "IMG_20241008_101500.jpg")
	// 小明 is in one photo of the memory; 阿花, hidden, in a photo of another day.
	if err := service.AddPersonFace(ctx, mine[0].ID, "小明", false); err != nil {
		t.Fatal(err)
	}
	other := importPhoto(t, service, namedAlice, private.ID, "", "IMG_20230301_100000.jpg", shadeJPEG(t, 200))
	if err := service.AddPersonFace(ctx, other.ID, "阿花", true); err != nil {
		t.Fatal(err)
	}
	runPass(t, service)
	processAll(t, service)
	const key = "on_this_day:10-08:2024"
	template := "2 年前的今天"
	shown := func() photos.Memory {
		t.Helper()
		listed, err := service.Memories(ctx, namedAlice, "")
		if err != nil || len(listed) != 1 || listed[0].Key != key {
			t.Fatalf("memories %v, %v", memoryKeys(listed), err)
		}
		return listed[0]
	}
	if got := shown(); got.Title != template {
		t.Fatalf("before the reader: %q", got.Title)
	}

	caption := "一个人站在海边的沙滩上"
	embedder := &titlingEmbedder{readingEmbedder: newReadingEmbedder(), caption: &caption,
		title: answering("和小明在海边", "model")}
	gate := &fakeGate{open: true}
	processAI(t, service, embedder, gate)
	if described, titled := embedder.calls(); described != 1 || titled != 1 {
		t.Fatalf("described %d, titled %d; want one story once", described, titled)
	}
	request := embedder.requests[0]
	var facts struct {
		Kind   string          `json:"kind"`
		Key    string          `json:"key"`
		Today  string          `json:"today"`
		People [][]any         `json:"people"`
		Photos int             `json:"photos"`
		Start  string          `json:"start"`
		Rest   json.RawMessage `json:"-"`
	}
	if err := json.Unmarshal(request.Facts, &facts); err != nil {
		t.Fatal(err)
	}
	if facts.Kind != "on_this_day" || facts.Key != key || facts.Today != "2026-10-08" || facts.Photos != 4 ||
		facts.Start != "2024-10-08T10:00:00" || len(facts.People) != 1 || facts.People[0][0] != "小明" {
		t.Errorf("facts %s", request.Facts)
	}
	// The hidden person's name is not sent; the photos come with the captions.
	if !slices.Equal(request.Names, []string{"小明"}) || len(request.Photos) != 3 || request.Photos[0].Caption == nil ||
		*request.Photos[0].Caption != caption || request.Photos[0].TakenAt == "" {
		t.Errorf("request names %v, photos %+v", request.Names, request.Photos)
	}
	got := shown()
	if got.Title != "和小明在海边" || got.Why != "2024 年 10 月 8 日" {
		t.Fatalf("titled memory %+v", got)
	}
	if processAI(t, service, embedder, gate); len(embedder.requests) != 1 {
		t.Fatal("a titled story was titled again")
	}

	// Hidden later, 小明 leaves the memory and its title: the template stands.
	if err := service.SetPersonHidden(ctx, "小明", true); err != nil {
		t.Fatal(err)
	}
	if got := shown(); got.Title != template || got.Photos != 3 {
		t.Fatalf("after hiding 小明: %+v", got)
	}
	if err := service.SetPersonHidden(ctx, "小明", false); err != nil {
		t.Fatal(err)
	}
	if got := shown(); got.Title != "和小明在海边" {
		t.Fatalf("after showing 小明 again: %q", got.Title)
	}

	// What the photo service does not store, whatever the Worker's checks
	// said: a hidden person's name, a number textread masks, a title past
	// the length. Nor what the Worker's checks rejected, or a caption it
	// could not write.
	for _, c := range []struct {
		name     string
		title    func(photos.TitleRequest) (photos.WrittenTitle, error)
		describe error
		why      string
	}{
		{"hidden name", answering("和阿花在海边", "model"), nil, "person"},
		{"phone number", answering("电话13812345678", "model"), nil, "number"},
		{"too long", answering("在海边沙滩上看日落的一个漫长的下午", "model"), nil, "too long"},
		{"rejected twice", answering("2 年前的今天", "template"), nil, "rejected both"},
		{"refused", nil, photos.ErrAIRejected, "rejected"},
	} {
		if err := service.ForgetStoryTitles(ctx); err != nil {
			t.Fatal(err)
		}
		embedder.title, embedder.describe = c.title, c.describe
		processAI(t, service, embedder, gate)
		title, source, why, err := service.StoryTitle(ctx, private.ID, key)
		if err != nil || source != "template" || title != "" || !strings.Contains(why, c.why) {
			t.Errorf("%s: stored %q, %q, %q, %v", c.name, title, source, why, err)
		}
		if got := shown(); got.Title != template {
			t.Errorf("%s: shown %q", c.name, got.Title)
		}
	}

	// Without the reader the title waits: nothing is stored.
	if err := service.ForgetStoryTitles(ctx); err != nil {
		t.Fatal(err)
	}
	embedder.describe = photos.ErrAIUnavailable
	processAI(t, service, embedder, gate)
	if _, _, _, err := service.StoryTitle(ctx, private.ID, key); err == nil {
		t.Error("a title was stored without the reader")
	}

	// A busy library holds the titles back; turning memories off deletes them.
	embedder.describe, embedder.title = nil, answering("和小明在海边", "model")
	processAI(t, service, embedder, &fakeGate{reason: "foreground"})
	if _, _, _, err := service.StoryTitle(ctx, private.ID, key); err == nil {
		t.Error("a title was written while the library was in use")
	}
	processAI(t, service, embedder, gate)
	if title, _, _, err := service.StoryTitle(ctx, private.ID, key); err != nil || title != "和小明在海边" {
		t.Fatalf("stored %q, %v", title, err)
	}
	off := false
	if _, err := service.SetSwitches(ctx, namedAlice, private.ID, photos.LibrarySwitches{Memories: &off}); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := service.StoryTitle(ctx, private.ID, key); err == nil {
		t.Error("turning memories off left the title")
	}
}
