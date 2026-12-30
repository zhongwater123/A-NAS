package ffmpegworker

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/codectest"
	"github.com/zhongwater123/A-NAS/internal/unixmsg"
	"golang.org/x/sys/unix"
)

func TestLongFilmBudget(t *testing.T) {
	data, err := os.ReadFile("testdata/long-segment.json")
	if err != nil {
		t.Fatal(err)
	}
	var r SegmentRequest
	if err := json.Unmarshal(data, &r); err != nil {
		t.Fatal(err)
	}
	if err := r.validate(); err != nil {
		t.Fatal(err)
	}
	_, args := (Tools{}).segmentCommand(r)
	if !strings.Contains(strings.Join(args, " "), "-maxrate 6M -bufsize 1M") {
		t.Fatalf("long film segment: %v", args)
	}
	if _, err := (AssembleRequest{Frames: r.Offset + r.Frames, Created: "2026-08-04T18:30:00Z"}).validate(); err != nil {
		t.Fatal(err)
	}
}

func TestEditingRequestsAreBoundedBeforeFFmpegRuns(t *testing.T) {
	jpeg := func(r FramesRequest) FramesRequest { r.Format, r.Quality = FormatJPEG, 3; return r }
	gray := func(r FramesRequest) FramesRequest { r.Format = FormatGray; return r }
	valid := []FramesRequest{
		jpeg(FramesRequest{Times: []float64{0, 1.5, 3}, Width: 512, Blur: true}),
		jpeg(FramesRequest{Times: []float64{1}, LongEdge: 512}),
		jpeg(FramesRequest{Start: 2, End: 62, Rate: 0.5, LongEdge: 1920}),
		jpeg(FramesRequest{End: 300, Rate: 2, Width: 64}),
		gray(FramesRequest{Start: 0, End: 30, Rate: 10, Width: 320, Height: 180, Threads: 2}),
		gray(FramesRequest{Times: []float64{4.25}, Width: 1920, Height: 3414, Turned: true}),
		// 64 MiB of gray frames exactly: 1,024 frames of 256×256.
		gray(FramesRequest{End: 1024, Rate: 1, Width: 256, Height: 256}),
	}
	for _, request := range valid {
		if _, err := request.count(); err != nil {
			t.Errorf("count(%+v) = %v", request, err)
		}
	}
	// A range is half-open: 300 s at 2 a second is 600 frames, and 0.1 to 0.4
	// at 10 a second three, whatever the floating point.
	for _, test := range []struct {
		request FramesRequest
		want    int
	}{
		{jpeg(FramesRequest{End: 300, Rate: 2, Width: 64}), 600},
		{gray(FramesRequest{Start: 0.1, End: 0.4, Rate: 10, Width: 16, Height: 16}), 3},
		{gray(FramesRequest{Start: 29.9, End: 59.9, Rate: 10, Width: 16, Height: 16}), 300},
		{gray(FramesRequest{Start: 1, End: 1.05, Rate: 10, Width: 16, Height: 16}), 1},
	} {
		if count, err := test.request.count(); err != nil || count != test.want {
			t.Errorf("count(%+v) = %d, %v; want %d", test.request, count, err, test.want)
		}
	}
	many := make([]float64, maxFrames+1)
	for i := range many {
		many[i] = float64(i)
	}
	invalid := []FramesRequest{
		{Times: []float64{1}, Width: 512, Quality: 3},
		jpeg(FramesRequest{Width: 512}),
		jpeg(FramesRequest{Times: []float64{1}, Width: 512, Threads: 5}),
		jpeg(FramesRequest{Times: []float64{1}, Width: 512, Threads: -1}),
		jpeg(FramesRequest{Times: []float64{2, 1}, Width: 512}),
		jpeg(FramesRequest{Times: []float64{1, 1}, Width: 512}),
		jpeg(FramesRequest{Times: []float64{-1}, Width: 512}),
		jpeg(FramesRequest{Times: []float64{1}, Start: 1, End: 2, Rate: 1, Width: 512}),
		jpeg(FramesRequest{Times: many[:maxJPEGFrames+1], Width: 512}),
		jpeg(FramesRequest{Times: []float64{1}, Width: 512, LongEdge: 512}),
		jpeg(FramesRequest{Times: []float64{1}, Width: 4000}),
		jpeg(FramesRequest{Times: []float64{1}, Width: 32}),
		jpeg(FramesRequest{Times: []float64{1}, Width: 512, Height: 288}),
		{Times: []float64{1}, Width: 512, Format: FormatJPEG, Quality: 100},
		jpeg(FramesRequest{Start: 5, End: 5, Rate: 1, Width: 512}),
		jpeg(FramesRequest{Start: 0, End: 10, Rate: 120, Width: 512}),
		jpeg(FramesRequest{End: 300.5, Rate: 2, Width: 64}),
		gray(FramesRequest{Times: many, Width: 16, Height: 16}),
		gray(FramesRequest{End: 1025, Rate: 1, Width: 256, Height: 256}),
		gray(FramesRequest{Times: []float64{1}, Width: 320}),
		gray(FramesRequest{Times: []float64{1}, Width: 320, Height: 180, Blur: true}),
		gray(FramesRequest{Times: []float64{1}, Width: 5000, Height: 180}),
		{Times: []float64{1}, Width: 320, Height: 180, Format: "png"},
	}
	for _, request := range invalid {
		if _, err := request.count(); err == nil {
			t.Errorf("count(%+v) accepted the request", request)
		}
	}

	for _, request := range []SegmentRequest{
		{Frames: 360, Offset: 0}, {Start: 12.5, Frames: 45, Slow: 2.5, Turned: true, Blurred: true, FadeFrames: 30, Offset: 4455},
		// Slowing has no upper bound; a portrait film is fitted, blurred or
		// cropped.
		{Frames: 30, Slow: 3}, {Frames: 30, Slow: 40, Portrait: true, Cropped: true}, {Frames: 360, Slow: 1e9, Portrait: true, Blurred: true},
		{Frames: 30, Cropped: true},
	} {
		if err := request.validate(); err != nil {
			t.Errorf("validate(%+v) = %v", request, err)
		}
	}
	for _, request := range []SegmentRequest{
		{Frames: 0}, {Frames: 361}, {Start: -1, Frames: 30}, {Frames: 30, Slow: 0.5}, {Frames: 30, Slow: math.Inf(1)}, {Frames: 30, Slow: math.NaN()},
		{Frames: 30, Blurred: true, Cropped: true},
		{Frames: 30, FadeFrames: 31}, {Frames: 30, Offset: -1}, {Frames: 30, Offset: maxFilm - 29}, {Frames: 30, Offset: math.MaxInt},
	} {
		if err := request.validate(); err == nil {
			t.Errorf("validate(%+v) accepted the request", request)
		}
	}
	if _, err := (AssembleRequest{SongStart: 63.7, Frames: 2700, Created: "2026-08-04T18:30:00+08:00"}).validate(); err != nil {
		t.Errorf("valid assemble request: %v", err)
	}
	for _, request := range []AssembleRequest{
		{Frames: 2700}, {Frames: 2700, Created: "yesterday"}, {Frames: maxFilm + 1, Created: "2026-08-04T18:30:00Z"},
		{SongStart: -1, Frames: 30, Created: "2026-08-04T18:30:00Z"},
	} {
		if _, err := request.validate(); err == nil {
			t.Errorf("validate(%+v) accepted the request", request)
		}
	}
}

func args0(_ string, args []string) []string { return args }

