package app

import (
	"bytes"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/abema/go-mp4"
)

// fragmentSample is the fragmented proxy FFmpeg made as the worker does
// (frag_keyframe+empty_moov+default_base_moof): 2 seconds, 30 frames a
// second, a keyframe a second, B-frames.
func fragmentSample(t testing.TB) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", "proxy.frag.mp4"))
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// probed is what go-mp4 reads of an MP4: the first track's samples, how
// long they play and how many are keyframes, and where moov and mdat are.
type probed struct {
	samples    int
	duration   uint64
	fragmented bool
	moov, mdat int64
}

func probe(t *testing.T, data []byte) probed {
	t.Helper()
	info, err := mp4.Probe(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	var p probed
	p.fragmented = len(info.Segments) > 0
	for _, segment := range info.Segments {
		p.samples += int(segment.SampleCount)
		p.duration += uint64(segment.Duration)
	}
	if !p.fragmented {
		if len(info.Tracks) != 1 {
			t.Fatalf("%d tracks", len(info.Tracks))
		}
		track := info.Tracks[0]
		p.samples, p.duration = len(track.Samples), track.Duration
	}
	boxes, err := mp4.ExtractBoxes(bytes.NewReader(data), nil, []mp4.BoxPath{{mp4.BoxTypeMoov()}, {mp4.BoxTypeMdat()}})
	if err != nil {
		t.Fatal(err)
	}
	p.moov, p.mdat = -1, -1
	for _, box := range boxes {
		if box.Type == mp4.BoxTypeMoov() && p.moov < 0 {
			p.moov = int64(box.Offset)
		}
		if box.Type == mp4.BoxTypeMdat() && p.mdat < 0 {
			p.mdat = int64(box.Offset)
		}
	}
	return p
}

// The rewritten proxy has its moov before its mdat and the same samples,
// playing as long, as the fragmented one; FFmpeg reads every frame of it
// and finds the same keyframes.
func TestAFragmentedProxyIsRewrittenWithItsIndexFirst(t *testing.T) {
	fragmented := fragmentSample(t)
	var out bytes.Buffer
	if err := flattenProxy(bytes.NewReader(fragmented), &out); err != nil {
		t.Fatal(err)
	}
	before, after := probe(t, fragmented), probe(t, out.Bytes())
	if !before.fragmented || after.fragmented {
		t.Fatalf("fragmented before %v, after %v", before.fragmented, after.fragmented)
	}
	if after.moov < 0 || after.mdat < 0 || after.moov > after.mdat {
		t.Fatalf("moov at %d, mdat at %d", after.moov, after.mdat)
	}
	if before.samples != 60 || after.samples != before.samples || after.duration != before.duration {
		t.Fatalf("before %+v, after %+v", before, after)
	}
	ffprobe, err := exec.LookPath("ffprobe")
	if err != nil {
		t.Skip("FFmpeg is not installed")
	}
	dir := t.TempDir()
	for name, data := range map[string][]byte{"frag.mp4": fragmented, "plain.mp4": out.Bytes()} {
		if err := os.WriteFile(filepath.Join(dir, name), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	frames := func(name string) (string, string) {
		t.Helper()
		run := func(args ...string) string {
			output, err := exec.Command(ffprobe, append([]string{"-v", "error", "-select_streams", "v:0"}, append(args, filepath.Join(dir, name))...)...).CombinedOutput()
			if err != nil {
				t.Fatalf("ffprobe %s: %v: %s", name, err, output)
			}
			return strings.TrimSpace(string(output))
		}
		count := run("-count_frames", "-show_entries", "stream=nb_read_frames,duration_ts,codec_name,width,height,pix_fmt", "-of", "csv=p=0")
		keys := run("-skip_frame", "nokey", "-show_entries", "frame=pts", "-of", "csv=p=0")
		return count, keys
	}
	countBefore, keysBefore := frames("frag.mp4")
	countAfter, keysAfter := frames("plain.mp4")
	if !strings.Contains(countAfter, "h264,96,64,yuv420p") || !strings.Contains(countAfter, strconv.Itoa(60)) {
		t.Fatalf("after: %s", countAfter)
	}
	if strings.Count(keysAfter, "\n") != 1 || keysBefore != keysAfter {
		t.Fatalf("keyframes before %q, after %q (counts %s / %s)", keysBefore, keysAfter, countBefore, countAfter)
	}
}

// Anything that is no fragmented MP4 of one track, or whose samples lie
// outside its media data, is errProxyFlatten.
func TestAProxyThatCannotBeRewrittenIsUnreadable(t *testing.T) {
	fragmented := fragmentSample(t)
	for name, data := range map[string][]byte{
		"empty":            nil,
		"not an MP4":       []byte("these are not the boxes you are looking for"),
		"cut off":          fragmented[:len(fragmented)/2],
		"its moov alone":   fragmented[:moovEnd(t, fragmented)],
		"its samples gone": shrinkLastMdat(t, fragmented),
	} {
		if err := flattenProxy(bytes.NewReader(data), io.Discard); !errors.Is(err, errProxyFlatten) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// moovEnd is where the fragmented file's moov ends.
func moovEnd(t *testing.T, data []byte) int {
	t.Helper()
	boxes, err := mp4.ExtractBoxes(bytes.NewReader(data), nil, []mp4.BoxPath{{mp4.BoxTypeMoov()}})
	if err != nil || len(boxes) != 1 {
		t.Fatalf("moov: %v %v", boxes, err)
	}
	return int(boxes[0].Offset + boxes[0].Size)
}

// shrinkLastMdat is data with its last mdat said to be 8 bytes, and those
// after it cut off: the last fragment's samples are no longer in it.
func shrinkLastMdat(t *testing.T, data []byte) []byte {
	t.Helper()
	boxes, err := mp4.ExtractBoxes(bytes.NewReader(data), nil, []mp4.BoxPath{{mp4.BoxTypeMdat()}})
	if err != nil || len(boxes) == 0 {
		t.Fatalf("mdat: %v %v", boxes, err)
	}
	last := boxes[len(boxes)-1]
	cut := bytes.Clone(data[:last.Offset+8])
	copy(cut[last.Offset:], mp4.EncodeBoxInfo(&mp4.BoxInfo{Type: mp4.BoxTypeMdat(), Size: 8}))
	return cut
}

// The rewrite reads the worker's output from a member's upload: whatever
// it is given, it answers an error or a plain MP4 go-mp4 reads, and never
// panics.
func FuzzFlattenProxy(f *testing.F) {
	fragmented := fragmentSample(f)
	f.Add(fragmented)
	f.Add(fragmented[:len(fragmented)/3])
	f.Add([]byte{0, 0, 0, 8, 'f', 't', 'y', 'p'})
	f.Fuzz(func(t *testing.T, data []byte) {
		var out bytes.Buffer
		if err := flattenProxy(bytes.NewReader(data), &out); err != nil {
			return
		}
		if _, err := mp4.Probe(bytes.NewReader(out.Bytes())); err != nil {
			t.Fatalf("the rewritten proxy does not read: %v", err)
		}
	})
}
