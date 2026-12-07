package ffmpegworker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net"
	"os"
	"os/exec"
	"strconv"
	"syscall"
	"time"

	"github.com/zhongwater123/A-NAS/internal/unixmsg"
)

// The preview proxy is a small H.264 copy of a video that a web page can
// seek in at once (docs/architecture/media-center.md has the protocol; the
// design is decision 5 of https://github.com/zhongwater123/A-NAS/pull/929).
// The request has no settings: the worker alone decides what the proxy is,
// so a caller cannot ask for anything else. The worker reads the source's
// length with ffprobe, answers with it, then sends the fragmented MP4 in
// messages, an empty message, and a trailer that says whether FFmpeg
// finished and how many bytes it sent. The caller has the whole proxy only
// once it reads a trailer that says so.

const (
	// proxyShortSide is the most pixels on the proxy's shorter side; a
	// smaller source keeps its size.
	proxyShortSide = 720
	// proxyChunk is the most bytes in one message of the proxy.
	proxyChunk = 256 << 10
	// proxyLongest bounds the length the time and size limits are worked
	// out from; systemd stops a worker long before (RuntimeMaxSec).
	proxyLongest = 1e6
	// proxyProbeTimeout bounds reading the source's length.
	proxyProbeTimeout = time.Minute
)

// proxyGrace is how long FFmpeg may take beyond four times the source's
// length; a variable so that a test can reach the limit in a moment.
var proxyGrace = time.Minute

// ProxyRequest asks for the preview proxy of a video. It has no fields.
type ProxyRequest struct{}

type (
	proxyWire struct {
		Op  string `json:"op"`
		Ack bool   `json:"ack,omitempty"`
		ProxyRequest
	}
	// proxyTrailer follows the proxy: whether FFmpeg finished, and the
	// bytes sent before it.
	proxyTrailer struct {
		Response
		Bytes int64 `json:"bytes"`
	}
)

// Proxying is what making preview proxies needs from the worker; Client and
// Local provide it.
type Proxying interface {
	// Proxy converts a video to its preview proxy. It takes a background
	// slot unless ctx says otherwise, and returns once the worker has read
	// the source's length; the proxy follows in the stream.
	Proxy(ctx context.Context, file *os.File) (*ProxyStream, error)
}

var (
	_ Proxying = Client{}
	_ Proxying = Local{}
)

// ProxyStream is a preview proxy arriving from the worker: fragmented MP4,
// H.264 without sound, at most 720 pixels on its shorter side. Read returns
// io.EOF only after the worker's trailer says FFmpeg finished and every
// byte it sent arrived. Any other end, as when the worker stopped or FFmpeg
// failed part way, is an error, and what was read must be dropped. Close
// ends the request and frees its slot.
type ProxyStream struct {
	// Duration is the source's length in seconds, as the worker's ffprobe
	// read it.
	Duration float64

	body     body
	chunk    []byte
	received int64
	err      error
}

func (s *ProxyStream) Read(p []byte) (int, error) {
	for len(s.chunk) == 0 {
		if s.err != nil {
			return 0, s.err
		}
		s.err = s.next()
	}
	n := copy(p, s.chunk)
	s.chunk = s.chunk[n:]
	return n, nil
}

func (s *ProxyStream) Close() error { return s.body.Close() }

// next reads the next message: a piece of the proxy, or the end and the
// trailer, which it turns into io.EOF or the error that ends the stream.
func (s *ProxyStream) next() error {
	lost := func(err error) error {
		if s.body.ctx.Err() != nil {
			return s.body.ctx.Err()
		}
		return fmt.Errorf("%w: %v", ErrInterrupted, err)
	}
	data, extra, err := unixmsg.ReadBody(s.body.UnixConn, proxyChunk)
	unixmsg.CloseFile(extra)
	if err != nil {
		return lost(err)
	}
	if len(data) > 0 {
		s.chunk = data
		s.received += int64(len(data))
		return nil
	}
	data, extra, err = unixmsg.ReadBody(s.body.UnixConn, maxFrame)
	unixmsg.CloseFile(extra)
	if err != nil {
		return lost(err)
	}
	var trailer proxyTrailer
	if err := json.Unmarshal(data, &trailer); err != nil {
		return fmt.Errorf("%w: proxy trailer: %v", ErrInterrupted, err)
	}
	switch {
	case !trailer.OK:
		return responseError(trailer.Response)
	case trailer.Bytes != s.received:
		return fmt.Errorf("%w: the worker sent %d bytes and %d arrived", ErrInterrupted, trailer.Bytes, s.received)
	}
	return io.EOF
}