// TestSegmentsWithoutTheNewFieldsAreRenderedAsBefore pins the command for a
// request that sets neither Portrait nor Cropped: the same picture filters as
// before they existed (9973e6e2), since the first montage render
// (internal/montage/render.go) sends such requests and checks for 1920×1080.
// #863 changed how the source is read and its frames picked, for every
// request: the film's first frame is now the source frame shown at Start
// rather than the first one after it, at most one source frame earlier, and
// a Start after the last frame holds that frame instead of failing.
func TestSegmentsWithoutTheNewFieldsAreRenderedAsBefore(t *testing.T) {
	tools := Tools{FFmpeg: "/usr/bin/ffmpeg"}
	const (
		fitted  = "scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=yuv420p"
		blurred = "split[back][front];[back]scale=480:270:force_original_aspect_ratio=increase,crop=480:270,gblur=sigma=12,scale=1920:1080,eq=brightness=-0.08[behind];" +
			"[front]scale=1920:1080:force_original_aspect_ratio=decrease[shown];[behind][shown]overlay=(W-w)/2:(H-h)/2,setsar=1,format=yuv420p"
	)
	for _, test := range []struct {
		request SegmentRequest
		want    []string
	}{
		{SegmentRequest{Start: 3, Frames: 75, Slow: 2.5, Blurred: true, FadeFrames: 30, Offset: 150}, []string{
			"-nostdin", "-hide_banner", "-v", "error", "-filter_threads", "4", "-threads", "4",
			"-noaccurate_seek", "-ss", "3.000", "-i", "fd:", "-map", "0:v:0", "-an", "-sn", "-dn",
			"-vf", "tpad=stop_mode=clone:stop=-1,setpts=if(lt(PTS\\,0)\\,PTS\\,if(lt(PTS\\,1/60/TB)\\,0\\,2.5*PTS)),fps=30:start_time=0,trim=end_frame=75," + blurred + ",fade=t=out:start_frame=45:nb_frames=30",
			"-frames:v", "75", "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-maxrate", "16M", "-bufsize", "16M", "-pix_fmt", "yuv420p",
			"-r", "30", "-threads", "4", "-avoid_negative_ts", "disabled", "-output_ts_offset", "5.000000", "-f", "mpegts", "pipe:1",
		}},
		{SegmentRequest{Frames: 30, Turned: true}, []string{
			"-nostdin", "-hide_banner", "-v", "error", "-filter_threads", "4", "-threads", "4",
			"-i", "fd:", "-map", "0:v:0", "-an", "-sn", "-dn",
			"-vf", "tpad=stop_mode=clone:stop=-1,fps=30:start_time=0,trim=end_frame=30,hflip,vflip," + fitted,
			"-frames:v", "30", "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-maxrate", "16M", "-bufsize", "16M", "-pix_fmt", "yuv420p",
			"-r", "30", "-threads", "4", "-avoid_negative_ts", "disabled", "-output_ts_offset", "0.000000", "-f", "mpegts", "pipe:1",
		}},
	} {
		if program, args := tools.segmentCommand(test.request); program != tools.FFmpeg || !slices.Equal(args, test.want) {
			t.Errorf("segment command for %+v =\n%q\nwant\n%q", test.request, args, test.want)
		}
	}
	// The new fields are left out of the request on the wire when unset.
	body, err := json.Marshal(SegmentRequest{Frames: 30, Slow: 2, Blurred: true})
	if err != nil || string(body) != `{"start":0,"frames":30,"slow":2,"blurred":true,"offset":0}` {
		t.Errorf("legacy segment request on the wire = %s, %v", body, err)
	}
}

func TestTransitionsAreBounded(t *testing.T) {
	good := func() SegmentRequest {
		return SegmentRequest{Frames: 40, Transition: &Transition{Kind: TransitionWipe, Start: 3, Frames: 14, Slow: 2, Cropped: true}}
	}
	if err := good().validate(); err != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(*SegmentRequest){
		"no such kind":         func(r *SegmentRequest) { r.Transition.Kind = "fade=t=in" },
		"no frames":            func(r *SegmentRequest) { r.Transition.Frames = 0 },
		"the whole segment":    func(r *SegmentRequest) { r.Transition.Frames = 40 },
		"before its video":     func(r *SegmentRequest) { r.Transition.Start = -1 },
		"sped up":              func(r *SegmentRequest) { r.Transition.Slow = 0.5 },
		"on a blurred picture": func(r *SegmentRequest) { r.Blurred = true },
		"held throughout":      func(r *SegmentRequest) { r.Hold = 40 },
		"held below nothing":   func(r *SegmentRequest) { r.Hold = -1 },
	} {
		request := good()
		change(&request)
		if err := request.validate(); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestEditingCommandsAreBuiltFromNumbers(t *testing.T) {
	tools := Tools{FFmpeg: "/usr/bin/ffmpeg"}
	_, args := tools.frameCommand(FramesRequest{Format: FormatJPEG, Width: 512, Quality: 3, Turned: true}, 2.5)
	if joined := strings.Join(args, " "); !strings.Contains(joined, "-ss 2.500 -i fd:") || !strings.Contains(joined, "-vf hflip,vflip,scale=512:-2") ||
		!strings.HasSuffix(joined, "-q:v 3 -c:v mjpeg -f image2 pipe:1") || !strings.Contains(joined, "-filter_threads 4 -threads 4") {
		t.Errorf("frame command = %s", joined)
	}
	_, args = tools.frameCommand(FramesRequest{Format: FormatJPEG, Width: 512, Quality: 3, Threads: 2}, 2.5)
	if joined := strings.Join(args, " "); !strings.Contains(joined, "-filter_threads 2 -threads 2 -ss 2.500") {
		t.Errorf("frame command of two threads = %s", joined)
	}
	// A range reads a step before Start and past End, and stops at its count.
	_, args = tools.rangeCommand(FramesRequest{Format: FormatGray, Start: 1, End: 3, Rate: 10, Width: 320, Height: 180})
	if joined := strings.Join(args, " "); !strings.Contains(joined, "-ss 0.900000 -t 2.200000 -i fd:") ||
		!strings.Contains(joined, "setpts=PTS-0.100000/TB,fps=10:start_time=0,scale=320:180,format=gray -frames:v 20") ||
		!strings.HasSuffix(joined, "-f rawvideo pipe:1") {
		t.Errorf("range command = %s", joined)
	}
	_, args = tools.segmentCommand(SegmentRequest{Start: 3, Frames: 75, Slow: 2.5, Blurred: true, FadeFrames: 30, Offset: 150})
	joined := strings.Join(args, " ")
	for _, want := range []string{"-filter_threads 4", "-noaccurate_seek -ss 3.000 -i fd:", "gblur=sigma=12",
		"-vf tpad=stop_mode=clone:stop=-1,setpts=if(lt(PTS\\,0)\\,PTS\\,if(lt(PTS\\,1/60/TB)\\,0\\,2.5*PTS)),fps=30:start_time=0,trim=end_frame=75,",
		"fade=t=out:start_frame=45:nb_frames=30", "-frames:v 75", "-crf 23", "-maxrate 16M -bufsize 16M", "-avoid_negative_ts disabled",
		"-output_ts_offset 5.000000 -f mpegts pipe:1"} {
		if !strings.Contains(joined, want) {
			t.Errorf("segment command lacks %q: %s", want, joined)
		}
	}
	// A portrait film is 1080×1920 and its blurred background a quarter of
	// that; a cropped picture covers the film and is cut about the centre.
	_, args = tools.segmentCommand(SegmentRequest{Frames: 30, Portrait: true, Blurred: true})
	if joined := strings.Join(args, " "); !strings.Contains(joined, "[back]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,gblur=sigma=12,scale=1080:1920,") ||
		!strings.Contains(joined, "[front]scale=1080:1920:force_original_aspect_ratio=decrease[shown]") {
		t.Errorf("portrait blurred segment command = %s", joined)
	}
	for _, test := range []struct {
		request SegmentRequest
		want    string
	}{
		{SegmentRequest{Frames: 30, Cropped: true}, ",trim=end_frame=30,crop='max(1,min(iw,ih*1920/1080))':'max(1,min(ih,iw*1080/1920))':exact=1,scale=1920:1080,setsar=1,format=yuv420p -frames:v"},
		{SegmentRequest{Frames: 30, Portrait: true, Cropped: true, Turned: true}, ",trim=end_frame=30,hflip,vflip,crop='max(1,min(iw,ih*1080/1920))':'max(1,min(ih,iw*1920/1080))':exact=1,scale=1080:1920,setsar=1,format=yuv420p -frames:v"},
		{SegmentRequest{Frames: 30, Portrait: true}, ",trim=end_frame=30,scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=yuv420p -frames:v"},
	} {
		if joined := strings.Join(args0(tools.segmentCommand(test.request)), " "); !strings.Contains(joined, test.want) {
			t.Errorf("segment command for %+v lacks %q: %s", test.request, test.want, joined)
		}
	}
	// Slowing past 2.5 stretches the source the same way and reads less of
	// it; past stillSlow only the first frame shows, and the command stays
	// there.
	for _, test := range []struct {
		slow float64
		want []string
	}{
		{40, []string{"\\,0\\,40*PTS)),fps=30:start_time=0,"}},
		{1e9, []string{"\\,0\\,100000*PTS)),fps=30:start_time=0,"}},
	} {
		joined := strings.Join(args0(tools.segmentCommand(SegmentRequest{Frames: 90, Slow: test.slow})), " ")
		for _, want := range test.want {
			if !strings.Contains(joined, want) {
				t.Errorf("segment command slowed %v lacks %q: %s", test.slow, want, joined)
			}
		}
	}
	_, args = tools.assembleCommand(AssembleRequest{SongStart: 63.7, Frames: 2700}, time.Date(2026, 8, 4, 10, 30, 0, 0, time.UTC))
	joined = strings.Join(args, " ")
	for _, want := range []string{"-y -i fd: -ss 63.700 -t 90.000 -fd 3 -i fd:", "-c:v copy -c:a aac -b:a 192k", "afade=t=in:d=0.3,afade=t=out:st=87.500:d=2.5",
		"creation_time=2026-08-04T10:30:00.000000Z", "-movflags +faststart", "-fs 536870912 -f mp4 /proc/self/fd/4"} {
		if !strings.Contains(joined, want) {
			t.Errorf("assemble command lacks %q: %s", want, joined)
		}
	}
	_, args = tools.command(Request{Op: OpAudio, Start: 10, SampleRate: 22050, Bits: 32, PCM: true, Channels: 1})
	if joined := strings.Join(args, " "); !strings.HasSuffix(joined, "-i fd: -map 0:a:0 -vn -sn -dn -map_metadata -1 -ac 1 -ar 22050 -c:a pcm_f32le -f f32le pipe:1") {
		t.Errorf("PCM command = %s", joined)
	}
	_, args = tools.command(Request{Op: OpAudio, SampleRate: 44100, Bits: 32, PCM: true, Channels: 2})
	if joined := strings.Join(args, " "); !strings.HasSuffix(joined, "-ac 2 -ar 44100 -c:a pcm_f32le -f f32le pipe:1") {
		t.Errorf("stereo PCM command = %s", joined)
	}
	for _, request := range []Request{
		{Op: OpAudio, SampleRate: 22050, Bits: 16, PCM: true, Channels: 1},
		{Op: OpAudio, SampleRate: 96000, Bits: 32, PCM: true, Channels: 1},
		{Op: OpAudio, SampleRate: 22050, Bits: 32, PCM: true},
		{Op: OpAudio, SampleRate: 22050, Bits: 32, PCM: true, Channels: 6},
		// Channels belong to the samples, not to FLAC.
		{Op: OpAudio, Bits: 16, Channels: 2},
	} {
		if err := request.Validate(); err == nil {
			t.Errorf("Validate(%+v) accepted the request", request)
		}
	}
}

func TestSamplesForAnalysisTakeABackgroundSlot(t *testing.T) {
	var got []Priority
	dial := func(ctx context.Context, op string) (*net.UnixConn, func(), error) {
		got = append(got, priorityOf(ctx, op))
		return nil, nil, ErrUnavailable
	}
	input := openFile(t, "")
	ctx := context.Background()
	_, _ = audio(ctx, dial, input, AudioRequest{SampleRate: 22050, Bits: 32, PCM: true, Channels: 1})
	_, _ = audio(ctx, dial, input, AudioRequest{Bits: 16})
	_, _ = audio(WithPriority(ctx, Interactive), dial, input, AudioRequest{SampleRate: 22050, Bits: 32, PCM: true, Channels: 1})
	if !slices.Equal(got, []Priority{Background, Streaming, Interactive}) {
		t.Fatalf("priorities = %v, want background for samples, streaming for playback, and the caller's own", got)
	}
}

// raw sends message as it is and returns the worker's error.
func raw(t *testing.T, local Local, op string, message map[string]any, files ...*os.File) error {
	t.Helper()
	message["op"], message["ack"] = op, true
	response, _, err := send(context.Background(), local.dial, op, message, files)
	if err == nil {
		_ = response.Close()
	}
	return err
}

func TestEditingRequestsRefuseFieldsTheyDoNotKnow(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "ran")
	local := Local{Tools: Tools{FFmpeg: script(t, "touch "+marker+"; cat")}}
	input := openFile(t, "video")
	for _, message := range []map[string]any{
		{"start": 0, "frames": 30, "offset": 0, "filter": "movie=/etc/passwd"},
		{"start": 0, "frames": 30, "offset": 0, "path": "/srv/a-nas/data"},
		{"start": 0, "frames": 30, "offset": 0, "args": []string{"-i", "/etc/shadow"}},
	} {
		if err := raw(t, local, OpSegment, message, input); !errors.Is(err, ErrInvalid) {
			t.Errorf("segment %v = %v", message, err)
		}
	}
	if err := raw(t, local, OpFrames, map[string]any{"times": []float64{1}, "format": "gray", "width": 16, "height": 16, "vf": "x"}, input); !errors.Is(err, ErrInvalid) {
		t.Errorf("frames with vf = %v", err)
	}
	song := openFile(t, "song")
	if err := raw(t, local, OpAssemble, map[string]any{"frames": 30, "created": "2026-08-04T10:30:00Z", "output": "/tmp/x.mp4"}, input, song); !errors.Is(err, ErrInvalid) {
		t.Errorf("assemble with output = %v", err)
	}
	// Assemble takes the segments and the song; one descriptor is refused.
	if err := raw(t, local, OpAssemble, map[string]any{"frames": 30, "created": "2026-08-04T10:30:00Z"}, input); !errors.Is(err, ErrInvalid) {
		t.Errorf("assemble with one descriptor = %v", err)
	}
	if err := raw(t, local, OpAssemble, map[string]any{"frames": 30, "created": "2026-08-04T10:30:00Z"}, input, song, input); !errors.Is(err, ErrInvalid) {
		t.Errorf("assemble with three descriptors = %v", err)
	}
	if err := raw(t, local, OpProbe, map[string]any{}, input, song); !errors.Is(err, ErrInvalid) {
		t.Errorf("probe with two descriptors = %v", err)
	}
	if err := raw(t, local, OpAudio, map[string]any{"pcm": true, "bits": 32, "sampleRate": 22050, "channels": 1, "filter": "x"}, song); !errors.Is(err, ErrInvalid) {
		t.Errorf("PCM with filter = %v", err)
	}
	// Over a limit: refused before FFmpeg starts.
	ctx := context.Background()
	_, err := local.Frames(ctx, input, FramesRequest{Format: FormatGray, Start: 0, End: 2000, Rate: 1, Width: 256, Height: 256}, func([]byte) error { return nil })
	if !errors.Is(err, ErrInvalid) {
		t.Errorf("frames over 64 MiB = %v", err)
	}
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("FFmpeg ran for a refused request")
	}
}

