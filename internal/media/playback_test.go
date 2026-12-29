package media

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"reflect"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/mediaplay"
)

const mp4, mkv = "mov,mp4,m4a,3gp,3g2,mj2", "matroska,webm"

// How a video plays is decided in internal/mediaplay; the media center
// describes the video and tells the viewer why the original does not play.
func TestPlaybackExplainsWhyTheOriginalDoesNotPlay(t *testing.T) {
	service := newCatalog(t)
	h264, hevc := &VideoStream{Codec: "h264", Height: 1080, PixelFormat: "yuv420p"}, &VideoStream{Codec: "hevc", Height: 480}
	aac, ac3 := AudioStream{Codec: "aac", Default: true}, AudioStream{Codec: "ac3", Default: true}
	copied := `video/mp4; codecs="avc1.640033,mp4a.40.2"`
	hd, sd := []string{QualityOriginal, "720p", "480p"}, []string{QualityOriginal}
	for _, tc := range []struct {
		name, file string
		info       MediaInfo
		caps       Capabilities
		audio      int
		quality    string
		want       Playback
	}{
		{"direct", "a.mp4", MediaInfo{Container: mp4, Video: h264, Audio: []AudioStream{aac}}, Capabilities{}, -1, "", Playback{Mode: ModeDirect, Qualities: hd}},
		{"container", "a.mkv", MediaInfo{Container: mkv, Video: h264, Audio: []AudioStream{aac}}, Capabilities{}, -1, "",
			Playback{Mode: ModeRemux, Reason: "浏览器不支持此封装格式，正在转换封装", Qualities: hd, Mime: copied}},
		{"sound", "a.mkv", MediaInfo{Container: mkv, Video: h264, Audio: []AudioStream{ac3}}, Capabilities{Matroska: true}, -1, "",
			Playback{Mode: ModeRemux, Reason: "浏览器无法播放 AC3 音频，正在转换音频", Qualities: hd, Mime: copied}},
		{"unnamed sound", "a.mkv", MediaInfo{Container: mkv, Video: h264, Audio: []AudioStream{{Default: true}}}, Capabilities{Matroska: true}, -1, "",
			Playback{Mode: ModeRemux, Reason: "浏览器无法播放此音频，正在转换音频", Qualities: hd, Mime: copied}},
		{"another track", "a.mp4", MediaInfo{Container: mp4, Video: h264, Audio: []AudioStream{ac3, {Codec: "aac"}}}, Capabilities{AC3: true}, 1, "",
			Playback{Mode: ModeRemux, Reason: "切换音轨需要转换封装", Audio: 1, Qualities: hd, Mime: copied}},
		{"picture", "a.avi", MediaInfo{Container: "avi", Video: &VideoStream{Codec: "mpeg4", Height: 480}}, Capabilities{}, -1, QualityOriginal,
			Playback{Mode: ModeTranscode, Reason: "浏览器无法解码此视频，正在实时转码", Audio: -1, Qualities: sd, Mime: `video/mp4; codecs="avc1.640033"`}},
		{"lower quality", "a.mp4", MediaInfo{Container: mp4, Video: h264, Audio: []AudioStream{aac}}, Capabilities{}, -1, "720p",
			Playback{Mode: ModeTranscode, Reason: "已切换到 720p", Quality: "720p", Qualities: hd, Mime: copied}},
		{"3GP, which only its name tells", "clip.3GP", MediaInfo{Container: mp4, Video: hevc, Audio: []AudioStream{aac}}, Capabilities{HEVC: true}, -1, "",
			Playback{Mode: ModeRemux, Reason: "浏览器不支持此封装格式，正在转换封装", Qualities: sd, Mime: `video/mp4; codecs="hvc1.1.6.L153.B0,mp4a.40.2"`}},
	} {
		seed(service, "videos", row{"id": "video:" + tc.name, "file_name": tc.file, "duration": 100, "probe_state": "ready", "probe": string(must(json.Marshal(tc.info)))})
		tc.want.Duration = 100
		if tc.want.Quality == "" {
			tc.want.Quality = QualityOriginal
		}
		if got := must(service.Playback(t.Context(), catalogBob, "video:"+tc.name, tc.caps, tc.audio, tc.quality)); !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s: %+v\nwant %+v", tc.name, got, tc.want)
		}
	}
	_, err := service.Playback(t.Context(), catalogBob, "video:direct", Capabilities{}, -1, "8K")
	wantErr(t, "an unknown quality", err, ErrInvalid)
	// Without what FFmpeg reads, only the original can be tried.
	original := Playback{Mode: ModeDirect, Duration: 100, Audio: -1, Quality: QualityOriginal, Qualities: sd}
	service.processor = nil
	if got := must(service.Playback(t.Context(), catalogBob, "video:sound", Capabilities{}, -1, "720p")); !reflect.DeepEqual(got, original) {
		t.Errorf("without a worker: %+v, want %+v", got, original)
	}
	service.processor = &fakeProcessor{}
	change(service, "UPDATE videos SET probe_state = 'failed', library_id = 'library:alice'")
	if got := must(service.Playback(t.Context(), catalogAlice, "video:sound", Capabilities{}, -1, "720p")); !reflect.DeepEqual(got, original) {
		t.Errorf("of an unread video: %+v, want %+v", got, original)
	}
	_, err = service.Playback(t.Context(), catalogBob, "video:sound", Capabilities{}, -1, "")
	wantErr(t, "another member's video", err, ErrNotFound)
}

