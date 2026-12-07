package ffmpegworker

import (
	"bytes"
	"context"
	"errors"
	"io"
	"math"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/unixmsg"
	"golang.org/x/sys/unix"
)

func TestProxyCommandIsFixed(t *testing.T) {
	tools := Tools{FFmpeg: "/usr/bin/ffmpeg", FFprobe: "/usr/bin/ffprobe"}
	program, args := tools.proxyCommand()
	joined := strings.Join(args, " ")
	if program != tools.FFmpeg {
		t.Fatalf("proxy runs %s", program)
	}
	for _, want := range []string{
		"-filter_threads 4 -threads 4 -i fd: -map 0:V:0 -an -sn -dn -map_metadata -1 -map_chapters -1",
		"-vf scale='if(lte(iw,ih),trunc(min(720,iw)/2)*2,-2)':'if(lte(iw,ih),-2,trunc(min(720,ih)/2)*2)'",
		"-c:v libx264 -preset veryfast -crf 23 -maxrate 4M -bufsize 8M -force_key_frames expr:gte(t,n_forced) -pix_fmt yuv420p -threads 4",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("proxy command lacks %q: %s", want, joined)
		}
	}
	if !strings.HasSuffix(joined, "-movflags frag_keyframe+empty_moov+default_base_moof -f mp4 pipe:1") {
		t.Errorf("proxy command does not write fragmented MP4 to standard output: %s", joined)
	}
	// Nothing turns the picture by hand or switches autorotation off:
	// FFmpeg turns it upright by the display matrix before the filter.
	// Keyframes come by time, not by a count of frames.
	for _, refused := range []string{"0:v:0", "-noautorotate", "transpose", "hflip", "/proc/self/fd", "-g "} {
		if strings.Contains(joined, refused) {
			t.Errorf("proxy command has %q: %s", refused, joined)
		}
	}
	program, args = tools.proxyProbeCommand()
	if joined := strings.Join(args, " "); program != tools.FFprobe || !strings.Contains(joined, "-select_streams V:0 -show_entries format=duration:stream=duration") ||
		!strings.HasSuffix(joined, "-i fd:") {
		t.Errorf("proxy probe = %s %s", program, joined)
	}
	for _, test := range []struct {
		duration float64
		want     time.Duration
	}{
		{0.5, 62 * time.Second},
		{90, 7 * time.Minute},
		{2 * 3600, time.Minute + 8*time.Hour},
		{math.MaxFloat64, time.Minute + 4*time.Duration(proxyLongest)*time.Second},
	} {
		if got := proxyTimeout(test.duration); got != test.want {
			t.Errorf("proxyTimeout(%v) = %v, want %v", test.duration, got, test.want)
		}
	}
	// The size limit is the media center's: 3 s at 4 Mbit/s, an 8 Mbit
	// buffer, half again, and 1 MiB.
	if got, want := proxyLimit(3), int64((3*4e6+8e6)/8*1.5)+1<<20; got != want || got != 4_798_576 {
		t.Errorf("proxyLimit(3) = %d, want %d", got, want)
	}
	if priorityOf(context.Background(), OpProxy) != Background {
		t.Error("a proxy does not default to a background slot")
	}
}

// proxyTools are stand-ins: ffprobe prints probe, FFmpeg runs ffmpeg.
func proxyTools(t *testing.T, probe, ffmpeg string) Tools {
	t.Helper()
	return Tools{FFprobe: script(t, "cat >/dev/null; "+probe), FFmpeg: script(t, ffmpeg)}
}

const probeTenSeconds = `printf '{"streams":[{"duration":"9.900000"}],"format":{"duration":"10.000000"}}'`

func readProxy(t *testing.T, proxying Proxying, file *os.File) (*ProxyStream, []byte, error) {
	t.Helper()
	stream, err := proxying.Proxy(context.Background(), file)
	if err != nil {
		return nil, nil, err
	}
	defer func() { _ = stream.Close() }()
	data, err := io.ReadAll(stream)
	return stream, data, err
}