// A worker refuses a request with too many descriptors only after reading
// it to its end. The client sends the length and descriptors first and the
// body after; a worker that answered and closed in between failed the
// body's write with a broken pipe, and the client reported the worker
// unavailable instead of the refusal.
func TestAWorkerReadsARefusedRequestBeforeAnswering(t *testing.T) {
	local := Local{Tools: Tools{FFmpeg: script(t, "cat")}}
	conn, err := local.connect(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	body, err := unixmsg.Encode(map[string]any{"op": OpAssemble, "ack": true, "frames": 30}, maxFrame)
	if err != nil {
		t.Fatal(err)
	}
	var descriptors []int
	for _, contents := range []string{"video", "song", "extra"} {
		descriptors = append(descriptors, int(openFile(t, contents).Fd()))
	}
	// The first half of what unixmsg.WriteBodyFiles sends.
	header := binary.BigEndian.AppendUint32(nil, uint32(len(body)))
	if _, _, err := conn.WriteMsgUnix(header, unix.UnixRights(descriptors...), nil); err != nil {
		t.Fatal(err)
	}
	_ = conn.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
	if n, err := conn.Read(make([]byte, 1)); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("before the body arrived the worker sent %d bytes, %v", n, err)
	}
	_ = conn.SetReadDeadline(time.Time{})
	if _, err := conn.Write(body); err != nil {
		t.Fatalf("write body after the descriptors: %v", err)
	}
	var response Response
	if _, err := readFrame(conn, &response); err != nil || response.Code != CodeInvalid {
		t.Fatalf("response = %+v, %v, want %s", response, err, CodeInvalid)
	}
}

func TestFramesArriveOneByOneAndOverflowIsAnError(t *testing.T) {
	ctx := context.Background()
	// Each run prints one 16×16 gray frame.
	local := Local{Tools: Tools{FFmpeg: script(t, "head -c 256 /dev/zero")}}
	var got int
	result, err := local.Frames(ctx, openFile(t, "video"), FramesRequest{Format: FormatGray, Times: []float64{0, 2, 4}, Width: 16, Height: 16},
		func(frame []byte) error {
			if len(frame) != 256 {
				t.Errorf("frame of %d bytes", len(frame))
			}
			got++
			return nil
		})
	if err != nil || got != 3 || !slices.Equal(result.Times, []float64{0, 2, 4}) {
		t.Fatalf("Frames() = %+v, %d frames, %v", result, got, err)
	}
	// A range says which instant each frame stands for.
	two := Local{Tools: Tools{FFmpeg: script(t, "head -c 512 /dev/zero")}}
	result, err = two.Frames(ctx, openFile(t, "video"), FramesRequest{Format: FormatGray, Start: 0.1, End: 1, Rate: 2, Width: 16, Height: 16},
		func([]byte) error { return nil })
	if err != nil || !slices.Equal(result.Times, []float64{0.1, 0.6}) {
		t.Fatalf("Frames(range) = %+v, %v", result, err)
	}
	// A run of frames that goes on past what the request allows is too
	// large, not cut short and not unreadable.
	flood := Local{Tools: Tools{FFmpeg: script(t, "head -c 2560 /dev/zero")}}
	_, err = flood.Frames(ctx, openFile(t, "video"), FramesRequest{Format: FormatGray, Start: 0, End: 1, Rate: 2, Width: 16, Height: 16},
		func([]byte) error { return nil })
	if !errors.Is(err, ErrTooLarge) {
		t.Fatalf("Frames() past the limit = %v", err)
	}
	// A frame of the wrong size is a failure.
	short := Local{Tools: Tools{FFmpeg: script(t, "head -c 100 /dev/zero")}}
	if _, err := short.Frames(ctx, openFile(t, "video"), FramesRequest{Format: FormatGray, Times: []float64{1}, Width: 16, Height: 16},
		func([]byte) error { return nil }); err == nil {
		t.Fatal("Frames() accepted a short gray frame")
	}
	// No frame even well before the instant: unreadable.
	empty := Local{Tools: Tools{FFmpeg: script(t, "true")}}
	if _, err := empty.Frames(ctx, openFile(t, "video"), FramesRequest{Format: FormatGray, Times: []float64{9}, Width: 16, Height: 16},
		func([]byte) error { return nil }); !errors.Is(err, ErrUnreadable) {
		t.Fatalf("Frames() with no frame = %v", err)
	}
	// An error from the caller stops the frames.
	stop := errors.New("enough")
	if _, err := local.Frames(ctx, openFile(t, "video"), FramesRequest{Format: FormatGray, Times: []float64{0, 2}, Width: 16, Height: 16},
		func([]byte) error { return stop }); !errors.Is(err, stop) {
		t.Fatalf("Frames() stopped by the caller = %v", err)
	}
}