func proxy(ctx context.Context, dial dialer, file *os.File) (*ProxyStream, error) {
	response, header, err := send(ctx, dial, OpProxy, proxyWire{Op: OpProxy, Ack: true}, []*os.File{file})
	if err != nil {
		return nil, err
	}
	if !validDuration(header.Duration) {
		_ = response.Close()
		return nil, fmt.Errorf("%w: the worker reported a length of %v seconds", ErrFailed, header.Duration)
	}
	return &ProxyStream{Duration: header.Duration, body: response}, nil
}

func (c Client) Proxy(ctx context.Context, file *os.File) (*ProxyStream, error) {
	return proxy(ctx, c.dial, file)
}

func (l Local) Proxy(ctx context.Context, file *os.File) (*ProxyStream, error) {
	return proxy(ctx, l.dial, file)
}

// proxyLimit is the most bytes a proxy of a source this long may have, the
// limit the media center also holds it to (decision 5 of the design in
// https://github.com/zhongwater123/A-NAS/pull/929): the 4 Mbit/s rate cap
// over the length, one more 8 Mbit buffer the encoder may start nearly full
// with, half again for the fragments' boxes and the estimate, and 1 MiB for
// the index.
func proxyLimit(duration float64) int64 {
	return int64((min(duration, proxyLongest)*4e6+8e6)/8*1.5) + 1<<20
}

func validDuration(seconds float64) bool { return finiteIn(seconds, 0, math.MaxFloat64) && seconds > 0 }

// proxyTimeout is how long FFmpeg may take: a minute, and four times the
// source's length.
func proxyTimeout(duration float64) time.Duration {
	return proxyGrace + time.Duration(4*min(duration, proxyLongest)*float64(time.Second))
}

// proxyEncoder is the one place that chooses how the proxy is encoded.
// Encoding on a GPU, when it comes, changes only this. A keyframe starts
// each second of the picture whatever its frame rate, so a page seeks within
// a second and a fragment holds a second: -g counts frames, which leaves
// seconds between keyframes at a low or variable rate. A scene cut may add
// one between.
func proxyEncoder() []string {
	return []string{"-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-maxrate", "4M", "-bufsize", "8M",
		"-force_key_frames", "expr:gte(t,n_forced)", "-pix_fmt", "yuv420p", "-threads", editThreads}
}

// proxyScale caps the shorter side at proxyShortSide without enlarging,
// keeps the shape and makes both sides even, as yuv420p needs. FFmpeg turns
// the frames upright before the filter, so the sides are the picture's as
// it is shown.
func proxyScale() string {
	side := strconv.Itoa(proxyShortSide)
	short := "trunc(min(" + side + ",%s)/2)*2"
	return "scale='if(lte(iw,ih)," + fmt.Sprintf(short, "iw") + ",-2)':'if(lte(iw,ih),-2," + fmt.Sprintf(short, "ih") + ")'"
}

// proxyCommand turns the video on standard input into the proxy on standard
// output. V, not v, picks the first stream that is moving picture: a cover
// image attached to the file is also a video stream and may come first. FFmpeg turns the picture upright by the display matrix on its own
// (autorotate) and drops the matrix from what it writes.
func (t Tools) proxyCommand() (string, []string) {
	args := append(editingFilters(), "-i", "fd:", "-map", "0:V:0", "-an", "-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1",
		"-vf", proxyScale())
	args = append(args, proxyEncoder()...)
	return t.FFmpeg, append(args, "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-f", "mp4", "pipe:1")
}

// proxyProbeCommand reads the length of the source and of its first video
// stream: some containers give only one of them.
func (t Tools) proxyProbeCommand() (string, []string) {
	return t.FFprobe, []string{"-v", "error", "-select_streams", "V:0", "-show_entries", "format=duration:stream=duration",
		"-of", "json", "-i", "fd:"}
}

// proxyDuration reads the source's length. A source without a video stream
// or a length FFmpeg can tell is unreadable.
func proxyDuration(ctx context.Context, tools Tools, file *os.File) (float64, Response) {
	ctx, cancel := context.WithTimeout(ctx, proxyProbeTimeout)
	defer cancel()
	program, args := tools.proxyProbeCommand()
	command, stderr := newCommand(ctx, program, args, true)
	command.Stdin = file
	stdout := &limitedBuffer{limit: 64 << 10}
	command.Stdout = stdout
	if err := command.Run(); err != nil {
		return 0, proxyOutcome(ctx, err, stderr)
	}
	var info struct {
		Streams []struct {
			Duration string `json:"duration"`
		} `json:"streams"`
		Format struct {
			Duration string `json:"duration"`
		} `json:"format"`
	}
	if stdout.overflow || json.Unmarshal(stdout.Bytes(), &info) != nil {
		return 0, Response{Code: CodeUnreadable, Message: "ffprobe gave no length"}
	}
	if len(info.Streams) == 0 {
		return 0, Response{Code: CodeUnreadable, Message: "the file has no video"}
	}
	for _, value := range []string{info.Format.Duration, info.Streams[0].Duration} {
		if seconds, err := strconv.ParseFloat(value, 64); err == nil && validDuration(seconds) {
			return seconds, Response{OK: true}
		}
	}
	return 0, Response{Code: CodeUnreadable, Message: "the length of the video is unknown"}
}