func TestProxyRequestsHaveNoSettings(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "ran")
	local := Local{Tools: Tools{FFprobe: script(t, "touch "+marker+"; cat"), FFmpeg: script(t, "touch "+marker+"; cat")}}
	input := openFile(t, "video")
	for _, message := range []map[string]any{
		{"crf": 0}, {"height": 2160}, {"filter": "movie=/etc/passwd"}, {"path": "/srv/a-nas/data"}, {"args": []string{"-i", "/etc/shadow"}},
	} {
		if err := raw(t, local, OpProxy, message, input); !errors.Is(err, ErrInvalid) {
			t.Errorf("proxy %v = %v", message, err)
		}
	}
	if err := raw(t, local, OpProxy, map[string]any{}, input, openFile(t, "output")); !errors.Is(err, ErrInvalid) {
		t.Errorf("proxy with two descriptors = %v", err)
	}
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a decoder ran for a refused request")
	}
}

func TestAProxyArrivesWithTheSourceLength(t *testing.T) {
	// 600 KiB arrive in three messages; the stand-in also reports its nice
	// value, which FFmpeg's first thread already has.
	ffmpeg := "awk '{printf \"nice=%s;\", $19}' /proc/$$/stat; head -c 614400 /dev/zero"
	local := Local{Tools: proxyTools(t, probeTenSeconds, ffmpeg)}
	stream, data, err := readProxy(t, local, openFile(t, "video"))
	if err != nil {
		t.Fatalf("Proxy() = %v", err)
	}
	if stream.Duration != 10 {
		t.Errorf("Duration = %v, want the container's 10 s", stream.Duration)
	}
	prefix := "nice=" + strconv.Itoa(backgroundNice) + ";"
	if !bytes.HasPrefix(data, []byte(prefix)) || len(data) != len(prefix)+614400 {
		t.Fatalf("proxy = %d bytes starting %q", len(data), data[:min(len(data), 16)])
	}
	// Reading on after the end stays at the end.
	if n, err := stream.Read(make([]byte, 1)); n != 0 || !errors.Is(err, io.EOF) {
		t.Fatalf("Read() after the end = %d, %v", n, err)
	}
	// A container without a length takes the video stream's.
	local = Local{Tools: proxyTools(t, `printf '{"streams":[{"duration":"4.5"}],"format":{"duration":"N/A"}}'`, "printf x")}
	if stream, _, err := readProxy(t, local, openFile(t, "video")); err != nil || stream.Duration != 4.5 {
		t.Fatalf("Proxy() without a container length = %+v, %v", stream, err)
	}
}

func TestAProxyNeedsALengthAndAPicture(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "encoded")
	for name, probe := range map[string]string{
		"no length":       `printf '{"streams":[{}],"format":{}}'`,
		"zero length":     `printf '{"streams":[{"duration":"0"}],"format":{"duration":"0.000000"}}'`,
		"not a number":    `printf '{"streams":[{"duration":"nan"}],"format":{"duration":"inf"}}'`,
		"no video":        `printf '{"streams":[],"format":{"duration":"10.0"}}'`,
		"ffprobe fails":   `echo 'fd:: Invalid data found when processing input' >&2; exit 1`,
		"ffprobe garbage": `printf 'not json'`,
	} {
		t.Run(name, func(t *testing.T) {
			local := Local{Tools: proxyTools(t, probe, "touch "+marker+"; printf x")}
			if _, _, err := readProxy(t, local, openFile(t, "video")); !errors.Is(err, ErrUnreadable) {
				t.Fatalf("Proxy() = %v, want unreadable", err)
			}
		})
	}
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("FFmpeg ran without a length")
	}
}

// ffprobe stopped by a signal, as by the kernel for memory, says nothing of
// the source: worth trying again, so not unreadable, and FFmpeg never starts.
func TestAProxyProbeKilledIsWorthTryingAgain(t *testing.T) {
	marker := filepath.Join(t.TempDir(), "encoded")
	local := Local{Tools: proxyTools(t, "kill -9 $$", "touch "+marker+"; printf x")}
	if _, _, err := readProxy(t, local, openFile(t, "video")); !errors.Is(err, ErrFailed) || errors.Is(err, ErrUnreadable) {
		t.Fatalf("Proxy() with ffprobe killed = %v, want failed", err)
	}
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("FFmpeg ran without a length")
	}
}