func TestEditingRunsBelowPlaybackAndChecksItsLength(t *testing.T) {
	// The first command in the stand-in already runs at the intended nice.
	local := Local{Tools: Tools{FFmpeg: script(t, "awk '{print $19}' /proc/$$/stat")}}
	piece, err := local.Segment(context.Background(), openFile(t, "video"), nil, SegmentRequest{Frames: 30})
	if err != nil {
		t.Fatalf("Segment() error = %v", err)
	}
	data, err := io.ReadAll(piece)
	_ = piece.Close()
	if err != nil || strings.TrimSpace(string(data)) != strconv.Itoa(backgroundNice) {
		t.Fatalf("segment ran at nice %q, %v", data, err)
	}
	if priorityOf(context.Background(), OpSegment) != Background || priorityOf(context.Background(), OpFrames) != Background {
		t.Fatal("editing does not default to background slots")
	}
}

func TestEditingDeadlineReportsFailed(t *testing.T) {
	for _, op := range []string{OpFrames, OpSegment, OpAssemble} {
		t.Run(op, func(t *testing.T) {
			worker := Tools{FFmpeg: script(t, "exec sleep 30")}
			client := fakeWorker(t, func(conn *net.UnixConn) {
				ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
				defer cancel()
				_ = Serve(ctx, conn, worker)
			})
			ctx := context.Background()
			video := openFile(t, "video")
			var err error
			switch op {
			case OpFrames:
				_, err = client.Frames(ctx, video, FramesRequest{Format: FormatGray, Times: []float64{0}, Width: 16, Height: 16}, func([]byte) error { return nil })
			case OpSegment:
				_, err = client.Segment(ctx, video, nil, SegmentRequest{Frames: 30})
			case OpAssemble:
				_, err = client.Assemble(ctx, video, openFile(t, "song"), AssembleRequest{Frames: 30, Created: "2026-08-04T18:30:00Z"})
			}
			if !errors.Is(err, ErrFailed) || errors.Is(err, ErrUnreadable) {
				t.Fatalf("%s on worker deadline: %v", op, err)
			}
		})
	}
}

func TestBlurBatchFailures(t *testing.T) {
	for _, test := range []struct {
		name, blur string
		want       error
	}{
		{"worker failure", "cat >/dev/null; exit 1", ErrFailed},
		{"missing filter", "cat >/dev/null; echo \"No such filter: 'blurdetect'\" >&2; exit 1", ErrUnavailable},
		{"missing value", "cat >/dev/null", ErrFailed},
	} {
		t.Run(test.name, func(t *testing.T) {
			worker := script(t, "case \"$*\" in *blurdetect*) "+test.blur+";; *) printf jpeg;; esac")
			local := Local{Tools: Tools{FFmpeg: worker}}
			request := FramesRequest{Format: FormatJPEG, Times: []float64{0, 1}, Width: 64, Quality: 3, Blur: true}
			_, err := local.Frames(context.Background(), openFile(t, "video"), request, func([]byte) error { return nil })
			if !errors.Is(err, test.want) || errors.Is(err, ErrUnreadable) {
				t.Fatalf("Frames(blur) error = %v, want %v", err, test.want)
			}
		})
	}
}

func TestASegmentCutShortIsAnError(t *testing.T) {
	// A worker that announces more than it sends, as one that died sending.
	short := fakeWorker(t, func(conn *net.UnixConn) {
		var request Request
		file, err := readFrame(conn, &request)
		if err != nil {
			return
		}
		unixmsg.CloseFile(file)
		_ = writeFrame(conn, Response{OK: true, Size: 100}, nil)
		_, _ = conn.Write([]byte("only ten b"))
	})
	piece, err := short.Segment(context.Background(), openFile(t, "x"), nil, SegmentRequest{Frames: 30})
	if err != nil {
		t.Fatalf("Segment() error = %v", err)
	}
	data, err := io.ReadAll(piece)
	_ = piece.Close()
	if !errors.Is(err, ErrInterrupted) || len(data) != 10 {
		t.Fatalf("a segment cut short = %d bytes, %v", len(data), err)
	}
}

// realSample makes a test video with FFmpeg, or ends the test as a missing
// codec: skipped, or failed when the codecs are required (#864).
func realSample(t *testing.T, tools Tools, name, source string) *os.File {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	output, err := exec.Command(tools.FFmpeg, append([]string{"-hide_banner", "-v", "error"}, append(strings.Fields(source), path)...)...).CombinedOutput()
	if err != nil {
		codectest.Missing(t, "FFmpeg cannot make %s: %v %s", name, err, output)
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = file.Close() })
	return file
}

// cappedTools runs the worker's FFmpeg under a 3 GB address-space limit
// (ulimit -v of /bin/sh, so it needs no other program), so that a command
// that makes frames without end fails its test instead of filling the
// machine: on 2026-12-05 one took 26 GB of the shared development machine
// (#863).
func cappedTools(t *testing.T, tools Tools) Tools {
	t.Helper()
	tools.FFmpeg = script(t, "ulimit -v "+strconv.Itoa(ffmpegMemoryCap>>10)+" || exit 125\nexec '"+tools.FFmpeg+"' \"$@\"")
	return tools
}

// ffmpegMemoryCap is the address space the tests give FFmpeg.
const ffmpegMemoryCap = 3 << 30

func probeJSON(t *testing.T, tools Tools, path string, args ...string) map[string]any {
	t.Helper()
	output, err := exec.Command(tools.FFprobe, append(append([]string{"-v", "error", "-of", "json"}, args...), path)...).Output()
	if err != nil {
		t.Fatalf("ffprobe %s: %v", path, err)
	}
	var result map[string]any
	if err := json.Unmarshal(output, &result); err != nil {
		t.Fatal(err)
	}
	return result
}

