package photos_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"math"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/clocktest"
	"github.com/zhongwater123/A-NAS/internal/photos"
)

// colorEmbedder is an AI Worker that sees only colour: an image's vector is
// its mean colour, and a query naming red, green or blue points at that
// colour. Search results are then predictable.
type colorEmbedder struct {
	mu          sync.Mutex
	unavailable bool
	queries     []string
}

func (c *colorEmbedder) Info(context.Context) (photos.EmbedderInfo, error) {
	if c.isUnavailable() {
		return photos.EmbedderInfo{}, photos.ErrAIUnavailable
	}
	return photos.EmbedderInfo{Model: "colour-1", Dimensions: 3}, nil
}

func (c *colorEmbedder) EmbedImage(_ context.Context, file *os.File) ([]float32, error) {
	img, err := jpeg.Decode(file)
	if err != nil {
		return nil, photos.ErrAIRejected
	}
	var r, g, b float64
	bounds := img.Bounds()
	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			cr, cg, cb, _ := img.At(x, y).RGBA()
			r, g, b = r+float64(cr), g+float64(cg), b+float64(cb)
		}
	}
	return unit(r, g, b), nil
}

func (c *colorEmbedder) EmbedQuery(_ context.Context, text string) ([]float32, error) {
	if c.isUnavailable() {
		return nil, photos.ErrAIUnavailable
	}
	c.mu.Lock()
	c.queries = append(c.queries, text)
	c.mu.Unlock()
	switch {
	case strings.Contains(text, "红"):
		return unit(1, 0, 0), nil
	case strings.Contains(text, "绿"):
		return unit(0, 1, 0), nil
	case strings.Contains(text, "蓝"):
		return unit(0, 0, 1), nil
	}
	return unit(1, 1, 1), nil
}

func (c *colorEmbedder) isUnavailable() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.unavailable
}

func (c *colorEmbedder) setUnavailable(unavailable bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.unavailable = unavailable
}

func unit(r, g, b float64) []float32 {
	norm := math.Sqrt(r*r + g*g + b*b)
	return []float32{float32(r / norm), float32(g / norm), float32(b / norm)}
}

func solidPNG(r, g, b uint8) []byte {
	img := image.NewRGBA(image.Rect(0, 0, 8, 6))
	for x := range 8 {
		for y := range 6 {
			img.Set(x, y, color.RGBA{R: r, G: g, B: b, A: 0xff})
		}
	}
	var buffer bytes.Buffer
	if err := png.Encode(&buffer, img); err != nil {
		panic(err)
	}
	return buffer.Bytes()
}

var (
	red   = solidPNG(220, 30, 30)
	green = solidPNG(30, 200, 30)
	blue  = solidPNG(20, 20, 220)
)

func searchService(t *testing.T) (*photos.Service, *colorEmbedder, *clocktest.Clock) {
	t.Helper()
	clock, embedder := newClock(), &colorEmbedder{}
	return openAI(t, "", photos.Options{Now: clock.Now, AI: embedder}), embedder, clock
}

// index renders the thumbnails and vectors of everything imported so far.
func index(t *testing.T, service *photos.Service, embedder photos.Embedder) {
	t.Helper()
	processAll(t, service)
	processAI(t, service, embedder, &fakeGate{open: true})
}

func search(t *testing.T, service *photos.Service, p photos.Principal, query string) photos.SearchPage {
	t.Helper()
	page, err := service.Search(context.Background(), p, photos.SearchRequest{Query: query})
	if err != nil {
		t.Fatalf("Search(%q) error = %v", query, err)
	}
	return page
}

func names(assets []photos.Asset) []string {
	result := make([]string, len(assets))
	for i, asset := range assets {
		result[i] = asset.Name
	}
	return result
}

