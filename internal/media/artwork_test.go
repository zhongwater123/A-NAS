package media

import (
	"bytes"
	"context"
	"fmt"
	"image"
	"image/jpeg"
	"io"
	"os"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/imagetest"
)

func picture(width, height int) string {
	var encoded bytes.Buffer
	if err := jpeg.Encode(&encoded, image.NewGray(image.Rect(0, 0, width, height)), nil); err != nil {
		panic(err)
	}
	return encoded.String()
}

// artwork asks for an image and tells its size, or what a frame says.
func (e *testEnv) artwork(media *Service, actor accounts.User, id, kind string) (string, error) {
	served, err := media.Artwork(e.ctx, actor, id, kind)
	if err != nil {
		return "", err
	}
	data := must(io.ReadAll(served.File))
	_ = served.File.Close()
	config, err := jpeg.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return string(data), nil
	}
	return fmt.Sprintf("%dx%d", config.Width, config.Height), nil
}

// A title shows the images beside its file scaled to fit, then a frame of
// the video, then whichever image there is; a show, its first episode's.
func TestArtworkComesFromTheFilesThenTheVideo(t *testing.T) {
	env := newTestEnv(t, &fakeProcessor{})
	film := video("matroska,webm", "h264", "aac", 1080, 100)
	for name, contents := range map[string]string{
		"Heat (1995).mkv": film, "Heat (1995)-poster.jpg": picture(1000, 3000), "Heat (1995)-fanart.jpg": picture(2560, 1000), "Heat (1995)-thumb.jpg": picture(1280, 360),
		"Dune (2021).mkv": film, "Dune (2021)-thumb.jpg": picture(120, 60),
		"Up (2009).mkv": film, "Up (2009)-fanart.jpg": picture(200, 100),
		"Alien (1979).mkv": "unreadable", "Alien (1979)-thumb.jpg": picture(110, 60),
		"Moon (2009).mkv": "unreadable", "Moon (2009)-fanart.jpg": picture(100, 60),
		"甲/poster.jpg": picture(70, 90), "甲/甲 第01集.mkv": "unreadable", "甲/甲 第02集.mkv": "unreadable", "甲/甲 第02集-thumb.jpg": picture(130, 70),
		"乙/fanart.jpg": picture(140, 70), "乙/乙 第01集.mkv": "unreadable",
	} {
		env.write(t, env.alices, "影视/"+name, contents)
	}
	env.library(t, env.alice, env.alices, LibraryMixed, "影视")
	unread := env.titles(env.alice)["Dune"].Artwork
	env.media.processPending(env.ctx)
	titles, frame := env.titles(env.alice), "frame at 10, 640 wide"
	if titles["Dune"].Artwork.Version == unread.Version {
		t.Error("the frame came without a new version, so a browser would keep the image it has")
	}
	for _, tc := range []struct{ title, poster, backdrop, thumb string }{
		{"Heat", "240x720", "1280x500", "640x180"},
		{"Dune", "", frame, "120x60"},
		{"Up", "", "200x100", frame},
		{"Alien", "", "110x60", "110x60"},
		{"Moon", "", "100x60", "100x60"},
		{"甲", "70x90", "130x70", "130x70"},
		{"乙", "", "140x70", "140x70"},
	} {
		title := titles[tc.title]
		has := Artwork{Poster: tc.poster != "", Backdrop: true, Thumb: true, Version: title.Artwork.Version}
		if title.Artwork != has {
			t.Errorf("%s: artwork %+v, want %+v", tc.title, title.Artwork, has)
		}
		for kind, want := range map[string]string{"poster": tc.poster, "backdrop": tc.backdrop, "thumb": tc.thumb} {
			got, err := env.artwork(env.media, env.alice, title.ID, kind)
			if want == "" {
				wantErr(t, tc.title+" has no "+kind, err, ErrNotFound)
			} else if err != nil || got != want {
				t.Errorf("%s of %s = %s, %v; want %s", kind, tc.title, got, err, want)
			}
		}
	}
	for _, title := range []string{"Heat", "甲"} {
		_, err := env.artwork(env.media, env.alice, titles[title].ID, "banner")
		wantErr(t, "an unknown kind", err, ErrInvalid)
		_, err = env.artwork(env.media, env.bob, titles[title].ID, "poster")
		wantErr(t, "another member's title", err, ErrNotFound)
	}
}

