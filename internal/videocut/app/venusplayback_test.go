package app_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-audio/wav"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocut/protocol"
)

// decoder is songMedia decoding songs to samples of its own: seconds[n] of
// them the nth time, the last from then on.
type decoder struct {
	songMedia
	mu      sync.Mutex
	seconds []float64
	// err, when set, is what decoding comes to; started and hold, when set,
	// tell of each decoding and keep it waiting.
	err           error
	started, hold chan struct{}
	requests      []ffmpegworker.AudioRequest
}

// decodedFrame is the nth frame decoder gives, left and right: a slow ramp,
// so that a sample tells its place.
func decodedFrame(n int) [2]float32 { return [2]float32{float32(n%30000) / (1 << 15), -0.25} }

func (d *decoder) Audio(ctx context.Context, _ *os.File, request ffmpegworker.AudioRequest) (io.ReadCloser, error) {
	d.mu.Lock()
	seconds := d.seconds[min(len(d.requests), len(d.seconds)-1)]
	d.requests = append(d.requests, request)
	err, started, hold := d.err, d.started, d.hold
	d.mu.Unlock()
	if started != nil {
		started <- struct{}{}
	}
	if hold != nil {
		select {
		case <-hold:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if err != nil {
		return nil, err
	}
	var data bytes.Buffer
	for n := range int(seconds * domain.StereoRate) {
		for _, sample := range decodedFrame(n) {
			data.Write(binary.LittleEndian.AppendUint32(data.AvailableBuffer(), math.Float32bits(sample)))
		}
	}
	return io.NopCloser(&data), nil
}

func (d *decoder) set(change func()) {
	d.mu.Lock()
	defer d.mu.Unlock()
	change()
}

func (d *decoder) times() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return len(d.requests)
}

// playbackEnv is an importEnv whose songs decode by media, 30 seconds long
// unless a test sets others, the shortest there are.
type playbackEnv struct {
	*importEnv
	media *decoder
	api   http.Handler
}

func newPlaybackEnv(t *testing.T) *playbackEnv {
	t.Helper()
	e := &playbackEnv{importEnv: newImportEnv(t), media: &decoder{seconds: []float64{30}}}
	e.open()
	return e
}

// open opens the store again with the decoder, as when the service starts.
func (e *playbackEnv) open() {
	e.t.Helper()
	if err := e.store.Close(); err != nil {
		e.t.Fatal(err)
	}
	store, err := app.Open(e.t.Context(), e.root, app.Options{Grants: newLibrary(), Media: e.media, Music: e.music, Now: e.clock.now})
	if err != nil {
		e.t.Fatal(err)
	}
	e.t.Cleanup(func() { _ = store.Close() })
	store.SetRoom(true)
	if err := store.TidyPlayback(); err != nil {
		e.t.Fatal(err)
	}
	e.store, e.api = store, protocol.New(store, nil)
}

// imported is a project of alice's with a song named name.
func (e *playbackEnv) imported(key, name string, song []byte) domain.VenusProject {
	e.t.Helper()
	project, err := e.put(e.create("user:alice", key, localFile("a.mov", 2)).ID, name, song)
	if err != nil {
		e.t.Fatal(err)
	}
	return project
}

func (e *playbackEnv) get(ctx context.Context, member, path string, headers map[string]string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(http.MethodGet, protocol.PathPrefix+path, nil)
	for name, value := range headers {
		request.Header.Set(name, value)
	}
	recorder := httptest.NewRecorder()
	e.api.ServeHTTP(recorder, request.WithContext(accounts.WithUser(ctx, accounts.User{ID: "user:" + member, Username: member})))
	return recorder
}

// left is what is under the store's root of copies to play, half written
// ones too.
func (e *playbackEnv) left() []string {
	var names []string
	for _, pattern := range []string{"songs/*/playback*", "songs/*/.playback*", "catalog-playback/*", "catalog-playback/.*"} {
		found, _ := filepath.Glob(filepath.Join(e.root, pattern))
		names = append(names, found...)
	}
	slices.Sort(names)
	return slices.Compact(names)
}

// The browser is given a WAV of the samples the song's beats were found in,
// from the first one, whatever the song's own format; exporting still reads
// the song itself.
func TestAnImportedSongIsPlayedFromACopyOfItsSamples(t *testing.T) {
	e := newPlaybackEnv(t)
	project := e.imported("k", "我的歌.flac", songBytes(30, "mine"))
	path := "/projects/" + project.ID + "/song/audio"
	heard := e.get(t.Context(), "alice", path, nil)
	if heard.Code != http.StatusOK || heard.Header().Get("Content-Type") != "audio/wav" {
		t.Fatalf("GET = %d %v", heard.Code, heard.Header())
	}
	file := wav.NewDecoder(bytes.NewReader(heard.Body.Bytes()))
	buffer, err := file.FullPCMBuffer()
	if err != nil || file.SampleRate != domain.StereoRate || file.NumChans != 2 || file.BitDepth != 16 || len(buffer.Data) != 2*30*domain.StereoRate {
		t.Fatalf("the copy is %v, %v", file, err)
	}
	for _, n := range []int{0, 1, 17 * domain.StereoRate, 30*domain.StereoRate - 1} {
		if left, right := buffer.Data[2*n], buffer.Data[2*n+1]; left != n%30000 || right != -8192 {
			t.Fatalf("frame %d is %d, %d", n, left, right)
		}
	}
	// As the analysis asks for them, so that both start at the same sample.
	if want := (ffmpegworker.AudioRequest{PCM: true, Bits: 32, Channels: 2, SampleRate: domain.StereoRate}); e.media.requests[0] != want {
		t.Fatalf("asked for %+v", e.media.requests[0])
	}
	original, err := e.store.OpenVenusSong(t.Context(), "user:alice", project.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = original.File.Close() }()
	if data, _ := io.ReadAll(original.File); string(data) != "song 30 mine" {
		t.Fatalf("exporting reads %q", data)
	}

	// Kept, also over a restart; asked for in parts, and again.
	e.open()
	part := e.get(t.Context(), "alice", path, map[string]string{"Range": "bytes=1000-1007"})
	if part.Code != http.StatusPartialContent || !bytes.Equal(part.Body.Bytes(), heard.Body.Bytes()[1000:1008]) {
		t.Fatalf("a part = %d %x", part.Code, part.Body.Bytes())
	}
	tag := heard.Header().Get("ETag")
	if again := e.get(t.Context(), "alice", path, map[string]string{"If-None-Match": tag}); again.Code != http.StatusNotModified {
		t.Fatalf("asked again = %d", again.Code)
	}
	if e.media.times() != 1 {
		t.Fatalf("decoded %d times", e.media.times())
	}
	if other := e.get(t.Context(), "bob", path, nil); other.Code != http.StatusNotFound {
		t.Fatalf("another member hears it: %d", other.Code)
	}

	// Another song in its place: another copy, and the first goes with its
	// song.
	if _, err := e.put(project.ID, "next.mp3", songBytes(30, "next")); err != nil {
		t.Fatal(err)
	}
	if left := e.left(); len(left) != 0 {
		t.Fatalf("copies of a song gone: %v", left)
	}
	if next := e.get(t.Context(), "alice", path, map[string]string{"If-None-Match": tag}); next.Code != http.StatusOK {
		t.Fatalf("the next song = %d", next.Code)
	}
}

// An MP4 and a WAV say where each sample is: they are played as they are,
// by what they hold and not by their names.
func TestASongEveryBrowserSeeksExactlyIsPlayedAsItIs(t *testing.T) {
	e := newPlaybackEnv(t)
	for name, c := range map[string]struct{ head, contentType string }{
		"named.mp3": {"\x00\x00\x00\x18ftypM4A ", "audio/mp4"},
		"live.m4a":  {"\x00\x00\x00\x18ftypisom", "audio/mp4"},
		"live.flac": {"RIFF\x00\x00\x00\x00WAVE", "audio/wav"},
	} {
		// A song to the stand-ins, then the bytes of the format, as kept.
		project := e.imported(name, name, songBytes(30, name))
		original, err := e.store.OpenVenusSong(t.Context(), "user:alice", project.ID)
		if err != nil {
			t.Fatal(err)
		}
		_ = original.File.Close()
		if err := os.WriteFile(original.File.Name(), []byte(c.head+"the song"), 0o600); err != nil {
			t.Fatal(err)
		}
		heard := e.get(t.Context(), "alice", "/projects/"+project.ID+"/song/audio", nil)
		if heard.Code != http.StatusOK || heard.Header().Get("Content-Type") != c.contentType || heard.Body.String() != c.head+"the song" {
			t.Errorf("%s = %d %s %q", name, heard.Code, heard.Header().Get("Content-Type"), heard.Body)
		}
	}
	if e.media.times() != 0 || len(e.left()) != 0 {
		t.Fatalf("decoded %d times, copies %v", e.media.times(), e.left())
	}
}

// A FLAC in the catalog is played from a copy kept outside the catalog's
// directory, which another catalog replaces whole; the copy of a file no
// longer installed goes when the service starts.
func TestACatalogSongIsPlayedFromACopyOfTheFileInstalled(t *testing.T) {
	e := newPlaybackEnv(t)
	installed := filepath.Join(e.root, app.CatalogDir, "demo-slow.wav")
	if err := os.WriteFile(installed, []byte("fLaC, the first"), 0o600); err != nil {
		t.Fatal(err)
	}
	e.media.seconds = []float64{50}
	first := e.get(t.Context(), "alice", "/songs/demo-slow/audio", map[string]string{"Range": "bytes=0-3"})
	if first.Code != http.StatusPartialContent || first.Body.String() != "RIFF" || first.Header().Get("Content-Type") != "audio/wav" {
		t.Fatalf("GET = %d %q", first.Code, first.Body)
	}
	copies := e.left()
	if len(copies) != 1 || filepath.Dir(copies[0]) != filepath.Join(e.root, "catalog-playback") {
		t.Fatalf("copies = %v", copies)
	}
	e.open()
	if left := e.left(); !slices.Equal(left, copies) {
		t.Fatalf("after a restart: %v, want %v", left, copies)
	}
	if err := os.WriteFile(installed, []byte("fLaC, another"), 0o600); err != nil {
		t.Fatal(err)
	}
	half := filepath.Join(e.root, "catalog-playback", ".half")
	if err := os.WriteFile(half, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	e.open()
	if left := e.left(); len(left) != 0 {
		t.Fatalf("copies of what is no longer installed: %v", left)
	}
	second := e.get(t.Context(), "alice", "/songs/demo-slow/audio", map[string]string{"If-None-Match": first.Header().Get("ETag")})
	if second.Code != http.StatusOK || e.media.times() != 2 {
		t.Fatalf("the file installed since = %d, decoded %d times", second.Code, e.media.times())
	}
}

// The Worker's samples end alike when the song did and when it stopped: a
// copy cut short is never kept. An MP3's length may be an estimate too long,
// so one that ends early twice at the same sample is whole.
func TestACopyCutShortIsNotPlayed(t *testing.T) {
	for name, c := range map[string]struct {
		seconds []float64
		want    int
		frames  float64
	}{
		"cut once":              {[]float64{12, 30}, http.StatusOK, 30},
		"cut each time":         {[]float64{12, 11, 13}, http.StatusServiceUnavailable, 0},
		"shorter than it says":  {[]float64{24}, http.StatusOK, 24},
		"cut, and shorter":      {[]float64{12, 24, 24}, http.StatusOK, 24},
		"nothing":               {[]float64{0}, http.StatusUnprocessableEntity, 0},
		"far longer than songs": {[]float64{41}, http.StatusUnprocessableEntity, 0},
	} {
		t.Run(name, func(t *testing.T) {
			e := newPlaybackEnv(t)
			e.media.seconds = c.seconds
			e.store.SetMaxPlayback(40)
			project := e.imported("k", "a.mp3", songBytes(30, "a"))
			heard := e.get(t.Context(), "alice", "/projects/"+project.ID+"/song/audio", nil)
			if heard.Code != c.want {
				t.Fatalf("GET = %d, want %d", heard.Code, c.want)
			}
			if c.want != http.StatusOK {
				if left := e.left(); len(left) != 0 {
					t.Fatalf("left behind: %v", left)
				}
				return
			}
			if want := 44 + 4*int(c.frames*domain.StereoRate); heard.Body.Len() != want {
				t.Fatalf("%d bytes, want %d", heard.Body.Len(), want)
			}
		})
	}
}

// While the copy cannot be made the song is not played, never from its own
// file, where Safari starts at the wrong place; asked again later, it is.
func TestASongWhoseCopyCannotBeMadeIsNotPlayed(t *testing.T) {
	e := newPlaybackEnv(t)
	project := e.imported("k", "a.flac", songBytes(30, "a"))
	path := "/projects/" + project.ID + "/song/audio"
	refused := func(what string, code int) {
		t.Helper()
		heard := e.get(t.Context(), "alice", path, nil)
		if heard.Code != code || strings.Contains(heard.Body.String(), "song 30") {
			t.Fatalf("%s: %d %s, want %d", what, heard.Code, heard.Body, code)
		}
		if left := e.left(); len(left) != 0 {
			t.Fatalf("%s: left behind %v", what, left)
		}
	}
	e.media.set(func() { e.media.err = fmt.Errorf("%w: connection refused", ffmpegworker.ErrUnavailable) })
	refused("no worker", http.StatusServiceUnavailable)
	e.media.set(func() { e.media.err = fmt.Errorf("%w: invalid data", ffmpegworker.ErrUnreadable) })
	refused("cannot be decoded", http.StatusUnprocessableEntity)
	e.media.set(func() { e.media.err = nil })
	e.store.SetRoom(false)
	refused("no room", http.StatusServiceUnavailable)
	e.store.SetRoom(true)
	if heard := e.get(t.Context(), "alice", path, nil); heard.Code != http.StatusOK {
		t.Fatalf("asked again = %d", heard.Code)
	}
}

// A browser asks for several parts of a song at once, and leaves some: one
// copy is made for all, and one left does not stop it.
func TestACopyIsMadeOnceForAllWhoWait(t *testing.T) {
	e := newPlaybackEnv(t)
	project := e.imported("k", "a.mp3", songBytes(30, "a"))
	path := "/projects/" + project.ID + "/song/audio"
	started, hold := make(chan struct{}, 9), make(chan struct{})
	e.media.set(func() { e.media.started, e.media.hold = started, hold })
	leaving, leave := context.WithCancel(t.Context())
	left := make(chan struct{})
	go func() { defer close(left); e.get(leaving, "alice", path, nil) }()
	select {
	case <-started:
	case <-left:
		t.Fatal("answered without making a copy")
	}
	leave()
	<-left
	var waiting sync.WaitGroup
	codes := make([]int, 8)
	for i := range codes {
		waiting.Go(func() { codes[i] = e.get(t.Context(), "alice", path, nil).Code })
	}
	close(hold)
	waiting.Wait()
	if slices.ContainsFunc(codes, func(code int) bool { return code != http.StatusOK }) || e.media.times() != 1 {
		t.Fatalf("answers = %v, decoded %d times", codes, e.media.times())
	}
}

// However many songs are asked for, few are decoded at once, whoever asks: the
// FFmpeg Worker serves previews and films too. One whose browser leaves before
// its turn is not decoded, and one that waits is.
func TestFewCopiesAreMadeAtOnce(t *testing.T) {
	e := newPlaybackEnv(t)
	path := func(key string) string {
		return "/projects/" + e.imported(key, key+".mp3", songBytes(30, key)).ID + "/song/audio"
	}
	started, hold := make(chan struct{}, 9), make(chan struct{})
	e.media.set(func() { e.media.started, e.media.hold = started, hold })
	var first, waiting sync.WaitGroup
	codes := make([]int, app.PlaybacksAtOnce)
	for i := range codes {
		song := path(fmt.Sprint("first", i))
		first.Go(func() { codes[i] = e.get(t.Context(), "alice", song, nil).Code })
	}
	for range codes {
		<-started
	}
	leaving, leave := context.WithCancel(t.Context())
	left, stays := path("left"), path("stays")
	waiting.Go(func() { e.get(leaving, "alice", left, nil) })
	stayed := make(chan int, 1)
	go func() { stayed <- e.get(t.Context(), "alice", stays, nil).Code }()
	select {
	case <-started:
		t.Errorf("more than %d songs are decoded at once", app.PlaybacksAtOnce)
	case <-time.After(300 * time.Millisecond):
	}
	leave()
	waiting.Wait()
	close(hold)
	first.Wait()
	if code := <-stayed; code != http.StatusOK || slices.ContainsFunc(codes, func(code int) bool { return code != http.StatusOK }) {
		t.Fatalf("answers = %v, and %d for the one that waited", codes, code)
	}
	if times := e.media.times(); times != app.PlaybacksAtOnce+1 {
		t.Fatalf("decoded %d songs, want %d: not the one left", times, app.PlaybacksAtOnce+1)
	}
	if heard := e.get(t.Context(), "alice", left, nil); heard.Code != http.StatusOK {
		t.Fatalf("the one left, asked for again = %d", heard.Code)
	}
}

// A song replaced while its copy is made is not there to play, which is no
// fault of the service; asked again, the next one is.
func TestASongReplacedWhileItsCopyIsMade(t *testing.T) {
	e := newPlaybackEnv(t)
	project := e.imported("k", "a.mp3", songBytes(30, "a"))
	path := "/projects/" + project.ID + "/song/audio"
	started, hold := make(chan struct{}, 9), make(chan struct{})
	e.media.set(func() { e.media.started, e.media.hold = started, hold })
	replaced := make(chan int, 1)
	go func() { replaced <- e.get(t.Context(), "alice", path, nil).Code }()
	<-started
	if _, err := e.put(project.ID, "next.mp3", songBytes(30, "next")); err != nil {
		t.Fatal(err)
	}
	close(hold)
	if code := <-replaced; code != http.StatusServiceUnavailable {
		t.Fatalf("the song replaced = %d", code)
	}
	if heard := e.get(t.Context(), "alice", path, nil); heard.Code != http.StatusOK {
		t.Fatalf("the next song = %d", heard.Code)
	}
}

// TestRealFFmpegCopiesStartWhereTheSongDoes makes copies with FFmpeg of a
// click track as a FLAC and as MP3s of changing bitrate, with and without a
// Xing header: each click is heard on its beat, so no encoder's delay is in
// front of them.
func TestRealFFmpegCopiesStartWhereTheSongDoes(t *testing.T) {
	tools, ok := ffmpegworker.LocalTools()
	if !ok {
		t.Skip("FFmpeg is not installed")
	}
	e := newImportEnv(t)
	source := filepath.Join(e.root, app.CatalogDir, "demo-slow.wav")
	if err := e.store.Close(); err != nil {
		t.Fatal(err)
	}
	store, err := app.Open(t.Context(), e.root, app.Options{Grants: newLibrary(), Media: ffmpegworker.Local{Tools: tools}, Now: e.clock.now})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	store.SetRoom(true)
	e.store = store
	for name, args := range map[string]string{
		"song.flac":   "-c:a flac",
		"xing.mp3":    "-ar 44100 -c:a libmp3lame -q:a 4",
		"no-xing.mp3": "-ar 44100 -c:a libmp3lame -q:a 4 -write_xing 0",
	} {
		path := filepath.Join(t.TempDir(), name)
		command := append([]string{"-nostdin", "-loglevel", "error", "-i", source}, strings.Fields(args)...)
		if output, err := exec.Command(tools.FFmpeg, append(command, path)...).CombinedOutput(); err != nil {
			t.Fatalf("making %s: %v: %s", name, err, output)
		}
		song, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		project, err := e.put(e.create("user:alice", name, localFile("a.mov", 2)).ID, name, song)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		audio, err := e.store.ListenVenusSong(t.Context(), "user:alice", project.ID)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		buffer, err := wav.NewDecoder(audio.File).FullPCMBuffer()
		_ = audio.File.Close()
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		// demo-slow has 80 beats a minute. An MP3 without the header does not
		// say its encoder's delay, 1105 samples, which allin1 and the export
		// hear as well.
		delay := 0.0
		if name == "no-xing.mp3" {
			delay = 1105.0 / domain.StereoRate
		}
		for _, beat := range []int{1, 20, 50} {
			at := float64(beat) * 0.75
			if off := onset(buffer.Data, at) - at - delay; math.Abs(off) > 0.005 {
				t.Errorf("%s: beat %d is heard %.3f s off", name, beat, off)
			}
		}
	}
}

// onset is when the click near at starts in samples, stereo at StereoRate.
func onset(samples []int, at float64) float64 {
	for n := int((at - 0.2) * domain.StereoRate); n < int((at+0.2)*domain.StereoRate); n++ {
		if value := samples[2*n]; value > 2000 || value < -2000 {
			return float64(n) / domain.StereoRate
		}
	}
	return math.Inf(1)
}