// Name matches come first, then the closest photos by meaning; nothing the
// caller can see is cut off. Without the Worker names still match.
func TestSearchPutsNameMatchesFirstAndFallsBackToNames(t *testing.T) {
	service, embedder, _ := searchService(t)
	private, _ := libraries(t, service, namedAlice)
	importPhoto(t, service, namedAlice, private.ID, "", "red.png", red)
	importPhoto(t, service, namedAlice, private.ID, "", "蓝色的车.png", green)
	importPhoto(t, service, namedAlice, private.ID, "", "sea.png", blue)
	index(t, service, embedder)
	for _, test := range []struct {
		workerAway  bool
		query, want string
	}{
		{false, "红色的花", "true [red.png 蓝色的车.png sea.png], names 0, closest 1"},
		{false, "蓝色", "true [蓝色的车.png sea.png red.png], names 1, closest 2"},
		{true, "蓝色", "false [蓝色的车.png], names 1, closest 1"},
		{true, "RED", "false [red.png], names 1, closest 1"},
	} {
		embedder.setUnavailable(test.workerAway)
		page := search(t, service, namedAlice, test.query)
		if got := fmt.Sprintf("%v %v, names %d, closest %d", page.Semantic, names(page.Assets), page.Names, page.Closest); got != test.want {
			t.Errorf("Search(%s), Worker away %v = %s\nwant %s", test.query, test.workerAway, got, test.want)
		}
	}
}

func TestSearchPagesWithoutRepeats(t *testing.T) {
	service, embedder, _ := searchService(t)
	private, _ := libraries(t, service, namedAlice)
	// Four shades of green close to the best match, then two that are not.
	for i, content := range [][]byte{green, solidPNG(35, 205, 30), solidPNG(30, 190, 40), solidPNG(40, 200, 35),
		solidPNG(120, 160, 120), red} {
		importPhoto(t, service, namedAlice, private.ID, "", string(rune('a'+i))+".png", content)
	}
	index(t, service, embedder)

	all := names(search(t, service, namedAlice, "绿").Assets)
	if len(all) != 6 || !slices.Equal(all[4:], []string{"e.png", "f.png"}) {
		t.Fatalf("results = %v, want the greens first and the red photo last", all)
	}
	paged := everyPage(t, func(cursor string) ([]photos.Asset, string, error) {
		page, err := service.Search(context.Background(), namedAlice, photos.SearchRequest{Query: "绿", Cursor: cursor, Limit: 2})
		// Every page tells where the closest group ends among all results.
		if page.Closest != 4 || len(page.Assets) != 2 {
			t.Errorf("a page has %d photos and says the closest group has %d, want 2 and 4", len(page.Assets), page.Closest)
		}
		return page.Assets, page.Next, err
	})
	if !slices.Equal(names(paged), all) {
		t.Fatalf("pages = %v, want %v", names(paged), all)
	}
}