// TestRealFFmpegFrames takes frames with FFmpeg when it is installed.
func TestRealFFmpegFrames(t *testing.T) {
	tools, ok := LocalTools()
	if !ok {
		codectest.Missing(t, "FFmpeg is not installed")
	}
	video := realSample(t, tools, "wide.mp4", "-f lavfi -i testsrc2=size=1280x720:rate=29.97:duration=4 -c:v libx264 -pix_fmt yuv420p")
	local := Local{Tools: cappedTools(t, tools)}
	ctx := context.Background()
	var jpegs [][]byte
	result, err := local.Frames(ctx, video, FramesRequest{Format: FormatJPEG, Times: []float64{0.5, 1.5, 3.99}, Width: 512, Quality: 3, Blur: true},
		func(frame []byte) error { jpegs = append(jpegs, frame); return nil })
	if err != nil || len(jpegs) != 3 || len(result.Blur) != 3 || len(result.Times) != 3 {
		t.Fatalf("Frames(jpeg) = %+v, %d frames, %v", result, len(jpegs), err)
	}
	for i, frame := range jpegs {
		if !bytes.HasPrefix(frame, []byte{0xff, 0xd8}) || result.Blur[i] == nil || *result.Blur[i] <= 0 {
			t.Fatalf("frame %d: %d bytes, blur %v", i, len(frame), result.Blur[i])
		}
	}
	// A black frame has no blur value: it is black, not an unreadable file.
	black := realSample(t, tools, "black.mp4", "-f lavfi -i color=black:size=1280x720:rate=30:duration=2 -c:v libx264 -pix_fmt yuv420p")
	result, err = local.Frames(ctx, black, FramesRequest{Format: FormatJPEG, Times: []float64{1}, Width: 512, Quality: 3, Blur: true},
		func([]byte) error { return nil })
	if err != nil || len(result.Blur) != 1 || result.Blur[0] != nil {
		t.Fatalf("Frames(black) = %+v, %v", result, err)
	}
	if trailer, _ := json.Marshal(result); !strings.Contains(string(trailer), `"blur":[null]`) {
		t.Fatalf("a black frame's blur is sent as %s", trailer)
	}
	// Past the last frame the worker steps back rather than fail.
	var late int
	result, err = local.Frames(ctx, video, FramesRequest{Format: FormatGray, Times: []float64{4.5}, Width: 64, Height: 36},
		func([]byte) error { late++; return nil })
	if err != nil || late != 1 || result.Times[0] >= 4.5 {
		t.Fatalf("Frames() after the end = %+v, %d, %v", result, late, err)
	}
	var grays int
	_, err = local.Frames(ctx, video, FramesRequest{Format: FormatGray, Start: 1, End: 2, Rate: 10, Width: 320, Height: 180},
		func(frame []byte) error {
			if len(frame) != 320*180 {
				t.Errorf("gray frame of %d bytes", len(frame))
			}
			grays++
			return nil
		})
	if err != nil || grays != 10 {
		t.Fatalf("Frames(gray range) = %d frames, %v", grays, err)
	}
	var parts int
	result, err = local.Frames(ctx, video, FramesRequest{Format: FormatJPEG, Start: 0, End: 4, Rate: 2, LongEdge: 256, Quality: 5, Blur: true},
		func(frame []byte) error {
			if !bytes.HasPrefix(frame, []byte{0xff, 0xd8}) || !bytes.HasSuffix(frame, []byte{0xff, 0xd9}) {
				t.Errorf("JPEG part of %d bytes", len(frame))
			}
			parts++
			return nil
		})
	if err != nil || parts != 8 || len(result.Blur) != 8 || len(result.Times) != 8 || result.Times[7] != 3.5 {
		t.Fatalf("Frames(jpeg range) = %d frames, %d blur values, %v", parts, len(result.Blur), err)
	}
}

// TestRealFFmpegRangesJoin takes ranges that follow one another, as the
// montage center's shake check does: one that ends where the next starts
// shares no frame with it, one that ends a step later shares that instant's
// frame, the same source frame in both, and together they give every
// instant once.
func TestRealFFmpegRangesJoin(t *testing.T) {
	tools, ok := LocalTools()
	if !ok {
		codectest.Missing(t, "FFmpeg is not installed")
	}
	// Every frame of testsrc2 differs from the one before it.
	video := realSample(t, tools, "moving.mp4", "-f lavfi -i testsrc2=size=640x360:rate=29.97:duration=7 -c:v libx264 -pix_fmt yuv420p")
	local := Local{Tools: cappedTools(t, tools)}
	take := func(video *os.File, request FramesRequest) ([][]byte, []float64) {
		t.Helper()
		var frames [][]byte
		request.Format, request.Width, request.Height = FormatGray, 64, 36
		result, err := local.Frames(context.Background(), video, request,
			func(frame []byte) error { frames = append(frames, frame); return nil })
		if err != nil || len(result.Times) != len(frames) {
			t.Fatalf("Frames(%+v) = %+v, %d frames, %v", request, result, len(frames), err)
		}
		return frames, result.Times
	}
	// The boundary, 2.98 s, comes just before a source frame (2.9696 and
	// 3.0030 s): at 30 a second no source frame lies within half a step after
	// it, and the range that starts there needs the frames before it.
	span := func(start, end, rate float64) FramesRequest { return FramesRequest{Start: start, End: end, Rate: rate} }
	for _, rate := range []float64{2, 10, 30} {
		step := 1 / rate
		whole, wholeTimes := take(video, span(0.48, 5.48, rate))
		if len(whole) != int(math.Round(5*rate)) {
			t.Fatalf("at %v a second, 0.48 to 5.48 gave %d frames", rate, len(whole))
		}
		// Ending where the next starts: every instant once, as one range.
		first, firstTimes := take(video, span(0.48, 2.98, rate))
		second, secondTimes := take(video, span(2.98, 5.48, rate))
		joined, joinedTimes := append(first, second...), append(firstTimes, secondTimes...)
		if !slices.Equal(joinedTimes, wholeTimes) {
			t.Fatalf("at %v a second, the joined instants %v differ from %v", rate, joinedTimes, wholeTimes)
		}
		for i := range whole {
			if !bytes.Equal(joined[i], whole[i]) {
				t.Fatalf("at %v a second, frame %d (%v s) differs between the joined ranges and one range", rate, i, wholeTimes[i])
			}
		}
		// Ending a step later: the instant where the next starts, twice,
		// the same frame.
		shared, sharedTimes := take(video, span(0.48, 2.98+step, rate))
		last := len(shared) - 1
		if len(shared) != len(first)+1 || sharedTimes[last] != secondTimes[0] || !bytes.Equal(shared[last], second[0]) {
			t.Fatalf("at %v a second, the shared instant %v and %v: same frame %t", rate, sharedTimes[last], secondTimes[0], bytes.Equal(shared[last], second[0]))
		}
		if bytes.Equal(first[len(first)-1], second[0]) {
			t.Fatalf("at %v a second, ranges that meet repeat a frame", rate)
		}
	}
	// Sampled at its own rate, a video gives frame k at Start + k/Rate: the
	// frame taken at that instant alone.
	steady := realSample(t, tools, "steady.mp4", "-f lavfi -i testsrc2=size=640x360:rate=10:duration=4 -c:v libx264 -pix_fmt yuv420p")
	ranged, rangedTimes := take(steady, span(1, 2, 10))
	alone, aloneTimes := take(steady, FramesRequest{Times: rangedTimes})
	if len(ranged) != 10 || !slices.Equal(aloneTimes, rangedTimes) {
		t.Fatalf("1 to 2 at 10 a second gave %d frames at %v", len(ranged), rangedTimes)
	}
	for i := range ranged {
		if !bytes.Equal(ranged[i], alone[i]) {
			t.Fatalf("the range's frame for %v s is not the frame at that instant", rangedTimes[i])
		}
	}
}