func TestAProxyThatDoesNotFinishIsAnError(t *testing.T) {
	for _, test := range []struct {
		name, ffmpeg string
		want         error
		retry        bool
	}{
		// FFmpeg gives up part way: what came is not the proxy.
		{"FFmpeg fails part way", "head -c 300000 /dev/zero; echo 'Error while decoding' >&2; exit 1", ErrUnreadable, false},
		{"no output", "true", ErrUnreadable, false},
		// Stopped by a signal, as by the kernel for memory: worth trying
		// again, so not unreadable.
		{"FFmpeg killed part way", "head -c 300000 /dev/zero; kill -9 $$", ErrFailed, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			local := Local{Tools: proxyTools(t, probeTenSeconds, test.ffmpeg)}
			_, _, err := readProxy(t, local, openFile(t, "video"))
			if !errors.Is(err, test.want) || test.retry && errors.Is(err, ErrUnreadable) {
				t.Fatalf("Proxy() = %v, want %v", err, test.want)
			}
		})
	}
}

func TestAProxyPastItsSizeLimitStopsFFmpeg(t *testing.T) {
	// Half a second: 2,923,576 bytes at most.
	const halfSecond = `printf '{"streams":[{"duration":"0.5"}],"format":{"duration":"0.500000"}}'`
	limit := proxyLimit(0.5)
	exactly := Local{Tools: proxyTools(t, halfSecond, "head -c "+strconv.FormatInt(limit, 10)+" /dev/zero")}
	if _, data, err := readProxy(t, exactly, openFile(t, "video")); err != nil || int64(len(data)) != limit {
		t.Fatalf("a proxy at the limit = %d bytes, %v", len(data), err)
	}
	marker := filepath.Join(t.TempDir(), "went on")
	over := Local{Tools: proxyTools(t, halfSecond, "head -c "+strconv.FormatInt(limit+1, 10)+" /dev/zero; sleep 2; touch "+marker)}
	_, data, err := readProxy(t, over, openFile(t, "video"))
	if !errors.Is(err, ErrTooLarge) || int64(len(data)) > limit {
		t.Fatalf("a proxy past the limit = %d bytes, %v", len(data), err)
	}
	time.Sleep(2500 * time.Millisecond)
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("FFmpeg ran on past the limit")
	}
}

// A slow ffprobe outlasts the 30 seconds Serve gives the request to arrive,
// write deadline included; its failure must still reach the caller.
func TestAProxyProbeFailureArrivesAfterTheRequestDeadline(t *testing.T) {
	pair, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	conns := make([]*net.UnixConn, 2)
	for i, descriptor := range pair {
		file := os.NewFile(uintptr(descriptor), "pair")
		conn, err := net.FileConn(file)
		_ = file.Close()
		if err != nil {
			t.Fatal(err)
		}
		conns[i] = conn.(*net.UnixConn)
		t.Cleanup(func() { _ = conns[i].Close() })
	}
	// As Serve leaves it once the 30 seconds have passed.
	_ = conns[1].SetWriteDeadline(time.Now().Add(-time.Second))
	tools := proxyTools(t, "echo 'fd:: Invalid data found when processing input' >&2; exit 1", "printf x")
	go func() { _ = serveProxy(context.Background(), conns[1], tools, openFile(t, "video")) }()
	var response Response
	if _, err := readFrame(conns[0], &response); err != nil || response.Code != CodeUnreadable {
		t.Fatalf("response = %+v, %v; want %s", response, err, CodeUnreadable)
	}
}

func TestAProxyPastItsTimeLimitStopsFFmpeg(t *testing.T) {
	// The limit is the grace and four times the length ffprobe read: here
	// 0.2 s and 4 × 0.05 s.
	grace := proxyGrace
	proxyGrace = 200 * time.Millisecond
	t.Cleanup(func() { proxyGrace = grace })
	const probeShort = `printf '{"streams":[{"duration":"0.05"}],"format":{"duration":"0.050000"}}'`
	started := filepath.Join(t.TempDir(), "started")
	local := Local{Tools: proxyTools(t, probeShort, "touch "+started+"; printf start; exec sleep 30")}
	start := time.Now()
	_, data, err := readProxy(t, local, openFile(t, "video"))
	elapsed := time.Since(start)
	if !errors.Is(err, ErrFailed) || errors.Is(err, ErrUnreadable) || len(data) != 0 {
		t.Fatalf("Proxy() past the deadline = %q, %v", data, err)
	}
	if _, err := os.Stat(started); err != nil {
		t.Fatalf("FFmpeg never started, so the work deadline was not what ended it: %v", err)
	}
	if elapsed < proxyTimeout(0.05) || elapsed > 10*time.Second {
		t.Fatalf("the proxy ended after %v, want the %v limit", elapsed, proxyTimeout(0.05))
	}
}

