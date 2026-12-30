package domain

import (
	"math"
	"slices"

	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

const (
	// venusBuildRise is how much louder, in dB, the section after one allin1
	// calls a chorus is for that one to be only what leads into it.
	venusBuildRise = 2.0
	// LoudnessStep is the seconds between two values of a song's loudness,
	// as the music analysis Worker measures it (EncodeLoudness).
	LoudnessStep = 512.0 / MonoRate
)

// VenusByLoudness is structure with its choruses where the song gets loud,
// by the first version's rule (ai/anas_videocut/algo/music.py, sections;
// testdata/venus-chorus.json holds the two to one answer): a section allin1
// calls a chorus is a build when the one after it is venusBuildRise louder,
// and that one is the chorus, each with what of under two bars leads into it.
// The other sections stay as they are. loudness is linear, a value every step
// seconds from the song's start; without any, structure is as allin1 found it.
func VenusByLoudness[T float32 | float64](structure videocutcompute.Structure, loudness []T, step float64) videocutcompute.Structure {
	downbeats := sortedPositive(structure.Downbeats)
	bar := medianStep(downbeats)
	if len(loudness) == 0 || bar <= 0 {
		return structure
	}
	// The sections compared: one shorter than two bars is part of the next,
	// and each starts on the downbeat nearest it, within half a bar.
	type stretch struct {
		first, last int // of structure's segments
		label       string
		start, end  float64
	}
	var stretches []stretch
	for i, s := range structure.Segments {
		if s.Label == "start" || s.Label == "end" || s.End-s.Start <= 1 {
			continue
		}
		next := stretch{first: i, last: i, label: s.Label, start: s.Start, end: s.End}
		if n := len(stretches); n > 0 && stretches[n-1].end-stretches[n-1].start < 2*bar {
			next.first, next.start = stretches[n-1].first, stretches[n-1].start
			stretches = stretches[:n-1]
		}
		stretches = append(stretches, next)
	}
	for i := 1; i < len(stretches); i++ {
		if at := Nearest(downbeats, stretches[i].start); math.Abs(at-stretches[i].start) <= bar/2 {
			stretches[i-1].end, stretches[i].start = at, at
		}
	}
	level := func(s stretch) float64 {
		sum, n := 0.0, 0
		for i := max(int(math.Ceil(s.start/step)), 0); i < len(loudness) && float64(i)*step < s.end; i++ {
			sum += float64(loudness[i])
			n++
		}
		return sum / float64(max(n, 1))
	}
	rise := math.Pow(10, venusBuildRise/20)
	renamed := make([]bool, len(stretches))
	for i := 1; i < len(stretches); i++ {
		before, after := &stretches[i-1], &stretches[i]
		if loud := level(*after); before.label == "chorus" && loud > 0 && loud >= level(*before)*rise {
			before.label, after.label = "build", "chorus"
			renamed[i-1], renamed[i] = true, true
		}
	}
	segments := slices.Clone(structure.Segments)
	for i, s := range slices.Backward(stretches) {
		if renamed[i] {
			segments = slices.Replace(segments, s.first, s.last+1,
				videocutcompute.Section{Start: segments[s.first].Start, End: segments[s.last].End, Label: s.label})
		}
	}
	structure.Segments = segments
	return structure
}
