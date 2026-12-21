package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"

	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// The sample's film (#852 G7, docs/architecture/venus-generate.md#9-示例作品g7):
// every member's, read only, installed in SampleDir under the store's root
// as the song catalog is (docs/runbooks/install-videocut-sample.md): its
// timeline as kept, with the slots' candidates; its videos as the film page
// lists them; and its film rendered in advance, which 导出 downloads at once.
// Without them the sample stays in the list (its record is venusSample) and
// its timeline, candidates, videos and film are not found (用户 12-05).

const (
	// SampleDir is where the sample is installed under the store's root.
	SampleDir = "sample"
	// SampleTimelineFile is the sample's timeline as kept (venus_timelines'
	// timeline_json).
	SampleTimelineFile = "timeline.json"
	// SampleVideosFile is the sample's videos, as listVideoCutProjectAssets
	// answers them.
	SampleVideosFile = "videos.json"
	// SampleFilmFile is the sample's film, rendered in advance.
	SampleFilmFile = "film.mp4"
	// sampleDemoMark marks a sample written by WriteDemoSample, which
	// writing it again may replace; an installed one has none.
	sampleDemoMark = "demo"
	maxSampleBytes = 16 << 20
)

// ErrVenusSample reports an installed sample VideoCut will not serve.
var ErrVenusSample = errors.New("the installed sample is not valid")

// venusSampleVideos is SampleVideosFile.
type venusSampleVideos struct {
	Items []domain.VenusAsset `json:"items"`
}

func (s *Store) samplePath(file string) string { return filepath.Join(s.root, SampleDir, file) }

// readSampleJSON decodes the sample's file into v: ErrNotFound when it is
// not installed, ErrVenusSample when it cannot be read as one.
func (s *Store) readSampleJSON(file string, v any) error {
	f, err := os.Open(s.samplePath(file))
	if errors.Is(err, fs.ErrNotExist) {
		return domain.ErrNotFound
	}
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	data, err := io.ReadAll(io.LimitReader(f, maxSampleBytes+1))
	if err != nil {
		return err
	}
	if len(data) > maxSampleBytes {
		return fmt.Errorf("%w: %s is larger than %d bytes", ErrVenusSample, file, maxSampleBytes)
	}
	if err := json.Unmarshal(data, v); err != nil {
		return fmt.Errorf("%w: %s: %w", ErrVenusSample, file, err)
	}
	return nil
}

// sampleTimeline is the sample's timeline: ErrNotFound when it is not
// installed. It is read each time, so that one installed or replaced is
// served without restarting VideoCut.
func (s *Store) sampleTimeline() (domain.VenusTimeline, error) {
	var timeline domain.VenusTimeline
	if err := s.readSampleJSON(SampleTimelineFile, &timeline); err != nil {
		return timeline, err
	}
	if err := checkSampleTimeline(timeline); err != nil {
		return timeline, fmt.Errorf("%w: %s: %w", ErrVenusSample, SampleTimelineFile, err)
	}
	return timeline, nil
}

// checkSampleTimeline holds what the film page counts on: a revision, one
// shot a slot numbered from 1, and a list of candidates a slot.
func checkSampleTimeline(timeline domain.VenusTimeline) error {
	switch {
	case timeline.Revision < 1:
		return fmt.Errorf("revision %d", timeline.Revision)
	case timeline.Duration <= 0:
		return fmt.Errorf("duration %v", timeline.Duration)
	case len(timeline.Parts) == 0 || len(timeline.Shots) == 0:
		return errors.New("no parts or no shots")
	case len(timeline.Candidates) != len(timeline.Shots):
		return fmt.Errorf("%d lists of candidates for %d shots", len(timeline.Candidates), len(timeline.Shots))
	}
	for i, shot := range timeline.Shots {
		if shot.Slot != i+1 || shot.AssetID == "" {
			return fmt.Errorf("shot %d is slot %d of video %q", i+1, shot.Slot, shot.AssetID)
		}
	}
	return nil
}

// sampleTimelineAnswer is the sample's timeline as the film page reads it:
// nothing to undo or redo, as nothing changes it.
func (s *Store) sampleTimelineAnswer() (domain.VenusTimelineAnswer, error) {
	timeline, err := s.sampleTimeline()
	if err != nil {
		return domain.VenusTimelineAnswer{}, err
	}
	return timeline.Answer(false, false), nil
}

// sampleCandidates are the sample's slot's candidates, kept with its
// timeline: shown greyed, as none can be put in (12-02 决定第 2 条).
func (s *Store) sampleCandidates(slot int, distinctAssets bool) (domain.VenusCandidatesAnswer, error) {
	timeline, err := s.sampleTimeline()
	if err != nil {
		return domain.VenusCandidatesAnswer{}, err
	}
	return timeline.CandidatesAnswer(slot, distinctAssets)
}

// sampleVideos are the sample's videos: ErrNotFound when it is not
// installed.
func (s *Store) sampleVideos() ([]domain.VenusAsset, error) {
	if _, err := s.sampleTimeline(); err != nil {
		return nil, err
	}
	var videos venusSampleVideos
	if err := s.readSampleJSON(SampleVideosFile, &videos); err != nil {
		return nil, err
	}
	for i, video := range videos.Items {
		if video.AssetID == "" || video.Analysis == "" {
			return nil, fmt.Errorf("%w: %s has a video without assetId or analysis", ErrVenusSample, SampleVideosFile)
		}
		// Its proxies are installed with it, never made here (#910).
		if video.Proxy == "" {
			videos.Items[i].Proxy = db.ProxyReady
		}
	}
	if videos.Items == nil {
		videos.Items = []domain.VenusAsset{}
	}
	return videos.Items, nil
}

// openSampleFilm opens the sample's film: ErrNotFound when it is not
// installed. The caller closes it.
func (s *Store) openSampleFilm() (*os.File, error) {
	file, err := os.Open(s.samplePath(SampleFilmFile))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, domain.ErrNotFound
	}
	return file, err
}

// exportSample is the sample's 导出 (12-04 决定第 4 条): its film is
// rendered in advance, so nothing renders, queues or changes; it answers
// the sample with its film's size, and the page downloads it at once.
// ErrNotFound when its film is not installed.
func (s *Store) exportSample() (domain.VenusProject, error) {
	info, err := os.Stat(s.samplePath(SampleFilmFile))
	if errors.Is(err, fs.ErrNotExist) {
		return domain.VenusProject{}, domain.ErrNotFound
	}
	if err != nil {
		return domain.VenusProject{}, err
	}
	sample := venusSample()
	film := *sample.Film
	size := info.Size()
	film.Size = &size
	sample.Film = &film
	return sample, nil
}