// proxyWorker answers a proxy request with the length and then runs
// rest, as a worker that stops or misreports would.
func proxyWorker(t *testing.T, rest func(conn *net.UnixConn)) Client {
	return fakeWorker(t, func(conn *net.UnixConn) {
		var request proxyWire
		file, err := readFrame(conn, &request)
		if err != nil {
			return
		}
		unixmsg.CloseFile(file)
		_ = writeFrame(conn, Response{Accepted: true}, nil)
		_ = writeFrame(conn, Response{OK: true, Duration: 3}, nil)
		rest(conn)
	})
}

func TestAProxyCutShortIsAnError(t *testing.T) {
	piece := bytes.Repeat([]byte("m"), 1000)
	for _, test := range []struct {
		name string
		rest func(*net.UnixConn)
		want error
	}{
		{"lost before the end", func(conn *net.UnixConn) { _ = unixmsg.WriteBody(conn, piece, nil) }, ErrInterrupted},
		{"lost before the trailer", func(conn *net.UnixConn) {
			_ = unixmsg.WriteBody(conn, piece, nil)
			_ = unixmsg.WriteBody(conn, nil, nil)
		}, ErrInterrupted},
		{"lost inside a message", func(conn *net.UnixConn) {
			_ = unixmsg.WriteBody(conn, piece, nil)
			_, _ = conn.Write([]byte{0, 0, 4, 0, 'm', 'm'})
		}, ErrInterrupted},
		{"fewer bytes than the trailer says", func(conn *net.UnixConn) {
			_ = unixmsg.WriteBody(conn, piece, nil)
			_ = unixmsg.WriteBody(conn, nil, nil)
			_ = writeFrame(conn, proxyTrailer{OK: true, Bytes: 2000}, nil)
		}, ErrInterrupted},
		{"the trailer says it failed", func(conn *net.UnixConn) {
			_ = unixmsg.WriteBody(conn, piece, nil)
			_ = unixmsg.WriteBody(conn, nil, nil)
			_ = writeFrame(conn, proxyTrailer{Code: CodeFailed, Message: "timed out", Bytes: 1000}, nil)
		}, ErrFailed},
		{"a message over the limit", func(conn *net.UnixConn) {
			_ = unixmsg.WriteBody(conn, make([]byte, proxyChunk+1), nil)
		}, ErrInterrupted},
	} {
		t.Run(test.name, func(t *testing.T) {
			_, _, err := readProxy(t, proxyWorker(t, test.rest), openFile(t, "video"))
			if !errors.Is(err, test.want) {
				t.Fatalf("Proxy() = %v, want %v", err, test.want)
			}
		})
	}
	// The same worker with an honest trailer finishes.
	whole := proxyWorker(t, func(conn *net.UnixConn) {
		_ = unixmsg.WriteBody(conn, piece, nil)
		_ = unixmsg.WriteBody(conn, nil, nil)
		_ = writeFrame(conn, proxyTrailer{OK: true, Bytes: 1000}, nil)
	})
	if stream, data, err := readProxy(t, whole, openFile(t, "video")); err != nil || len(data) != 1000 || stream.Duration != 3 {
		t.Fatalf("Proxy() = %d bytes, %v", len(data), err)
	}
	// A worker that reports no length is refused before anything is read.
	lengthless := fakeWorker(t, func(conn *net.UnixConn) {
		var request proxyWire
		if file, err := readFrame(conn, &request); err == nil {
			unixmsg.CloseFile(file)
		}
		_ = writeFrame(conn, Response{Accepted: true}, nil)
		_ = writeFrame(conn, Response{OK: true}, nil)
	})
	if _, err := lengthless.Proxy(context.Background(), openFile(t, "video")); !errors.Is(err, ErrFailed) {
		t.Fatalf("Proxy() without a length = %v", err)
	}
}