// Search finds what the caller sees: their library and the shared one,
// never the trash, and a library of someone else's only while they view it
// and ask for it. Narrowing it to one library stays within that scope; what is
// outside is as missing.
func TestSearchStaysInTheCallersScope(t *testing.T) {
	ctx := context.Background()
	service, embedder, clock := searchService(t)
	alices, shared := libraries(t, service, namedAlice)
	bobs, _ := libraries(t, service, namedBob)
	importPhoto(t, service, namedAlice, alices.ID, "", "alice.png", red)
	importPhoto(t, service, namedBob, shared.ID, "", "shared.png", solidPNG(200, 50, 50))
	importPhoto(t, service, namedBob, bobs.ID, "", "bob.png", solidPNG(230, 20, 20))
	trashed := importPhoto(t, service, namedAlice, alices.ID, "", "trashed.png", solidPNG(200, 40, 40))
	if _, err := service.Trash(ctx, namedAlice, trashed.ID); err != nil {
		t.Fatal(err)
	}
	index(t, service, embedder)
	viewer := photos.Principal{UserID: "user:admin", Admin: true, Viewing: []photos.ViewingGrant{
		{GrantID: "grant:1", OwnerUserID: namedAlice.UserID, ExpiresAt: clock.Now().Add(time.Hour)},
	}}
	finds := func(name string, p photos.Principal, request photos.SearchRequest, wantErr error, want ...string) {
		t.Helper()
		request.Query = "红"
		page, err := service.Search(ctx, p, request)
		if got := names(page.Assets); !errors.Is(err, wantErr) || !slices.Equal(got, want) {
			t.Errorf("%s: Search() = %v, %v; want %v, %v", name, got, err, want, wantErr)
		}
	}
	finds("alice", namedAlice, photos.SearchRequest{}, nil, "alice.png", "shared.png")
	finds("bob", namedBob, photos.SearchRequest{}, nil, "bob.png", "shared.png")
	finds("her own library", namedAlice, photos.SearchRequest{Library: alices.ID}, nil, "alice.png")
	finds("the shared library", namedAlice, photos.SearchRequest{Library: shared.ID}, nil, "shared.png")
	finds("another member's library", namedAlice, photos.SearchRequest{Library: bobs.ID}, photos.ErrNotFound)
	finds("viewing her own library", namedAlice, photos.SearchRequest{Viewing: alices.ID}, nil, "alice.png", "shared.png")
	finds("viewing without a grant", namedBob, photos.SearchRequest{Viewing: alices.ID}, photos.ErrNotFound)

	finds("a viewer not asking for it", viewer, photos.SearchRequest{}, nil, "shared.png")
	finds("a viewer", viewer, photos.SearchRequest{Viewing: alices.ID}, nil, "alice.png", "shared.png")
	finds("the viewed library alone", viewer, photos.SearchRequest{Viewing: alices.ID, Library: alices.ID}, nil, "alice.png")
	finds("narrowed to it without viewing", viewer, photos.SearchRequest{Library: alices.ID}, photos.ErrNotFound)
	clock.Advance(time.Hour)
	finds("an expired grant", viewer, photos.SearchRequest{Viewing: alices.ID}, photos.ErrNotFound)

	finds("no caller", photos.Principal{}, photos.SearchRequest{}, photos.ErrForbidden)
	finds("a bad cursor", namedAlice, photos.SearchRequest{Cursor: "not a cursor"}, photos.ErrInvalidCursor)
	for query, want := range map[string]error{"": photos.ErrInvalidQuery, "   ": photos.ErrInvalidQuery,
		strings.Repeat("猫", photos.MaxQueryRunes): nil, strings.Repeat("猫", photos.MaxQueryRunes+1): photos.ErrInvalidQuery} {
		if _, err := service.Search(ctx, namedAlice, photos.SearchRequest{Query: query}); !errors.Is(err, want) {
			t.Errorf("Search(%d bytes) error = %v, want %v", len(query), err, want)
		}
	}
}

// The family center asks which of a channel's photos a reader can see; the
// answer is the photo Policy's, whoever asks.
func TestLookupAnswersByTheReadersPolicy(t *testing.T) {
	ctx := context.Background()
	service, _, _ := newService(t)
	alicePrivate, shared := libraries(t, service, alice)
	inShared := importPhoto(t, service, alice, shared.ID, "", "shared.png", encodePNG(1))
	inPrivate := importPhoto(t, service, alice, alicePrivate.ID, "", "private.png", encodePNG(2))
	trashed := importPhoto(t, service, alice, shared.ID, "", "trashed.png", encodePNG(3))
	if _, err := service.Trash(ctx, alice, trashed.ID); err != nil {
		t.Fatal(err)
	}
	ids := []string{inShared.ID, inPrivate.ID, trashed.ID, "photo:missing", inShared.ID}
	for _, test := range []struct {
		p    photos.Principal
		want map[string]bool
	}{{alice, map[string]bool{inShared.ID: true, inPrivate.ID: false}}, {bob, map[string]bool{inShared.ID: true}}} {
		items, err := service.Lookup(ctx, test.p, ids)
		got := map[string]bool{}
		for _, item := range items {
			got[item.Asset.ID] = item.Shared
		}
		if err != nil || len(items) != len(test.want) || fmt.Sprint(got) != fmt.Sprint(test.want) {
			t.Errorf("%s sees %v, %v; want, by whether it is shared, %v", test.p.UserID, got, err, test.want)
		}
	}
	if _, err := service.Lookup(ctx, photos.Principal{}, ids); !errors.Is(err, photos.ErrForbidden) {
		t.Errorf("a lookup without a caller = %v", err)
	}
	most := slices.Repeat([]string{"photo:missing"}, photos.MaxLookup)
	if _, err := service.Lookup(ctx, alice, most); err != nil {
		t.Errorf("a lookup of %d photos = %v", len(most), err)
	}
	if _, err := service.Lookup(ctx, alice, append(most, "photo:one-more")); !errors.Is(err, photos.ErrTooManyIDs) {
		t.Errorf("a lookup of one more = %v", err)
	}
}