// TestRealFFmpegFilm renders segments, joins them byte by byte and adds a
// song, with FFmpeg when it is installed.
func TestRealFFmpegFilm(t *testing.T) {
	tools, ok := LocalTools()
	if !ok {
		codectest.Missing(t, "FFmpeg is not installed")
	}
	wide := realSample(t, tools, "wide.mp4", "-f lavfi -i testsrc2=size=1280x720:rate=29.97:duration=8 -c:v libx264 -pix_fmt yuv420p -g 60")
	tall := realSample(t, tools, "tall.mp4", "-f lavfi -i testsrc2=size=720x1280:rate=30:duration=5 -c:v libx264 -pix_fmt yuv420p")
	song := realSample(t, tools, "song.mp3", "-f lavfi -i sine=frequency=440:duration=30 -ac 2 -c:a libmp3lame")
	local := Local{Tools: cappedTools(t, tools)}
	ctx := context.Background()
	joined, err := os.Create(filepath.Join(t.TempDir(), "joined.ts"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = joined.Close() }()
	offset := 0
	for _, piece := range []struct {
		file    *os.File
		request SegmentRequest
	}{
		{wide, SegmentRequest{Start: 1, Frames: 75}},
		{tall, SegmentRequest{Start: 0.5, Frames: 90, Blurred: true}},
		{wide, SegmentRequest{Start: 6.5, Frames: 60, Slow: 2.5}},
		// Half a second of source left for a second and a half: the last
		// frame repeats.
		{tall, SegmentRequest{Start: 4.5, Frames: 45, FadeFrames: 15}},
	} {
		piece.request.Offset = offset
		body, err := local.Segment(ctx, piece.file, nil, piece.request)
		if err != nil {
			t.Fatalf("Segment(%+v) error = %v", piece.request, err)
		}
		if _, err := io.Copy(joined, body); err != nil {
			t.Fatal(err)
		}
		_ = body.Close()
		offset += piece.request.Frames
	}
	// The worker takes only read-only inputs, so the segments go to it
	// through a descriptor of their own.
	video, err := os.Open(joined.Name())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = video.Close() }()
	film, err := local.Assemble(ctx, video, song, AssembleRequest{SongStart: 3, Frames: offset, Created: "2026-08-04T18:30:00+08:00"})
	if err != nil {
		t.Fatalf("Assemble() error = %v", err)
	}
	path := filepath.Join(t.TempDir(), "film.mp4")
	data, err := io.ReadAll(film)
	_ = film.Close()
	if err != nil {
		t.Fatal(err)
	}
	for _, request := range []AssembleRequest{
		{SongStart: 3, Frames: offset + 30, Created: "2026-08-04T18:30:00Z"},
		{SongStart: 29, Frames: offset, Created: "2026-08-04T18:30:00Z"},
	} {
		body, err := local.Assemble(ctx, video, song, request)
		if body != nil {
			_ = body.Close()
		}
		if !errors.Is(err, ErrFailed) {
			t.Fatalf("Assemble(%+v) with incomplete input = %v, want ErrFailed", request, err)
		}
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	if moov, mdat := bytes.Index(data, []byte("moov")), bytes.Index(data, []byte("mdat")); moov < 0 || moov > mdat {
		t.Fatalf("the film's index is not first: moov %d, mdat %d", moov, mdat)
	}
	info := probeJSON(t, tools, path, "-count_frames", "-show_entries", "stream=codec_type,width,height,nb_read_frames,r_frame_rate:format=duration:format_tags=creation_time")
	format := info["format"].(map[string]any)
	duration, _ := strconv.ParseFloat(format["duration"].(string), 64)
	if want := float64(offset) / FilmRate; duration < want-0.1 || duration > want+0.1 {
		t.Errorf("film is %.3f s, want %.3f", duration, want)
	}
	if created := format["tags"].(map[string]any)["creation_time"]; created != "2026-08-04T10:30:00.000000Z" {
		t.Errorf("creation_time = %v", created)
	}
	var audio bool
	for _, entry := range info["streams"].([]any) {
		stream := entry.(map[string]any)
		switch stream["codec_type"] {
		case "video":
			if stream["width"] != float64(FilmWidth) || stream["height"] != float64(FilmHeight) || stream["r_frame_rate"] != "30/1" ||
				stream["nb_read_frames"] != strconv.Itoa(offset) {
				t.Errorf("video stream = %v, want %d frames", stream, offset)
			}
		case "audio":
			audio = true
		}
	}
	if !audio {
		t.Error("the film has no sound")
	}
	// The tall picture set on its blurred self has no black bars; the same
	// picture fitted on black has them. Frame 120 is in the blurred piece,
	// frame 240 in the fitted one.
	corner := func(second float64) byte {
		t.Helper()
		pixel, err := exec.Command(tools.FFmpeg, "-v", "error", "-i", path, "-ss", seconds(second), "-frames:v", "1",
			"-vf", "crop=40:40:0:0,format=gray,scale=1:1", "-f", "rawvideo", "-").Output()
		if err != nil || len(pixel) != 1 {
			t.Fatalf("corner at %.1f s: %v %v", second, pixel, err)
		}
		return pixel[0]
	}
	if blurredCorner, blackCorner := corner(4), corner(8); blurredCorner < 24 || blackCorner > 8 {
		t.Errorf("corners: blurred background %d, black bars %d", blurredCorner, blackCorner)
	}
	// The timestamps run on: every frame is 1/30 s after the one before,
	// across the joins.
	output, err := exec.Command(tools.FFprobe, "-v", "error", "-select_streams", "v", "-show_entries", "frame=pts_time", "-of", "csv=p=0", path).Output()
	if err != nil {
		t.Fatal(err)
	}
	previous := -1.0
	for i, line := range strings.Fields(string(output)) {
		at, _ := strconv.ParseFloat(strings.TrimSuffix(line, ","), 64)
		if i > 0 && (at-previous < 0.033 || at-previous > 0.0337) {
			t.Fatalf("frame %d at %.4f s follows %.4f s", i, at, previous)
		}
		previous = at
	}
}

// TestRealFFmpegTransitions renders each kind of transition with FFmpeg when
// it is installed: the segment has the frames asked for, starts on the
// video before, ends on its own, and is between them in the middle; a held
// first picture and a video before that runs out change nothing of that,
// nor does one before in other colours (HLG).
func TestRealFFmpegTransitions(t *testing.T) {
	tools, ok := LocalTools()
	if !ok {
		codectest.Missing(t, "FFmpeg is not installed")
	}
	dark := realSample(t, tools, "dark.mp4", "-f lavfi -i color=c=0x202020:size=1280x720:rate=30:duration=2 "+
		"-vf setparams=colorspace=bt2020nc:color_primaries=bt2020:color_trc=arib-std-b67 -c:v libx264 -pix_fmt yuv420p "+
		"-colorspace bt2020nc -color_primaries bt2020 -color_trc arib-std-b67")
	light := realSample(t, tools, "light.mp4", "-f lavfi -i color=c=0xa0a0a0:size=720x1280:rate=25:duration=4 "+
		"-vf setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709 -c:v libx264 -pix_fmt yuv420p "+
		"-colorspace bt709 -color_primaries bt709 -color_trc bt709")
	local := Local{Tools: cappedTools(t, tools)}
	for _, kind := range []string{TransitionDissolve, TransitionWipe, TransitionFlash} {
		request := SegmentRequest{Start: 1, Frames: 40, Cropped: true, Hold: 3, Offset: 60,
			Transition: &Transition{Kind: kind, Start: 1.8, Frames: 14, Slow: 1.5}}
		body, err := local.Segment(context.Background(), light, dark, request)
		if err != nil {
			t.Fatalf("%s: %v", kind, err)
		}
		path := filepath.Join(t.TempDir(), kind+".ts")
		data, err := io.ReadAll(body)
		_ = body.Close()
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, data, 0o600); err != nil {
			t.Fatal(err)
		}
		// Its colours are described as its own video's, not the one before's.
		info := probeJSON(t, tools, path, "-show_entries", "stream=color_space,color_transfer,color_primaries")
		stream := info["streams"].([]any)[0].(map[string]any)
		for _, field := range []string{"color_space", "color_transfer", "color_primaries"} {
			if stream[field] != "bt709" {
				t.Errorf("%s: %s = %v", kind, field, stream[field])
			}
		}
		// Each frame as two gray pixels: its left half and its right.
		pixels, err := exec.Command(tools.FFmpeg, "-v", "error", "-i", path, "-vf", "scale=2:1:flags=area,format=gray", "-f", "rawvideo", "-").Output()
		if err != nil || len(pixels) != 2*request.Frames {
			t.Fatalf("%s: %d pixels, %v", kind, len(pixels), err)
		}
		left := func(frame int) int { return int(pixels[2*frame]) }
		right := func(frame int) int { return int(pixels[2*frame+1]) }
		if left(0) > 60 || right(0) > 60 || left(14) < 130 || left(39) < 130 {
			t.Errorf("%s goes from %d to %d and %d", kind, left(0), left(14), left(39))
		}
		switch middle := left(7); kind {
		case TransitionDissolve:
			if middle < 70 || middle > 120 {
				t.Errorf("dissolve is %d in the middle", middle)
			}
		case TransitionWipe:
			if right(7) < left(7)+40 {
				t.Errorf("wipe is %d and %d in the middle", left(7), right(7))
			}
		case TransitionFlash:
			if middle < 180 {
				t.Errorf("flash is %d in the middle", middle)
			}
		}
	}
	// One video alone, or two without a transition, is refused.
	for _, bad := range []struct {
		before  *os.File
		request SegmentRequest
	}{
		{nil, SegmentRequest{Frames: 40, Transition: &Transition{Kind: TransitionDissolve, Frames: 14}}},
		{dark, SegmentRequest{Frames: 40}},
	} {
		if body, err := local.Segment(context.Background(), light, bad.before, bad.request); !errors.Is(err, ErrInvalid) {
			if body != nil {
				_ = body.Close()
			}
			t.Errorf("Segment(%+v) error = %v, want ErrInvalid", bad.request, err)
		}
	}
}

// TestRealFFmpegEndingFade renders a film's last shot with FFmpeg when it is
// installed, cut to and with each kind of transition: its last FadeFrames go
// evenly to black either way, and the frame before them is untouched. The
// film page's preview is held to the same (web/src/videocut/lib/transitions.test.ts).
func TestRealFFmpegEndingFade(t *testing.T) {
	tools, ok := LocalTools()
	if !ok {
		codectest.Missing(t, "FFmpeg is not installed")
	}
	dark := realSample(t, tools, "dark.mp4", "-f lavfi -i color=c=0x505050:size=1280x720:rate=30:duration=2 -c:v libx264 -pix_fmt yuv420p")
	light := realSample(t, tools, "light.mp4", "-f lavfi -i color=c=0xa0a0a0:size=1280x720:rate=30:duration=4 -c:v libx264 -pix_fmt yuv420p")
	local := Local{Tools: cappedTools(t, tools)}
	for _, kind := range []string{"", TransitionDissolve, TransitionWipe, TransitionFlash} {
		request := SegmentRequest{Start: 0.5, Frames: 75, FadeFrames: 30, Offset: 60}
		var before *os.File
		if kind != "" {
			before, request.Transition = dark, &Transition{Kind: kind, Start: 1, Frames: 14}
		}
		body, err := local.Segment(context.Background(), light, before, request)
		if err != nil {
			t.Fatalf("%q: %v", kind, err)
		}
		path := filepath.Join(t.TempDir(), "last.ts")
		data, err := io.ReadAll(body)
		_ = body.Close()
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, data, 0o600); err != nil {
			t.Fatal(err)
		}
		// One pixel a frame, as shown: scaled in the same filter, FFmpeg would
		// stretch the video's range twice and read 160 as 168.
		grays, err := exec.Command(tools.FFmpeg, "-v", "error", "-i", path, "-vf", "format=gray,crop=1:1:960:540", "-f", "rawvideo", "-").Output()
		if err != nil || len(grays) != request.Frames {
			t.Fatalf("%q: %d frames, %v", kind, len(grays), err)
		}
		for frame := 44; frame < 75; frame++ {
			want := 160 * min(1, float64(75-frame)/30)
			if got := float64(grays[frame]); got < want-4 || got > want+4 {
				t.Errorf("%q: frame %d is %v, want %.0f", kind, frame, got, want)
			}
		}
	}
}

