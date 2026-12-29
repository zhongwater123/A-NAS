package media

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"reflect"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
)

func TestProbeBecomesMediaInfo(t *testing.T) {
	probe := must(ffmpegworker.ParseProbe([]byte(`{
  "streams": [
    {"index": 0, "codec_type": "video", "codec_name": "mjpeg", "disposition": {"attached_pic": 1}},
    {"index": 1, "codec_type": "video", "codec_name": "hevc", "profile": "Main 10", "width": 3840, "height": 2160, "pix_fmt": "yuv420p10le",
     "avg_frame_rate": "24/1", "color_transfer": "smpte2084", "side_data_list": [{"side_data_type": "DOVI configuration record"}]},
    {"index": 2, "codec_type": "audio", "codec_name": "eac3", "channels": 6, "disposition": {"default": 1}, "tags": {"language": "chi", "title": "国语"}},
    {"index": 3, "codec_type": "audio", "codec_name": "aac", "channels": 2, "tags": {"language": "und"}},
    {"index": 4, "codec_type": "subtitle", "codec_name": "subrip", "disposition": {"forced": 1}, "tags": {"language": "chi", "title": "简体"}},
    {"index": 5, "codec_type": "subtitle", "codec_name": "hdmv_pgs_subtitle", "disposition": {"default": 1}}
  ],
  "format": {"format_name": "matroska,webm", "duration": "7212.480000", "bit_rate": "21000000"}
}`)))
	want := MediaInfo{
		Container: "matroska,webm", Duration: 7212.48, Bitrate: 21000000,
		Video: &VideoStream{Index: 1, Codec: "hevc", Profile: "Main 10", Width: 3840, Height: 2160, PixelFormat: "yuv420p10le", FrameRate: 24, HDR: "Dolby Vision"},
		Audio: []AudioStream{{Index: 2, Codec: "eac3", Channels: 6, Language: "chi", Title: "国语", Default: true}, {Index: 3, Codec: "aac", Channels: 2}},
		Subtitles: []SubtitleStream{{Index: 4, Codec: "subrip", Language: "chi", Title: "简体", Forced: true},
			{Index: 5, Codec: "hdmv_pgs_subtitle", Default: true}},
	}
	if got := mediaInfo(probe); !reflect.DeepEqual(got, want) {
		t.Errorf("info = %+v / %+v\nwant %+v / %+v", got, got.Video, want, want.Video)
	}
	for transfer, want := range map[string]string{"smpte2084": "HDR10", "arib-std-b67": "HLG", "bt709": ""} {
		if got := mediaInfo(ffmpegworker.Probe{Streams: []ffmpegworker.ProbeStream{{Type: "video", ColorTransfer: transfer}}}); got.Video.HDR != want {
			t.Errorf("%s is %q, want %q", transfer, got.Video.HDR, want)
		}
	}
}

// answeringWorker answers every operation with err and keeps the stream
// asked for.
type answeringWorker struct {
	ffmpegworker.Worker
	err    error
	stream ffmpegworker.StreamRequest
}

func (w *answeringWorker) Probe(context.Context, *os.File) (ffmpegworker.Probe, error) {
	return ffmpegworker.Probe{}, w.err
}
func (w *answeringWorker) Frame(context.Context, *os.File, float64, int) ([]byte, error) {
	return nil, w.err
}
func (w *answeringWorker) Subtitle(context.Context, *os.File, ffmpegworker.SubtitleRequest) ([]byte, error) {
	return nil, w.err
}
func (w *answeringWorker) Stream(_ context.Context, _ *os.File, request ffmpegworker.StreamRequest) (io.ReadCloser, error) {
	w.stream = request
	return nil, w.err
}

func TestWorkerErrorsBecomeMediaCenterErrors(t *testing.T) {
	other := errors.New("other")
	options := StreamOptions{Start: 1, CopyVideo: true, HEVC: true, Height: 2, MaxBitrate: 3, AudioTrack: 4, CopyAudio: true}
	for answer, want := range map[error]error{
		nil: nil, other: other,
		ffmpegworker.ErrUnavailable: ErrUnavailable, ffmpegworker.ErrUnreadable: ErrUnreadable, ffmpegworker.ErrInvalid: ErrInvalid,
	} {
		worker := &answeringWorker{err: answer}
		if answer != nil {
			worker.err = fmt.Errorf("%w: detail", answer)
		}
		processor := WorkerProcessor{Worker: worker}
		_, probe := processor.Probe(t.Context(), nil)
		_, frame := processor.Frame(t.Context(), nil, 0, 0)
		_, subtitle := processor.Subtitle(t.Context(), nil, SubtitleSource{})
		_, stream := processor.Stream(t.Context(), nil, options)
		for operation, err := range map[string]error{"Probe": probe, "Frame": frame, "Subtitle": subtitle, "Stream": stream} {
			wantErr(t, operation, err, want)
			wantErr(t, operation+", with the worker's reason", err, answer)
		}
		if worker.stream != ffmpegworker.StreamRequest(options) {
			t.Errorf("asked for %+v, want %+v", worker.stream, options)
		}
	}
}