// proxySpec is what ffprobe says about a proxy.
type proxySpec struct {
	codec, pixels, profile string
	width, height, frames  int
	keyframes              []float64
	rotated, audio         bool
	duration, start        float64
}

func inspectProxy(t *testing.T, tools Tools, path string) proxySpec {
	t.Helper()
	info := probeJSON(t, tools, path, "-count_frames", "-show_streams", "-show_format")
	var spec proxySpec
	for _, raw := range info["streams"].([]any) {
		stream := raw.(map[string]any)
		switch stream["codec_type"] {
		case "audio", "subtitle", "data":
			spec.audio = true
		case "video":
			spec.codec, _ = stream["codec_name"].(string)
			spec.pixels, _ = stream["pix_fmt"].(string)
			spec.profile, _ = stream["profile"].(string)
			spec.width, spec.height = int(stream["width"].(float64)), int(stream["height"].(float64))
			spec.frames, _ = strconv.Atoi(stream["nb_read_frames"].(string))
			for _, side := range asList(stream["side_data_list"]) {
				if side.(map[string]any)["side_data_type"] == "Display Matrix" {
					if rotation, _ := side.(map[string]any)["rotation"].(float64); rotation != 0 {
						spec.rotated = true
					}
				}
			}
		}
	}
	format := info["format"].(map[string]any)
	spec.duration, _ = strconv.ParseFloat(format["duration"].(string), 64)
	spec.start, _ = strconv.ParseFloat(format["start_time"].(string), 64)
	frames := probeJSON(t, tools, path, "-select_streams", "v:0", "-skip_frame", "nokey", "-show_entries", "frame=pts_time")
	for _, raw := range asList(frames["frames"]) {
		at, _ := strconv.ParseFloat(raw.(map[string]any)["pts_time"].(string), 64)
		spec.keyframes = append(spec.keyframes, at)
	}
	return spec
}

func asList(value any) []any {
	list, _ := value.([]any)
	return list
}

// sampleWithRotation makes a sample and marks it to be shown turned by
// degrees, as a phone held upright marks its landscape sensor's frames.
func sampleWithRotation(t *testing.T, tools Tools, source string, degrees int) *os.File {
	t.Helper()
	plain := realSample(t, tools, "plain.mp4", source)
	path := filepath.Join(t.TempDir(), "rotated.mp4")
	output, err := exec.Command(tools.FFmpeg, "-hide_banner", "-v", "error", "-display_rotation", strconv.Itoa(degrees), "-i", plain.Name(),
		"-c", "copy", path).CombinedOutput()
	if err != nil {
		t.Skipf("FFmpeg cannot mark a rotation: %v %s", err, output)
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = file.Close() })
	return file
}

