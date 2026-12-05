package app

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"github.com/zhongwater123/A-NAS/internal/atomicfile"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// The demo sample stands in for the sample cut from a set of evaluation
// videos where none is installed: development and its Fake preview, and the
// tests (#852 G7, as the demo catalog stands in for the licensed songs). It
// is 0:30, as the sample's record says: 主歌 of four slots of two bars,
// 副歌 of seven of one, at 120 beats a minute, from six landscape videos of
// 20 seconds. Its film is a placeholder of a few bytes, to download, not to
// play.

const (
	demoSampleVideos  = 6
	demoSampleSeconds = 20.0
	demoSampleBar     = 2.0 // seconds, four beats at 120 a minute
)

// demoSampleParts are the demo sample's parts: section, bars a slot, slots.
var demoSampleParts = []struct {
	section     string
	bars, slots int
}{{"verse", 2, 4}, {"chorus", 1, 7}}

// WriteDemoSample installs the demo sample in dir unless another sample is
// installed there; a demo sample there is written again, as this version
// makes it.
func WriteDemoSample(dir string) error {
	_, err := os.Stat(filepath.Join(dir, sampleDemoMark))
	switch _, installed := os.Stat(filepath.Join(dir, SampleTimelineFile)); {
	case errors.Is(err, fs.ErrNotExist) && installed == nil:
		return nil
	case err != nil && !errors.Is(err, fs.ErrNotExist):
		return err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	timeline, videos := demoSample()
	for file, v := range map[string]any{SampleTimelineFile: timeline, SampleVideosFile: videos} {
		data, err := json.MarshalIndent(v, "", " ")
		if err != nil {
			return err
		}
		if err := atomicfile.Write(filepath.Join(dir, file), data, 0o600); err != nil {
			return err
		}
	}
	if err := atomicfile.Write(filepath.Join(dir, SampleFilmFile), demoSampleFilm(), 0o600); err != nil {
		return err
	}
	return atomicfile.Write(filepath.Join(dir, sampleDemoMark), []byte("written by WriteDemoSample\n"), 0o600)
}

// demoSample is the demo sample's timeline and videos.
func demoSample() (domain.VenusTimeline, venusSampleVideos) {
	added := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	video := func(n int) string { return "demo-sample-video-" + strconv.Itoa(n) }
	var videos venusSampleVideos
	for n := 1; n <= demoSampleVideos; n++ {
		duration, width, height := demoSampleSeconds, 1920, 1080
		taken := added.Add(-time.Duration(demoSampleVideos-n+1) * time.Hour)
		videos.Items = append(videos.Items, domain.VenusAsset{AssetID: video(n), Analysis: "done",
			Duration: &duration, Width: &width, Height: &height, TakenAt: &taken, AddedAt: added})
	}
	// shot is video n's beat b, from b seconds in, for the slot from start to end.
	shot := func(slot, part int, start, end float64, bars, n, b int) domain.VenusShot {
		taken := videos.Items[n-1].TakenAt
		from := float64(b)
		return domain.VenusShot{Slot: slot, Part: part, Start: start, End: end, Bars: bars, Beat: domain.BeatID(video(n), b),
			AssetID: video(n), SourceDuration: demoSampleSeconds, From: from, To: from + end - start, Speed: 1, TakenAt: taken}
	}
	var timeline domain.VenusTimeline
	timeline.Revision = 1
	slot, at := 0, 0.0
	for i, p := range demoSampleParts {
		part := domain.VenusPart{Index: i + 1, Label: fmt.Sprintf("段落 %d", i+1), Section: p.section, Start: at}
		for range p.slots {
			slot++
			end := at + float64(p.bars)*demoSampleBar
			part.Slots = append(part.Slots, domain.VenusSlotSpan{Slot: slot, Start: at, End: end})
			// Shots go through the videos in shooting order; each slot's
			// candidates are the three videos after its own.
			n := (slot-1)%demoSampleVideos + 1
			timeline.Shots = append(timeline.Shots, shot(slot, i+1, at, end, p.bars, n, 1+(slot-1)/demoSampleVideos*5))
			candidates := []domain.VenusShot{}
			for k := 1; k <= 3; k++ {
				other := (n-1+k)%demoSampleVideos + 1
				candidates = append(candidates, shot(slot, i+1, at, end, p.bars, other, 10+k))
			}
			timeline.Candidates = append(timeline.Candidates, candidates)
			at = end
		}
		part.End = at
		timeline.Parts = append(timeline.Parts, part)
	}
	timeline.Duration = at
	return timeline, videos
}

// demoSampleFilm is the demo sample's film: an MP4's ftyp box and nothing
// to play.
func demoSampleFilm() []byte {
	film := binary.BigEndian.AppendUint32(nil, 20)
	film = append(film, "ftypisom"...)
	film = binary.BigEndian.AppendUint32(film, 0x200)
	return append(film, "isom"...)
}