// newPlayer is a library of one film, read by the processor, and its ID.
func newPlayer(t *testing.T, contents string, beside map[string]string) (*testEnv, *fakeProcessor, string) {
	t.Helper()
	processor := &fakeProcessor{}
	env := newTestEnv(t, processor)
	env.write(t, env.alices, "电影/Heat (1995).mkv", contents)
	for name, text := range beside {
		env.write(t, env.alices, "电影/"+name, text)
	}
	env.library(t, env.alice, env.alices, LibraryMovies, "电影")
	env.media.processPending(env.ctx)
	return env, processor, env.titles(env.alice)["Heat"].ID
}

func TestStreamConvertsWhatThePlayerAsksFor(t *testing.T) {
	info := MediaInfo{Container: mkv, Duration: 10200, Video: &VideoStream{Codec: "h264", Height: 1080},
		Audio: []AudioStream{{Codec: "ac3", Default: true}, {Codec: "aac"}}}
	env, processor, id := newPlayer(t, string(must(json.Marshal(info))), nil)
	for _, tc := range []struct {
		name    string
		request StreamRequest
		want    StreamOptions
	}{
		{"the picture copied, the sound converted", StreamRequest{Mode: ModeRemux, Start: 120, Audio: -1, Caps: Capabilities{Matroska: true}},
			StreamOptions{Start: 120, CopyVideo: true}},
		// Asked for after the original failed to play: the picture keeps its
		// size up to 2160 lines, and a sound the browser plays is copied.
		{"the picture converted", StreamRequest{Mode: ModeTranscode, Start: 30, Audio: 1}, StreamOptions{Start: 30, Height: 2160, AudioTrack: 1, CopyAudio: true}},
		{"a lower quality", StreamRequest{Quality: "720p", Audio: 0}, StreamOptions{Height: 720, MaxBitrate: 4000}},
	} {
		stream := must(env.media.Stream(env.ctx, env.alice, id, tc.request))
		if data := string(must(io.ReadAll(stream))); data != "fmp4" || stream.Close() != nil {
			t.Errorf("%s: stream = %q", tc.name, data)
		}
		if got := processor.streams[len(processor.streams)-1]; got != tc.want {
			t.Errorf("%s: %+v, want %+v", tc.name, got, tc.want)
		}
	}
	asked := len(processor.streams)
	for _, start := range []float64{-1, 99999} {
		_, err := env.media.Stream(env.ctx, env.alice, id, StreamRequest{Start: start})
		wantErr(t, "a start outside the video", err, ErrInvalid)
	}
	_, err := env.media.Stream(env.ctx, env.bob, id, StreamRequest{})
	wantErr(t, "another member's video", err, ErrNotFound)
	if len(processor.streams) != asked {
		t.Error("a refused stream was started")
	}
	env.media.processor = nil
	_, err = env.media.Stream(env.ctx, env.alice, id, StreamRequest{})
	wantErr(t, "without a worker", err, ErrUnavailable)
}

// A conversion holds one of the slots until its stream is closed or fails.
func TestClosingAStreamFreesItsConversionSlot(t *testing.T) {
	env, processor, id := newPlayer(t, video(mkv, "h264", "ac3", 1080, 10200), nil)
	env.media.streams = mediaplay.NewSlots(1, 0)
	open := func() (io.ReadCloser, error) {
		return env.media.Stream(env.ctx, env.alice, id, StreamRequest{Audio: -1})
	}
	first := must(open())
	_, err := open()
	wantErr(t, "a stream past every slot", err, ErrBusy)
	noErr(t, first.Close())
	processor.err = ErrUnavailable
	_, err = open()
	wantErr(t, "a worker that is gone", err, ErrUnavailable)
	processor.err = nil
	env.media.files = hooked{Files: env.files, open: func(string) error { return files.ErrNotFound }}
	_, err = open()
	wantErr(t, "a file that is gone", err, files.ErrNotFound)
	env.media.files = env.files
	if err := must(open()).Close(); err != nil {
		t.Errorf("a stream after those: %v", err)
	}
}

// The device converts for two players at once; a third, such as a seek whose
// old stream has not ended, waits up to four seconds (internal/mediaplay).
func TestDefaultConversionSlotsWaitForASeek(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		service := must(NewService(nil, Options{}))
		for range 2 {
			defer must(service.streams.Take(t.Context()))()
		}
		start := time.Now()
		_, err := service.streams.Take(t.Context())
		wantErr(t, "a third stream", err, mediaplay.ErrBusy)
		if waited := time.Since(start); waited != 4*time.Second {
			t.Errorf("it waited %v, want 4s", waited)
		}
	})
}