// TestRealFFmpegProxy converts the sources a phone or camera hands Venus
// with FFmpeg when it is installed, and checks the proxy with ffprobe.
func TestRealFFmpegProxy(t *testing.T) {
	tools, ok := LocalTools()
	if !ok {
		t.Skip("FFmpeg is not installed")
	}
	local := Local{Tools: tools}
	for _, test := range []struct {
		name          string
		source        func(t *testing.T) *os.File
		width, height int
		length, rate  float64
	}{
		{"landscape 1080p", func(t *testing.T) *os.File {
			return realSample(t, tools, "wide.mp4", "-f lavfi -i testsrc2=size=1920x1080:rate=30:duration=3 -f lavfi -i sine=duration=3 -c:v libx264 -preset ultrafast -pix_fmt yuv420p -c:a aac -shortest")
		}, 1280, 720, 3, 30},
		{"portrait 1080p", func(t *testing.T) *os.File {
			return realSample(t, tools, "tall.mp4", "-f lavfi -i testsrc2=size=1080x1920:rate=30:duration=3 -c:v libx264 -preset ultrafast -pix_fmt yuv420p")
		}, 720, 1280, 3, 30},
		{"portrait by display matrix", func(t *testing.T) *os.File {
			return sampleWithRotation(t, tools, "-f lavfi -i testsrc2=size=1920x1080:rate=30:duration=3 -c:v libx264 -preset ultrafast -pix_fmt yuv420p", 90)
		}, 720, 1280, 3, 30},
		{"HEVC 10-bit 4K", func(t *testing.T) *os.File {
			return realSample(t, tools, "hevc.mp4", "-f lavfi -i testsrc2=size=3840x2160:rate=30:duration=2 -c:v libx265 -preset ultrafast -pix_fmt yuv420p10le -tag:v hvc1 -x265-params log-level=error")
		}, 1280, 720, 2, 30},
		{"short side under 720", func(t *testing.T) *os.File {
			return realSample(t, tools, "small.mp4", "-f lavfi -i testsrc2=size=640x360:rate=25:duration=3 -c:v libx264 -preset ultrafast -pix_fmt yuv420p")
		}, 640, 360, 3, 25},
		// Counting 30 frames would leave 6 s between keyframes here.
		{"5 frames a second", func(t *testing.T) *os.File {
			return realSample(t, tools, "slow.mp4", "-f lavfi -i testsrc2=size=640x360:rate=5:duration=3 -c:v libx264 -preset ultrafast -pix_fmt yuv420p")
		}, 640, 360, 3, 5},
		{"odd sides under 720", func(t *testing.T) *os.File {
			return realSample(t, tools, "odd.mkv", "-f lavfi -i testsrc2=size=481x271:rate=25:duration=2 -c:v ffv1")
		}, 480, 270, 2, 25},
		{"busy 1080p under 2 s", func(t *testing.T) *os.File {
			return realSample(t, tools, "busy.mp4", "-f lavfi -i testsrc2=size=1920x1080:rate=30:duration=1.8,noise=alls=100:allf=t+u -c:v libx264 -preset ultrafast -crf 10 -pix_fmt yuv420p")
		}, 1280, 720, 1.8, 30},
	} {
		t.Run(test.name, func(t *testing.T) {
			source := test.source(t)
			start := time.Now()
			stream, data, err := readProxy(t, local, source)
			if err != nil {
				t.Fatalf("Proxy() = %v", err)
			}
			if math.Abs(stream.Duration-test.length) > 0.1 {
				t.Errorf("Duration = %v, want %v", stream.Duration, test.length)
			}
			if limit := proxyLimit(stream.Duration); int64(len(data)) > limit {
				t.Errorf("proxy of %d bytes is over the media center's limit of %d", len(data), limit)
			}
			// Fragmented: an empty index first, then a fragment a keyframe.
			if moov, moof := bytes.Index(data, []byte("moov")), bytes.Index(data, []byte("moof")); moov < 0 || moof < moov {
				t.Errorf("proxy is not fragmented MP4: moov at %d, moof at %d", moov, moof)
			}
			path := filepath.Join(t.TempDir(), "proxy.mp4")
			if err := os.WriteFile(path, data, 0o600); err != nil {
				t.Fatal(err)
			}
			spec := inspectProxy(t, tools, path)
			if spec.codec != "h264" || spec.pixels != "yuv420p" || spec.audio || spec.rotated {
				t.Errorf("proxy = %+v, want H.264 yuv420p upright without other streams", spec)
			}
			if spec.width != test.width || spec.height != test.height {
				t.Errorf("proxy is %d×%d, want %d×%d", spec.width, spec.height, test.width, test.height)
			}
			if want := int(math.Round(test.length * test.rate)); spec.frames != want {
				t.Errorf("proxy has %d frames, want %d", spec.frames, want)
			}
			// A keyframe every second whatever the frame rate, so a page
			// seeks in a step: the first frame at or past each second, so
			// at most a second and a frame apart.
			frame := 1 / test.rate
			for i, at := range spec.keyframes {
				next := spec.start + spec.duration
				if i+1 < len(spec.keyframes) {
					next = spec.keyframes[i+1]
				}
				if next-at > 1+frame+0.001 {
					t.Errorf("keyframes %v leave %.2f s without one", spec.keyframes, next-at)
				}
			}
			// The first frame is a keyframe; B-frames move the start a frame
			// or two past zero.
			if len(spec.keyframes) == 0 || spec.keyframes[0] != spec.start || spec.start > 2*frame+0.001 {
				t.Errorf("keyframes = %v, start %v", spec.keyframes, spec.start)
			}
			t.Logf("%s: %d bytes, %d×%d, %d frames, keyframes %v, %v", test.name, len(data), spec.width, spec.height, spec.frames, spec.keyframes, time.Since(start).Round(time.Millisecond))
		})
	}
}

