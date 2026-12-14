package familyapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"net/http"
	"net/http/httptest"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/eink"
	"github.com/zhongwater123/A-NAS/internal/family"
	"github.com/zhongwater123/A-NAS/internal/serviceproxy"
)

// screenPhotos is the photo service as a memories screen meets it.
type screenPhotos struct {
	mu     sync.Mutex
	memory *family.ScreenMemory
	down   bool
}

func (p *screenPhotos) Lookup(context.Context, family.Actor, []string) (map[string]family.Photo, error) {
	return map[string]family.Photo{}, nil
}

func (p *screenPhotos) SelectSpan(context.Context, family.Actor, []string, time.Time, time.Time) (*family.SpanPicks, error) {
	return nil, nil
}

func (p *screenPhotos) ScreenMemory(context.Context) (*family.ScreenMemory, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.down {
		return nil, errors.New("down")
	}
	return p.memory, nil
}

func greyJPEG(t *testing.T) []byte {
	t.Helper()
	picture := image.NewGray(image.Rect(0, 0, 512, 384))
	for i := range picture.Pix {
		picture.Pix[i] = uint8(i % 512 / 2)
	}
	picture.SetGray(0, 0, color.Gray{})
	var out bytes.Buffer
	if err := jpeg.Encode(&out, picture, nil); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

// blackPacked counts the black pixels of a packed picture in area.
func blackPacked(packed []byte, area image.Rectangle) int {
	n := 0
	for y := area.Min.Y; y < area.Max.Y; y++ {
		for x := area.Min.X; x < area.Max.X; x++ {
			if i := y*eink.Width + x; packed[i/8]&(0x80>>(i%8)) == 0 {
				n++
			}
		}
	}
	return n
}

// A memories screen draws the cover the photo service gives, redraws when
// the memory or its cover changes, keeps what it shows while the photo
// service does not answer, and draws the words alone for a cover that does
// not decode.
func TestAMemoriesScreen(t *testing.T) {
	if _, err := eink.LoadFonts(eink.FontDir); err != nil {
		if os.Getenv("ANAS_EINK_FONTS_REQUIRED") == "1" {
			t.Fatalf("%v (install fonts-noto-cjk)", err)
		}
		t.Skipf("%v (install fonts-noto-cjk to draw the screens)", err)
	}
	ctx := context.Background()
	at := time.Date(2026, 10, 8, 15, 0, 0, 0, time.Local)
	photos := &screenPhotos{}
	store, err := family.Open(t.TempDir(), family.Options{
		Now: func() time.Time { return at },
		Accounts: func(context.Context) (map[string]family.Account, error) {
			return map[string]family.Account{"u-1": {ID: "u-1", Username: "owner"}}, nil
		},
		Photos: photos,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	screen, token, err := store.AddScreen(ctx, family.Actor{AccountID: "u-1", Username: "owner"}, "客厅")
	if err != nil {
		t.Fatal(err)
	}
	role := family.RoleMemory
	if _, err := store.ChangeScreen(ctx, screen.ID, family.ScreenChange{Role: &role}); err != nil {
		t.Fatal(err)
	}
	handler := New(store, nil, nil)
	get := func(path string, want int) *httptest.ResponseRecorder {
		t.Helper()
		request := httptest.NewRequest(http.MethodGet, path, nil)
		request.Header.Set(serviceproxy.DeviceTokenHeader, token)
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, request)
		if recorder.Code != want {
			t.Fatalf("%s = %d %s", path, recorder.Code, recorder.Body.String())
		}
		return recorder
	}
	ask := func(shown string) deviceAnswer {
		t.Helper()
		var answer deviceAnswer
		if err := json.Unmarshal(get(NextPath+"?shown="+shown, http.StatusOK).Body.Bytes(), &answer); err != nil {
			t.Fatal(err)
		}
		return answer
	}
	cover := image.Rect(0, 0, eink.Height, eink.Height)

	f, err := eink.LoadFonts(eink.FontDir)
	if err != nil {
		t.Fatal(err)
	}
	if page, err := store.ScreenMemory(ctx); err != nil || shownMemory(f, page).Key() != page.Key() {
		t.Fatalf("the words without a memory are cut short: %+v, %v", shownMemory(f, page), err)
	}
	none := ask("")
	if packed := get(none.Bin, http.StatusOK).Body.Bytes(); len(packed) != eink.PictureLen || blackPacked(packed, cover) != 0 {
		t.Fatalf("without a memory: %d bytes, %d black on the cover's side", len(packed), blackPacked(packed, cover))
	}
	photos.memory = &family.ScreenMemory{Key: "on_this_day:10-08:2024", Title: "两年前的今天", Why: "那天的 8 张照片",
		CoverID: "a1", Photos: 8, Cover: greyJPEG(t)}
	first := ask(none.Key)
	if first.Action != eink.ActionFull || first.Key == none.Key {
		t.Fatalf("a memory came, yet the answer is %+v", first)
	}
	response := get(first.Bin, http.StatusOK)
	if hash := response.Header().Get("X-Content-Hash"); hash+":bw" != first.Key {
		t.Fatalf("the picture's key %s, the answer's %s", hash, first.Key)
	}
	if black := blackPacked(response.Body.Bytes(), cover); black < cover.Dx()*cover.Dy()/5 {
		t.Fatalf("the cover has %d black pixels", black)
	}
	if again := ask(first.Key); again.Action != eink.ActionNone {
		t.Fatalf("nothing changed, yet the answer is %+v", again)
	}
	photos.memory.CoverID, photos.memory.Cover = "a2", []byte("no picture")
	second := ask(first.Key)
	if second.Action != eink.ActionFull || second.Key == first.Key {
		t.Fatalf("another cover, yet the answer is %+v", second)
	}
	if packed := get(second.Bin, http.StatusOK).Body.Bytes(); blackPacked(packed, cover) != 0 {
		t.Error("a cover that does not decode left black on its side")
	}
	photos.down = true
	get(NextPath+"?shown="+second.Key, http.StatusServiceUnavailable)
}