// TestRealFFmpegPortraitFilm renders a portrait film with FFmpeg when it is
// installed: a wide picture cropped about its centre, fitted on black and
// on its blurred self, and a shot slowed far past 2.5 times.
func TestRealFFmpegPortraitFilm(t *testing.T) {
	tools, ok := LocalTools()
	if !ok {
		codectest.Missing(t, "FFmpeg is not installed")
	}
	// White in the middle 440 columns of 1280, black at the sides: cut about
	// the centre to 9:16 (the middle 405 columns) it is white edge to edge.
	stripe := realSample(t, tools, "stripe.mp4", "-f lavfi -i color=c=black:size=1280x720:rate=30:duration=3 -vf drawbox=x=420:y=0:w=440:h=720:color=white:t=fill -c:v libx264 -pix_fmt yuv420p")
	moving := realSample(t, tools, "moving.mp4", "-f lavfi -i testsrc2=size=1280x720:rate=30:duration=3 -c:v libx264 -pix_fmt yuv420p")
	song := realSample(t, tools, "song.mp3", "-f lavfi -i sine=frequency=440:duration=30 -ac 2 -c:a libmp3lame")
	local := Local{Tools: cappedTools(t, tools)}
	ctx := context.Background()
	joined, err := os.Create(filepath.Join(t.TempDir(), "joined.ts"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = joined.Close() }()
	offset := 0
	for _, piece := range []struct {
		file    *os.File
		request SegmentRequest
	}{
		{stripe, SegmentRequest{Start: 0.5, Frames: 30, Portrait: true, Cropped: true}}, // frames 0–29
		{stripe, SegmentRequest{Start: 0.5, Frames: 30, Portrait: true}},                // 30–59
		{stripe, SegmentRequest{Start: 0.5, Frames: 30, Portrait: true, Blurred: true}}, // 60–89
		// Ten times slower: 90 frames read 0.3 s of source, nine frames of it.
		{moving, SegmentRequest{Start: 1, Frames: 90, Portrait: true, Cropped: true, Slow: 10}}, // 90–179
		// Past stillSlow: the first frame throughout.
		{moving, SegmentRequest{Start: 1, Frames: 30, Portrait: true, Cropped: true, Slow: 1e9}}, // 180–209
	} {
		piece.request.Offset = offset
		body, err := local.Segment(ctx, piece.file, nil, piece.request)
		if err != nil {
			t.Fatalf("Segment(%+v) error = %v", piece.request, err)
		}
		if _, err := io.Copy(joined, body); err != nil {
			t.Fatal(err)
		}
		_ = body.Close()
		offset += piece.request.Frames
	}
	// Read-only, as the worker takes its inputs (ADR 0017).
	video, err := os.Open(joined.Name())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = video.Close() }()
	film, err := local.Assemble(ctx, video, song, AssembleRequest{Frames: offset, Created: "2026-08-04T18:30:00+08:00"})
	if err != nil {
		t.Fatalf("Assemble() error = %v", err)
	}
	data, err := io.ReadAll(film)
	_ = film.Close()
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "film.mp4")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	info := probeJSON(t, tools, path, "-count_frames", "-show_entries", "stream=codec_type,width,height,nb_read_frames,r_frame_rate")
	for _, entry := range info["streams"].([]any) {
		if stream := entry.(map[string]any); stream["codec_type"] == "video" &&
			(stream["width"] != float64(FilmHeight) || stream["height"] != float64(FilmWidth) || stream["r_frame_rate"] != "30/1" || stream["nb_read_frames"] != strconv.Itoa(offset)) {
			t.Errorf("video stream = %v, want 1080×1920 and %d frames", stream, offset)
		}
	}
	// frame is frame n of the film, cut to the region and shrunk to 16×16
	// gray pixels.
	frame := func(n int, region string) []byte {
		t.Helper()
		pixels, err := exec.Command(tools.FFmpeg, "-v", "error", "-i", path, "-vf", "select=eq(n\\,"+strconv.Itoa(n)+"),crop="+region+",format=gray,scale=16:16",
			"-frames:v", "1", "-f", "rawvideo", "-").Output()
		if err != nil || len(pixels) != 256 {
			t.Fatalf("frame %d (%s): %d bytes, %v", n, region, len(pixels), err)
		}
		return pixels
	}
	brightness := func(pixels []byte) int {
		total := 0
		for _, pixel := range pixels {
			total += int(pixel)
		}
		return total / len(pixels)
	}
	// Cropped about the centre: white in every corner. Fitted: black bars
	// above and below. Blurred: neither black bars nor the white stripe's
	// full brightness above it.
	for _, corner := range []string{"40:40:0:0", "40:40:iw-40:0", "40:40:0:ih-40", "40:40:iw-40:ih-40"} {
		if value := brightness(frame(15, corner)); value < 200 {
			t.Errorf("cropped frame's corner %s is %d, want white", corner, value)
		}
	}
	if top, middle := brightness(frame(45, "1080:200:0:0")), brightness(frame(45, "200:200:440:860")); top > 8 || middle < 200 {
		t.Errorf("fitted frame: top %d, middle %d; want black bars around white", top, middle)
	}
	if top := brightness(frame(75, "1080:200:0:0")); top < 24 {
		t.Errorf("blurred frame's top is %d, want the blurred picture rather than black", top)
	}
	// Slowed ten times the picture still moves: a source frame every ten
	// frames of the film, no freeze. Past stillSlow it shows one frame, as
	// near as the encoder keeps it.
	difference := func(a, b int) int {
		first, second := frame(a, "iw:ih:0:0"), frame(b, "iw:ih:0:0")
		most := 0
		for i := range first {
			most = max(most, int(first[i])-int(second[i]), int(second[i])-int(first[i]))
		}
		return most
	}
	if moved := difference(90, 179); moved < 32 {
		t.Errorf("the shot slowed ten times barely changes: %d", moved)
	}
	if moved := difference(180, 209); moved > 8 {
		t.Errorf("the shot slowed past stillSlow changes by %d", moved)
	}
}