func TestOriginalIsTheFileItself(t *testing.T) {
	contents := video(mkv, "h264", "ac3", 1080, 10200)
	env, _, id := newPlayer(t, contents, nil)
	content, format, err := env.media.Original(env.ctx, env.alice, id)
	noErr(t, err)
	if got := string(must(io.ReadAll(content.Reader))); got != contents || format != "video/x-matroska" || content.Reader.Close() != nil {
		t.Errorf("original = %q as %s", got, format)
	}
	_, _, err = env.media.Original(env.ctx, env.bob, id)
	wantErr(t, "another member's video", err, ErrNotFound)
	for name, want := range map[string]string{"a.WEBM": "video/webm", "a.ogv": "video/ogg", "a.mov": "video/mp4", "a.mp4": "video/mp4"} {
		if got := contentType(name); got != want {
			t.Errorf("contentType(%s) = %s, want %s", name, got, want)
		}
	}
}

// Subtitles become WebVTT, each version of a file once. One added or
// replaced after another was watched is the one the player gets: the video's
// own time does not change with it.
func TestSubtitlesFollowTheirOwnFiles(t *testing.T) {
	info := MediaInfo{Container: mkv, Duration: 100, Subtitles: []SubtitleStream{{Index: 3, Codec: "subrip"}}}
	env, processor, id := newPlayer(t, string(must(json.Marshal(info))), map[string]string{"Heat (1995).en.srt": "first"})
	read := func(track, want string, conversions int) {
		t.Helper()
		data, err := env.media.Subtitle(env.ctx, env.alice, id, track)
		if err != nil || string(data) != want || processor.subtitles != conversions {
			t.Errorf("%s = %q, %v after %d conversions; want %q after %d", track, data, err, processor.subtitles, want, conversions)
		}
	}
	library := must(env.media.ListLibraries(env.ctx, env.alice))[0]
	scan := func() {
		t.Helper()
		noErr(t, env.media.Scan(env.ctx, env.alice, library.ID))
	}
	for range 2 {
		read("x0", "srt||-1|first", 1)
	}
	for range 2 {
		read("s3", "||3|"+string(must(json.Marshal(info)))[:12], 2)
	}
	// An earlier name takes the first place in the list. Replacing a file in
	// place can keep both its size and the whole second.
	const path = "电影/Heat (1995).chs.srt"
	second := time.Now().Truncate(time.Second)
	for i, text := range []string{"\xc4\xe3\xba\xc3a", "\xc4\xe3\xba\xc3b"} {
		env.write(t, env.alices, path, text)
		stamp := second.Add(time.Duration(i+1) * 100 * time.Millisecond)
		noErr(t, os.Chtimes(env.path(env.alices, path), stamp, stamp))
		scan()
		read("x0", "srt|GB18030|-1|"+text, 3+i)
		read("x1", "srt||-1|first", 3+i)
	}

	for _, size := range []int64{maxSubtitle, maxSubtitle + 1} {
		noErr(t, os.Truncate(env.path(env.alices, path), size))
		scan()
		var want error
		if size > maxSubtitle {
			want = ErrInvalid
		}
		_, err := env.media.Subtitle(env.ctx, env.alice, id, "x0")
		wantErr(t, fmt.Sprintf("a subtitle file of %d bytes", size), err, want)
	}
	for _, track := range []string{"x9", "s4", ""} {
		_, err := env.media.Subtitle(env.ctx, env.alice, id, track)
		wantErr(t, "track "+track, err, ErrNotFound)
	}
	_, err := env.media.Subtitle(env.ctx, env.bob, id, "x1")
	wantErr(t, "another member's video", err, ErrNotFound)

	// Without a worker, WebVTT in UTF-8 is as the player needs it.
	env.media.processor = nil
	env.write(t, env.alices, "电影/Heat (1995).ja.vtt", "WEBVTT")
	env.write(t, env.alices, "电影/Heat (1995).en.srt", "changed")
	scan()
	read("x2", "WEBVTT", processor.subtitles)
	_, err = env.media.Subtitle(env.ctx, env.alice, id, "x1")
	wantErr(t, "an SRT file without a worker", err, ErrUnavailable)
}

func TestDetectCharset(t *testing.T) {
	for head, want := range map[string]string{
		"": "", "plain": "", "你好": "", "你好"[:5]: "", "\xff\xfea\x00": "UTF-16", "\xfe\xff\x00a": "UTF-16", "\xc4\xe3\xba\xc3": "GB18030",
	} {
		if got := detectCharset([]byte(head)); got != want {
			t.Errorf("detectCharset(%q) = %q, want %q", head, got, want)
		}
	}
}