// A picture that cannot be decoded, or whose decoder panics, is no artwork
// and never ends the process. The file's version is remembered, so that it
// costs one decode, until it changes or the service, perhaps fixed, starts.
func TestArtworkThatCannotBeDecodedIsNotFound(t *testing.T) {
	panics := imagetest.LoggedPanics(t)
	env := newTestEnv(t, nil)
	pictures := map[string][]byte{
		"Panics (2001)":  imagetest.PanickingPicture(),
		"Outside (2002)": imagetest.OutsidePalettePicture(),
		"Text (2003)":    []byte("not a picture"),
		"Large (2004)":   imagetest.HeldPicture(10_000, 5_001),
		"Fits (2005)":    imagetest.HeldPicture(10_000, 5_000),
	}
	for name, contents := range pictures {
		env.write(t, env.shared, "电影/"+name+".mkv", "video")
		env.write(t, env.shared, "电影/"+name+"-poster.jpg", string(contents))
	}
	env.library(t, env.admin, env.shared, LibraryMovies, "电影")
	titles := env.titles(env.bob)
	poster := func(media *Service, title string) error {
		_, err := env.artwork(media, env.bob, titles[title].ID, "poster")
		return err
	}
	for range 2 {
		for _, title := range []string{"Panics", "Outside", "Text", "Large"} {
			wantErr(t, title, poster(env.media, title), ErrNotFound)
		}
	}
	logged := panics()
	imagetest.RequirePanicLogged(t, logged, "media artwork", "Panics", "电影")
	if len(logged) != 1 {
		t.Errorf("%d panics, want one decode of the version", len(logged))
	}
	if !env.media.decoding.TryAcquire(maxArtworkPixels) {
		t.Fatal("a failed decode still holds its pixels")
	}
	env.media.decoding.Release(maxArtworkPixels)
	go imagetest.ReleaseHeld()
	if err := poster(env.media, "Fits"); err != nil {
		t.Errorf("a picture of 50 million pixels: %v", err)
	}

	good := "电影/Panics (2001)-poster.jpg"
	env.write(t, env.shared, good, picture(60, 90))
	wantErr(t, "a version known to be undecodable", poster(env.media, "Panics"), ErrNotFound)
	restarted := must(NewService(env.media.store, Options{Files: env.files, CacheDir: env.media.cacheDir}))
	t.Cleanup(restarted.Close)
	if err := poster(restarted, "Panics"); err != nil {
		t.Errorf("after a restart: %v", err)
	}
	// The catalog of files sees a new version.
	changed, later := "电影/Text (2003)-poster.jpg", time.Now().Add(time.Minute)
	env.write(t, env.shared, changed, picture(60, 90))
	noErr(t, os.Chtimes(env.path(env.shared, changed), later, later))
	must(env.files.Tree(env.ctx, env.admin, env.shared.ID, ""))
	if err := poster(env.media, "Text"); err != nil {
		t.Errorf("a new version: %v", err)
	}
}

// The decodes in flight hold at most maxArtworkPixels. Those that do not fit
// wait their turn as long as their request does, and no more than a number
// of them; one already in the cache needs no turn.
func TestArtworkDecodesShareAPixelBudget(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		env := newTestEnv(t, nil)
		env.write(t, env.shared, "电影/Heat (1995).mkv", "video")
		env.write(t, env.shared, "电影/Heat (1995)-poster.jpg", picture(60, 90))
		env.library(t, env.admin, env.shared, LibraryMovies, "电影")
		id := env.titles(env.bob)["Heat"].ID
		env.media.maxDecodeWaiting = 1
		// Other decodes leave one pixel too few.
		if !env.media.decoding.TryAcquire(maxArtworkPixels - 60*90 + 1) {
			t.Fatal("the budget is not free")
		}
		results := make(chan error)
		request := func(ctx context.Context) {
			served, err := env.media.Artwork(ctx, env.bob, id, "poster")
			if err == nil {
				err = served.File.Close()
			}
			results <- err
		}
		ended, end := context.WithCancel(env.ctx)
		go request(ended)
		synctest.Wait()
		go request(env.ctx)
		wantErr(t, "one more than may wait", <-results, ErrBusy)
		end()
		wantErr(t, "the wait of a request that ended", <-results, context.Canceled)
		go request(env.ctx)
		synctest.Wait()
		env.media.decoding.Release(1)
		if err := <-results; err != nil {
			t.Errorf("once its pixels are free: %v", err)
		}
		if !env.media.decoding.TryAcquire(60 * 90) {
			t.Error("the decode did not give its pixels back")
		}
		go request(env.ctx)
		if err := <-results; err != nil {
			t.Errorf("a cached poster with no pixel free: %v", err)
		}
	})
}