// TestRealFFmpegSparseSourcesSlowed renders sources with no frame in the
// little of them a segment reads: one frame a second, a phone recording that
// sends no frames while the screen stands still, and a video whose picture
// ends before its sound or begins after it. Every segment has all its
// frames, the source frame shown at Start held until the next one, also when
// Start lies after the source's last frame (#863), slowed or not. A frame
// less than half a film frame after Start counts as shown at Start, so a
// shot slowed from a cut starts on the new shot.
func TestRealFFmpegSparseSourcesSlowed(t *testing.T) {
	tools, ok := LocalTools()
	if !ok {
		codectest.Missing(t, "FFmpeg is not installed")
	}
	// Frames at 0 to 5 s; the container lasts 6 s.
	sparse := realSample(t, tools, "sparse.mp4", "-f lavfi -i testsrc2=size=640x360:rate=1:duration=6 -c:v libx264 -pix_fmt yuv420p")
	// No frames from 1 s to 5 s.
	still := realSample(t, tools, "still.mp4", "-f lavfi -i testsrc2=size=640x360:rate=30:duration=7 -vf select=not(between(t\\,1\\,4.99)) -fps_mode vfr -c:v libx264 -pix_fmt yuv420p")
	// Pictures for 2 s, sound and so the container for 7 s.
	short := realSample(t, tools, "short.mp4", "-f lavfi -i testsrc2=size=640x360:rate=30:duration=2 -f lavfi -i sine=duration=7 -c:v libx264 -pix_fmt yuv420p -c:a aac")
	// A cut at frame 60 of 29.97 a second, 2.002002 s: black before it,
	// white from it.
	cut := realSample(t, tools, "cut.mp4", "-f lavfi -i color=black:size=640x360:rate=30000/1001:duration=4 -vf drawbox=color=white:t=fill:enable=gte(n\\,60) -c:v libx264 -pix_fmt yuv420p -g 300")
	// Sound from 0 s, pictures from 0.3 s: encoded, then moved when copied.
	pictures := realSample(t, tools, "pictures.mp4", "-f lavfi -i testsrc2=size=640x360:rate=30:duration=3 -c:v libx264 -pix_fmt yuv420p")
	sound := realSample(t, tools, "sound.m4a", "-f lavfi -i sine=duration=3.3 -c:a aac")
	late := realSample(t, tools, "late.mp4", "-i "+sound.Name()+" -itsoffset 0.3 -i "+pictures.Name()+" -map 1:v -map 0:a -c copy")
	local := Local{Tools: cappedTools(t, tools)}
	// shrunk is the picture at at seconds of a video, shrunk to 16×16 gray
	// pixels.
	shrunk := func(t *testing.T, path string, at float64) []byte {
		t.Helper()
		pixels, err := exec.Command(tools.FFmpeg, "-v", "error", "-ss", seconds(at), "-i", path, "-vf", "format=gray,scale=16:16",
			"-frames:v", "1", "-f", "rawvideo", "-").Output()
		if err != nil || len(pixels) != 256 {
			t.Fatalf("picture of %s at %v s: %d bytes, %v", path, at, len(pixels), err)
		}
		return pixels
	}
	distance := func(a, b []byte) int {
		total := 0
		for i := range a {
			total += max(int(a[i])-int(b[i]), int(b[i])-int(a[i]))
		}
		return total
	}
	for _, test := range []struct {
		name    string
		file    *os.File
		request SegmentRequest
		// shown is the source frame the segment starts with, other a
		// neighbouring one; both 0 where the picture is not compared.
		shown, other float64
	}{
		// 2.5 s lies halfway between the frames at 2 s and 3 s; the one at
		// 2 s is shown then.
		{"one a second, 100 times slower", sparse, SegmentRequest{Start: 2.5, Frames: 30, Slow: 100}, 2, 3},
		{"one a second, past stillSlow", sparse, SegmentRequest{Start: 2.5, Frames: 30, Slow: 1e9, Portrait: true, Cropped: true}, 0, 0},
		{"standing still, 100 times slower", still, SegmentRequest{Start: 3, Frames: 30, Slow: 100}, 0, 0},
		// After the last frame, at 5 s, within the container's 6 s.
		{"after the last frame", sparse, SegmentRequest{Start: 5.5, Frames: 15}, 5, 4},
		{"after the last frame, 100 times slower", sparse, SegmentRequest{Start: 5.5, Frames: 30, Slow: 100}, 5, 4},
		{"after the last frame, past stillSlow", sparse, SegmentRequest{Start: 5.9, Frames: 30, Slow: 1e9, Turned: true}, 0, 0},
		{"after the pictures end, before the sound does", short, SegmentRequest{Start: 4, Frames: 60, FadeFrames: 15, Offset: 30}, 0, 0},
		{"after the pictures end, past stillSlow", short, SegmentRequest{Start: 4, Frames: 30, Slow: 1e9, Blurred: true}, 0, 0},
		// A card starts on a cut, in whole milliseconds: 1 ms before the
		// first frame of the new shot, which the segment starts with
		// however slow (#863 review).
		{"1 ms before a cut, 100 times slower", cut, SegmentRequest{Start: 2.001, Frames: 30, Slow: 100}, 2.1, 1.9},
		{"1 ms before a cut, past stillSlow", cut, SegmentRequest{Start: 2.001, Frames: 30, Slow: 1e9}, 2.1, 1.9},
		// No frame before Start: the first one after it.
		{"before the pictures begin, past stillSlow", late, SegmentRequest{Frames: 30, Slow: 1e9}, 0, 0},
		{"while the pictures have not begun, past stillSlow", late, SegmentRequest{Start: 0.1, Frames: 30, Slow: 1e9}, 0, 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			body, err := local.Segment(context.Background(), test.file, nil, test.request)
			if err != nil {
				t.Fatalf("Segment(%+v) error = %v", test.request, err)
			}
			data, err := io.ReadAll(body)
			_ = body.Close()
			if err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(t.TempDir(), "segment.ts")
			if err := os.WriteFile(path, data, 0o600); err != nil {
				t.Fatal(err)
			}
			info := probeJSON(t, tools, path, "-count_frames", "-show_entries", "stream=nb_read_frames")
			if streams := info["streams"].([]any); len(streams) != 1 || streams[0].(map[string]any)["nb_read_frames"] != strconv.Itoa(test.request.Frames) {
				t.Errorf("segment streams = %v, want %d frames", streams, test.request.Frames)
			}
			if test.shown == test.other {
				return
			}
			first := shrunk(t, path, 0)
			if shown, other := distance(first, shrunk(t, test.file.Name(), test.shown)), distance(first, shrunk(t, test.file.Name(), test.other)); shown >= other {
				t.Errorf("the segment starts %d from the frame at %v s and %d from the one at %v s; want it nearer the first", shown, test.shown, other, test.other)
			}
		})
	}
}

// TestRealFFmpegSlowingTakesNoMoreMemory renders the same 1080p shot at its
// own speed and slowed as far as the command goes (stillSlow), with the
// worker's segment command, and compares FFmpeg's peak memory. Slowed, fps
// repeats each source frame for thousands of film frames; before #863 some
// orders of the filters made them all at once and FFmpeg took the whole
// shared machine's memory (2026-12-05). The slowed render may take at most
// half as much again plus 100 MB. FFmpeg runs under cappedTools' limit, so
// a regression fails here rather than filling the machine.
func TestRealFFmpegSlowingTakesNoMoreMemory(t *testing.T) {
	tools, ok := LocalTools()
	if !ok {
		codectest.Missing(t, "FFmpeg is not installed")
	}
	source := realSample(t, tools, "full-hd.mp4", "-f lavfi -i testsrc2=size=1920x1080:rate=30:duration=5 -c:v libx264 -preset ultrafast -pix_fmt yuv420p")
	capped := cappedTools(t, tools)
	peak := func(slow float64) int64 {
		t.Helper()
		// The shell execs FFmpeg in the same process, whose peak this is.
		program, args := capped.segmentCommand(SegmentRequest{Start: 1, Frames: 90, Slow: slow, Blurred: true})
		command := exec.Command(program, args...)
		if _, err := source.Seek(0, io.SeekStart); err != nil {
			t.Fatal(err)
		}
		var stderr bytes.Buffer
		command.Stdin, command.Stdout, command.Stderr = source, io.Discard, &stderr
		if err := command.Run(); err != nil {
			t.Fatalf("segment slowed %v: %v %s", slow, err, stderr.Bytes())
		}
		usage, ok := command.ProcessState.SysUsage().(*syscall.Rusage)
		if !ok {
			t.Fatal("no resource usage for FFmpeg")
		}
		return usage.Maxrss // KiB on Linux
	}
	own, slowed := peak(1), peak(stillSlow)
	if slowed > own*3/2+100<<10 {
		t.Errorf("slowed %v times FFmpeg peaked at %d KiB, at its own speed %d KiB", stillSlow, slowed, own)
	}
	t.Logf("peak memory: %d KiB at its own speed, %d KiB slowed %v times", own, slowed, float64(stillSlow))
}

// TestRealFFmpegSamples checks that the raw samples are those music analysis
// reads: mono 22,050 Hz as the music probe (P2) decoded them for beat_this,
// and stereo 44.1 kHz for allin1, both FFmpeg's own float output.
func TestRealFFmpegSamples(t *testing.T) {
	tools, ok := LocalTools()
	if !ok {
		codectest.Missing(t, "FFmpeg is not installed")
	}
	song := realSample(t, tools, "song.flac", "-f lavfi -i sine=frequency=440:duration=3:sample_rate=48000 -f lavfi -i sine=frequency=660:duration=3:sample_rate=48000 -filter_complex [0][1]amerge=inputs=2 -c:a flac")
	for _, request := range []AudioRequest{
		{SampleRate: 22050, Bits: 32, PCM: true, Channels: 1},
		{SampleRate: 44100, Bits: 32, PCM: true, Channels: 2},
	} {
		samples, err := (Local{Tools: tools}).Audio(context.Background(), song, request)
		if err != nil {
			t.Fatalf("Audio(%+v) error = %v", request, err)
		}
		got, err := io.ReadAll(samples)
		_ = samples.Close()
		if err != nil {
			t.Fatal(err)
		}
		// The probe's command (ai/eval/montage_music.py, decode).
		want, err := exec.Command(tools.FFmpeg, "-v", "error", "-i", song.Name(), "-ac", strconv.Itoa(request.Channels),
			"-ar", strconv.Itoa(request.SampleRate), "-f", "f32le", "-").Output()
		if err != nil {
			t.Fatal(err)
		}
		if least := 3*request.SampleRate*request.Channels*4 - 4096; len(got) < least || !bytes.Equal(got, want) {
			t.Fatalf("PCM samples %+v: %d bytes, the analysis command gives %d (equal %v)", request, len(got), len(want), bytes.Equal(got, want))
		}
	}
}
