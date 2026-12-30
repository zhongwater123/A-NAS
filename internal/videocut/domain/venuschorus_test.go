package domain_test

import (
	"encoding/json"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// loud is a song's loudness every tenth of a second: seconds of each level.
func loud(levels ...float64) []float64 {
	var curve []float64
	for i := 0; i < len(levels); i += 2 {
		curve = append(curve, slices.Repeat([]float64{levels[i+1]}, int(levels[i]*10))...)
	}
	return curve
}

func labels(structure videocutcompute.Structure) string {
	var out []string
	for _, s := range structure.Segments {
		out = append(out, s.Label)
	}
	return strings.Join(out, " ")
}

// The songs ai/tests/test_videocut_music_ops.py has the first version's rule
// read, to the same answer.
func TestTheChorusIsWhereTheSongGetsLoud(t *testing.T) {
	data, err := os.ReadFile("testdata/venus-chorus.json")
	if err != nil {
		t.Fatal(err)
	}
	var songs []struct {
		Name     string
		Bar      float64
		Sections []videocutcompute.Section
		Loudness []struct{ From, Level float64 }
		Want     []struct {
			Label string
			Start float64
		}
	}
	if err := json.Unmarshal(data, &songs); err != nil || len(songs) == 0 {
		t.Fatalf("%d songs, %v", len(songs), err)
	}
	for _, song := range songs {
		t.Run(song.Name, func(t *testing.T) {
			structure := videocutcompute.Structure{Segments: slices.Clone(song.Sections)}
			end := song.Sections[len(song.Sections)-1].End
			for i := 0; float64(i)*song.Bar <= end; i++ {
				structure.Downbeats = append(structure.Downbeats, float64(i)*song.Bar)
			}
			loudness := make([]float32, int(end/domain.LoudnessStep)+1)
			for _, l := range song.Loudness {
				for i := range loudness {
					if float64(i)*domain.LoudnessStep >= l.From {
						loudness[i] = float32(l.Level)
					}
				}
			}
			var want []videocutcompute.Section // each to where the next starts
			for i, w := range song.Want {
				if i > 0 {
					want[i-1].End = w.Start
				}
				want = append(want, videocutcompute.Section{Start: w.Start, End: end, Label: w.Label})
			}
			if got := domain.VenusByLoudness(structure, loudness, domain.LoudnessStep).Segments; !slices.Equal(got, want) {
				t.Fatalf("sections = %+v, want %+v", got, want)
			}
			if !slices.Equal(structure.Segments, song.Sections) {
				t.Fatal("what allin1 found was changed")
			}
		})
	}
}

func TestWithoutLoudnessTheChorusesAreAllin1s(t *testing.T) {
	structure, duration := bars(120, "verse", 8, "chorus", 8, "verse", 8)
	for name, curve := range map[string][]float64{"none": nil, "silence": loud(duration, 0), "short": loud(1, 1)} {
		if got := labels(domain.VenusByLoudness(structure, curve, .1)); got != "verse chorus verse" {
			t.Errorf("%s: sections = %s", name, got)
		}
	}
	if got := domain.VenusByLoudness(videocutcompute.Structure{Segments: structure.Segments}, loud(16, .1, 32, 1), .1); labels(got) != "verse chorus verse" {
		t.Errorf("without downbeats: sections = %s", labels(got))
	}
}

// Every length that has a chorus reaches the loud one, and the film's part of
// that name starts there: it stopped before it when allin1's was taken.
func TestAFilmReachesTheChorusThatIsLoud(t *testing.T) {
	quiet, _ := bars(120, "intro", 4, "verse", 12, "chorus", 8, "inst", 8, "verse", 8) // 24 s of verse from 8 s
	structure := domain.VenusByLoudness(quiet, loud(32, .2, 16, .25, 16, .6, 16, .2), .1)
	if got, want := spans(domain.VenusLengths(quiet)), "short 8-32: 12 | middle 8-48: 20"; got != want {
		t.Fatalf("by allin1 alone = %s, want %s", got, want)
	}
	lengths := domain.VenusLengths(structure)
	if got, want := spans(lengths), "short 8-32: 12 | middle 18-64: 23 | full 8-64: 28"; got != want {
		t.Fatalf("lengths = %s, want %s", got, want)
	}
	for _, length := range lengths[1:] {
		parts := length.Music.Parts
		build, chorus := parts[len(parts)-2], parts[len(parts)-1]
		if build.Label != "build" || build.Section != domain.VenusVerse || chorus.Section != domain.VenusChorus || length.Music.Span.Start+chorus.Start != 48 {
			t.Errorf("%s ends with %+v, %+v", length.Length, build, chorus)
		}
	}
}

// A bar of break before the loud chorus is part of it: the film does not stop
// after that bar, as it did with the two a chorus each.
func TestAFilmTakesTheWholeChorusAfterABreak(t *testing.T) {
	structure, _ := bars(120, "verse", 20, "chorus", 8, "break", 1, "chorus", 12, "outro", 4)
	lengths := domain.VenusLengths(domain.VenusByLoudness(structure, loud(56, .2, 2, .1, 24, .6, 8, .1), .1))
	if got, want := spans(lengths), "short 0-30: 15 | middle 36-82: 23 | full 0-82: 41"; got != want {
		t.Fatalf("lengths = %s, want %s", got, want)
	}
	if parts := lengths[1].Music.Parts; len(parts) != 3 || parts[2].Section != domain.VenusChorus || parts[2].End-parts[2].Start != 26 {
		t.Fatalf("the middle one's parts = %+v", parts)
	}
}

// A song of the catalog is cut and listened to by its energy; one without
// any stays as allin1 has it, and so does a highlight a person checked.
func TestTheCatalogsChorusesFollowItsEnergy(t *testing.T) {
	structure, duration := bars(120, "verse", 8, "chorus", 8, "inst", 8)
	checked := 16.0
	song := func(id, tempo, mood string) domain.VenusCatalogEntry {
		return domain.VenusCatalogEntry{ID: id, Title: id, File: id + ".mp3", Duration: duration, Mood: mood, Tempo: tempo, Pinned: true, Structure: structure}
	}
	fast, medium, slow := song("fast", domain.VenusFast, "欢快"), song("medium", domain.VenusMedium, "轻松"), song("slow", domain.VenusSlow, "静谧")
	fast.Energy = loud(16, .3, 16, .3, 16, .9)
	slow.Energy, slow.HighlightStart = fast.Energy, &checked
	songs, err := domain.NewVenusSongs(domain.VenusCatalogFile{Songs: []domain.VenusCatalogEntry{fast, medium, slow}})
	if err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]struct {
		labels    string
		highlight float64
	}{"fast": {"verse build chorus", 32}, "medium": {"verse chorus inst", 16}, "slow": {"verse build chorus", 16}} {
		if song, _ := songs.Song(id); labels(song.Structure) != want.labels || song.HighlightStart != want.highlight {
			t.Errorf("%s = %s, highlight %g; want %+v", id, labels(song.Structure), song.HighlightStart, want)
		}
	}
}