// serveProxy answers a proxy request: the source's length, the proxy in
// messages as FFmpeg writes it, an empty message and the trailer.
func serveProxy(ctx context.Context, conn *net.UnixConn, tools Tools, file *os.File) error {
	if tools.FFprobe == "" {
		return writeFrame(conn, Response{Code: CodeUnavailable, Message: "decoder is unavailable"}, nil)
	}
	// Serve gave the request 30 seconds to arrive, write deadline included;
	// a slow ffprobe must still be able to say why it failed.
	_ = conn.SetWriteDeadline(time.Now().Add(proxyProbeTimeout + 5*time.Second))
	duration, response := proxyDuration(ctx, tools, file)
	if !response.OK {
		return writeFrame(conn, response, nil)
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return writeFrame(conn, Response{Code: CodeUnreadable, Message: "the file cannot seek"}, nil)
	}
	ctx, stop := editDeadline(ctx, conn, proxyTimeout(duration))
	defer stop()
	if err := writeFrame(conn, Response{OK: true, Duration: duration}, nil); err != nil {
		return err
	}
	program, args := tools.proxyCommand()
	command, stderr := newCommand(ctx, program, args, true)
	command.Stdin = file
	stdout, err := command.StdoutPipe()
	if err != nil {
		return writeProxyTrailer(ctx, conn, outcome(ctx, err, stderr), 0)
	}
	if err := command.Start(); err != nil {
		return writeProxyTrailer(ctx, conn, outcome(ctx, err, stderr), 0)
	}
	var sent int64
	limit := proxyLimit(duration)
	tooLarge := false
	buffer := make([]byte, proxyChunk)
	for {
		n, readErr := io.ReadAtLeast(stdout, buffer, len(buffer))
		if ctx.Err() != nil {
			// Out of time or the caller left: what FFmpeg wrote last is
			// not sent, and the trailer says why the proxy ends early.
			break
		}
		if sent+int64(n) > limit {
			// Stopped rather than cut short: nothing past the limit goes out.
			tooLarge = true
			_ = command.Process.Kill()
			break
		}
		if n > 0 {
			if err := unixmsg.WriteBody(conn, buffer[:n], nil); err != nil {
				// A message cut short cannot be followed by a trailer.
				_ = command.Process.Kill()
				_ = command.Wait()
				return err
			}
			sent += int64(n)
		}
		if readErr != nil {
			break
		}
	}
	err = command.Wait()
	if tooLarge {
		err = fmt.Errorf("%w: the proxy grew past %d bytes", errTooLarge, limit)
	} else if err == nil && sent == 0 {
		err = fmt.Errorf("%w: no output", ErrUnreadable)
	}
	return writeProxyTrailer(ctx, conn, proxyOutcome(ctx, err, stderr), sent)
}

// proxyOutcome is outcome, except that ffprobe or FFmpeg stopped by a
// signal, as when the kernel ends it for memory, is a failure the caller may
// try again, not a file FFmpeg cannot read.
func proxyOutcome(ctx context.Context, err error, stderr *limitedBuffer) Response {
	var exitError *exec.ExitError
	if ctx.Err() == nil && errors.As(err, &exitError) {
		if status, ok := exitError.Sys().(syscall.WaitStatus); ok && status.Signaled() {
			return Response{Code: CodeFailed, Message: "FFmpeg was stopped by a signal: " + status.Signal().String()}
		}
	}
	return outcome(ctx, err, stderr)
}

func writeProxyTrailer(ctx context.Context, conn *net.UnixConn, result Response, sent int64) error {
	allowEditStatus(ctx, conn)
	if err := unixmsg.WriteBody(conn, nil, nil); err != nil {
		return err
	}
	body, err := unixmsg.Encode(proxyTrailer{Response: result, Bytes: sent}, maxFrame)
	if err != nil {
		return err
	}
	return unixmsg.WriteBody(conn, body, nil)
}