// TestRealFFmpegProxyIgnoresCoverImages: a song with a cover has a video
// stream, the cover, but no moving picture. The real ffprobe must find no
// video in it, so FFmpeg never starts on the cover.
func TestRealFFmpegProxyIgnoresCoverImages(t *testing.T) {
	tools, ok := LocalTools()
	if !ok {
		t.Skip("FFmpeg is not installed")
	}
	cover := realSample(t, tools, "cover.png", "-f lavfi -i color=c=red:s=320x240 -frames:v 1")
	song := filepath.Join(t.TempDir(), "song.mp3")
	output, err := exec.Command(tools.FFmpeg, "-hide_banner", "-v", "error", "-f", "lavfi", "-i", "sine=duration=3", "-i", cover.Name(),
		"-map", "0", "-map", "1", "-c:a", "libmp3lame", "-c:v", "copy", "-disposition:v", "attached_pic", song).CombinedOutput()
	if err != nil {
		t.Skipf("FFmpeg cannot attach a cover: %v %s", err, output)
	}
	streams := probeJSON(t, tools, song, "-select_streams", "v", "-show_entries", "stream_disposition=attached_pic")["streams"].([]any)
	if len(streams) != 1 || streams[0].(map[string]any)["disposition"].(map[string]any)["attached_pic"].(float64) != 1 {
		t.Fatalf("the song's video streams = %v, want the cover alone", streams)
	}
	file, err := os.Open(song)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = file.Close() }()
	marker := filepath.Join(t.TempDir(), "encoded")
	worker := Tools{FFprobe: tools.FFprobe, FFmpeg: script(t, "touch "+marker+"; printf x")}
	if _, data, err := readProxy(t, Local{Tools: worker}, file); !errors.Is(err, ErrUnreadable) || !strings.Contains(err.Error(), "no video") {
		t.Fatalf("proxy of a song with a cover = %d bytes, %v; want unreadable for no video", len(data), err)
	}
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("FFmpeg ran on the cover")
	}
}

// TestRealFFmpegProxyKilledPartWay kills FFmpeg while the proxy arrives:
// the caller gets an error, never a proxy that ends early.
func TestRealFFmpegProxyKilledPartWay(t *testing.T) {
	tools, ok := LocalTools()
	if !ok {
		t.Skip("FFmpeg is not installed")
	}
	source := realSample(t, tools, "long.mp4", "-f lavfi -i testsrc2=size=1920x1080:rate=30:duration=30,noise=alls=40:allf=t -c:v libx264 -preset ultrafast -pix_fmt yuv420p")
	stream, err := Local{Tools: tools}.Proxy(context.Background(), source)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = stream.Close() }()
	first := make([]byte, 1)
	if _, err := io.ReadFull(stream, first); err != nil {
		t.Fatalf("first byte: %v", err)
	}
	ffmpeg := childNamed(t, "ffmpeg")
	if err := syscall.Kill(ffmpeg, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	data, err := io.ReadAll(stream)
	if err == nil || !errors.Is(err, ErrFailed) {
		t.Fatalf("after FFmpeg was killed the proxy ended with %d more bytes and %v", len(data), err)
	}
	t.Logf("killed FFmpeg after %d bytes: %v", 1+len(data), err)
}

// childNamed finds this process's child running name with pgrep (procps).
func childNamed(t *testing.T, name string) int {
	t.Helper()
	pgrep, err := exec.LookPath("pgrep")
	if err != nil {
		t.Skip("pgrep is not installed")
	}
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		// pgrep exits 1 while there is no such child yet.
		output, _ := exec.Command(pgrep, "-P", strconv.Itoa(os.Getpid()), "-x", name).Output()
		if pid, err := strconv.Atoi(strings.TrimSpace(strings.SplitN(string(output), "\n", 2)[0])); err == nil {
			return pid
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("no child process %s", name)
	return 0
}
