package domain_test

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// bars is a structure of bpm with downbeats every four beats from 0, and
// sections as label and bars.
func bars(bpm float64, sections ...any) (videocutcompute.Structure, float64) {
	beat := 60 / bpm
	structure := videocutcompute.Structure{BPM: bpm}
	at := 0
	for i := 0; i < len(sections); i += 2 {
		start := at
		for range sections[i+1].(int) * 4 {
			t := float64(at) * beat
			structure.Beats = append(structure.Beats, t)
			if at%4 == 0 {
				structure.Downbeats = append(structure.Downbeats, t)
			}
			at++
		}
		structure.Segments = append(structure.Segments, videocutcompute.Section{Start: float64(start) * beat, End: float64(at) * beat, Label: sections[i].(string)})
	}
	return structure, float64(at) * beat
}

func TestAFilmIsCutToTheFirstVerseAndTheChorusesAfterIt(t *testing.T) {
	// 120 bpm: a bar is 2 seconds.
	structure, _ := bars(120, "intro", 4, "verse", 8, "inst", 2, "chorus", 8, "chorus", 4, "verse", 8, "chorus", 8, "outro", 4)
	span, ok := domain.VenusFilmSpan(structure)
	if !ok || span != (domain.VenusSpan{Start: 8, End: 52}) {
		t.Fatalf("span = %+v %v, want the verse at 8 s to the second chorus's end at 52 s", span, ok)
	}
	// The sections allin1 finds are a little off the bar lines: the ends
	// move to the nearest downbeat.
	structure.Segments[1].Start, structure.Segments[4].End = 8.3, 51.6
	if span, _ := domain.VenusFilmSpan(structure); span != (domain.VenusSpan{Start: 8, End: 52}) {
		t.Fatalf("span = %+v, want it on the downbeats", span)
	}
}

func TestASongWithoutAVerseOrChorusTakesWhatTheSpecSays(t *testing.T) {
	structure, _ := bars(120, "chorus", 6, "verse", 8)
	if span, ok := domain.VenusFilmSpan(structure); !ok || span != (domain.VenusSpan{Start: 0, End: 12}) {
		t.Fatalf("a chorus first: %+v %v", span, ok)
	}
	structure, _ = bars(120, "intro", 10, "inst", 40)
	if span, ok := domain.VenusFilmSpan(structure); !ok || span != (domain.VenusSpan{Start: 0, End: 60}) {
		t.Fatalf("no chorus: %+v %v, want the first 60 seconds", span, ok)
	}
	if _, ok := domain.VenusFilmSpan(videocutcompute.Structure{Beats: []float64{1, 2}}); ok {
		t.Fatal("without downbeats a song cannot be used")
	}
}

func TestTheHighlightStartsOnTheBeatNearestTheFirstChorus(t *testing.T) {
	structure, duration := bars(120, "intro", 4, "verse", 8, "chorus", 8, "outro", 4)
	structure.Segments[2].Start = 24.2
	if at := domain.VenusHighlight(structure, duration); at != 24 {
		t.Fatalf("highlight = %v, want the beat at 24", at)
	}
	// Keep the chorus even when playback ends before eight seconds.
	structure, duration = bars(120, "verse", 8, "chorus", 2)
	if at := domain.VenusHighlight(structure, duration); at != duration-4 || !domain.OnBeat(structure.Beats, at) {
		t.Fatalf("highlight = %v of %v", at, duration)
	}
}

func entry(id, tempo string, pinned bool) domain.VenusCatalogEntry {
	structure, duration := bars(120, "intro", 2, "verse", 8, "chorus", 8, "outro", 2)
	mood := map[string]string{domain.VenusFast: "欢快", domain.VenusMedium: "轻松", domain.VenusSlow: "静谧"}[tempo]
	if mood == "" {
		mood = "自然"
	}
	return domain.VenusCatalogEntry{ID: id, Title: "歌 " + id, File: id + ".mp3", Duration: duration, Mood: mood,
		Tempo: tempo, Pinned: pinned, Structure: structure}
}

// The pinned songs stay where the list has them; the default one leads.
func TestTheCatalogKeepsTheOrderItsSongsAreListedIn(t *testing.T) {
	for _, c := range []struct{ initial, want string }{
		{"medium", "medium slow fast other last"},
		{"other", "other medium slow fast last"},
		{"", "fast medium slow other last"}, // without a default the fast one leads
	} {
		songs, err := domain.NewVenusSongs(domain.VenusCatalogFile{Default: c.initial, Songs: []domain.VenusCatalogEntry{
			entry("medium", domain.VenusMedium, true), entry("slow", domain.VenusSlow, true), entry("fast", domain.VenusFast, true),
			entry("other", "", false), entry("last", "", false),
		}})
		if err != nil {
			t.Fatal(err)
		}
		catalog := songs.Catalog()
		var ids []string
		for _, song := range catalog.Songs {
			ids = append(ids, song.ID)
			if found, ok := songs.Song(song.ID); !ok || found.ID != song.ID {
				t.Errorf("song %s is found as %q, %v", song.ID, found.ID, ok)
			}
		}
		if got := strings.Join(ids, " "); got != c.want || catalog.Defaults.Song != ids[0] || songs.Initial().ID != ids[0] {
			t.Errorf("default %q: songs = %s, defaults to %s and %s, want %s", c.initial, got, catalog.Defaults.Song, songs.Initial().ID, c.want)
		}
	}
}

func TestTheCatalogServesItsSongsAndDefaults(t *testing.T) {
	songs, err := domain.NewVenusSongs(domain.VenusCatalogFile{Songs: []domain.VenusCatalogEntry{
		entry("other", "", false), entry("slow", domain.VenusSlow, true), entry("fast", domain.VenusFast, true),
		entry("medium", domain.VenusMedium, true),
	}})
	if err != nil {
		t.Fatal(err)
	}
	catalog := songs.Catalog()
	var ids []string
	for _, song := range catalog.Songs {
		ids = append(ids, song.ID)
		if song.Mood == "" || song.HighlightStart != 20 || song.Duration != 40 {
			t.Fatalf("song = %+v", song)
		}
	}
	if want := "fast other slow medium"; strings.Join(ids, " ") != want {
		t.Fatalf("songs = %v, want %s", ids, want)
	}
	if catalog.Defaults.Song != "fast" || catalog.Defaults.Aspect != "16:9" || catalog.Defaults.Style != "smart" {
		t.Fatalf("defaults = %+v", catalog.Defaults)
	}
	if song, ok := songs.Song("medium"); !ok || song.Span != (domain.VenusSpan{End: 40}) {
		t.Fatalf("medium = %+v %v", song, ok)
	}
}

func TestCatalogEnergyTracksSavedSongSpan(t *testing.T) {
	fast := entry("fast", domain.VenusFast, true)
	fast.Energy = []float64{0, .25, .75, 1}
	songs, err := domain.NewVenusSongs(domain.VenusCatalogFile{Songs: []domain.VenusCatalogEntry{
		fast, entry("medium", domain.VenusMedium, true), entry("slow", domain.VenusSlow, true),
	}})
	if err != nil {
		t.Fatal(err)
	}
	track, _ := songs.Song("fast")
	song := *track.ProjectSong()
	music := domain.VenusMusic{Span: track.Span}
	full := songs.SongStructure(song, music)
	if !slices.Equal(full.Energy, fast.Energy) || full.EnergyStep != 10 {
		t.Fatalf("full song: %v every %gs", full.Energy, full.EnergyStep)
	}
	music.Span = domain.VenusSpan{Start: 10, End: 30}
	clip, err := json.Marshal(songs.SongStructure(song, music))
	if err != nil || !strings.Contains(string(clip), `"energy":[0.25,0.75]`) || !strings.Contains(string(clip), `"energyStep":10`) {
		t.Fatalf("excerpt: %s, %v", clip, err)
	}
	for _, other := range []domain.VenusSong{
		{Source: domain.VenusSongImported, ID: "fast"},
		{Source: domain.VenusSongBuiltin, ID: "medium"},
		{Source: domain.VenusSongBuiltin, ID: "gone"},
	} {
		wire, err := json.Marshal(songs.SongStructure(other, music))
		if err != nil || strings.Contains(string(wire), `"energy`) {
			t.Fatalf("unexpected energy for %v: %s, %v", other, wire, err)
		}
	}
}

func TestACatalogVideoCutCannotServeIsRefused(t *testing.T) {
	pinned := func() []domain.VenusCatalogEntry {
		return []domain.VenusCatalogEntry{entry("fast", domain.VenusFast, true), entry("medium", domain.VenusMedium, true), entry("slow", domain.VenusSlow, true)}
	}
	off := 3.3
	for name, change := range map[string]func([]domain.VenusCatalogEntry) []domain.VenusCatalogEntry{
		"negative energy": func(s []domain.VenusCatalogEntry) []domain.VenusCatalogEntry { s[0].Energy = []float64{-.1}; return s },
		"excess energy":   func(s []domain.VenusCatalogEntry) []domain.VenusCatalogEntry { s[0].Energy = []float64{1.1}; return s },
		"long energy": func(s []domain.VenusCatalogEntry) []domain.VenusCatalogEntry {
			s[0].Energy = make([]float64, 10001)
			return s
		},
		"two fast":   func(s []domain.VenusCatalogEntry) []domain.VenusCatalogEntry { s[1].Tempo = domain.VenusFast; return s },
		"two pinned": func(s []domain.VenusCatalogEntry) []domain.VenusCatalogEntry { s[2].Pinned = false; return s },
		"a path":     func(s []domain.VenusCatalogEntry) []domain.VenusCatalogEntry { s[0].File = "../fast.mp3"; return s },
		"not audio":  func(s []domain.VenusCatalogEntry) []domain.VenusCatalogEntry { s[0].File = "fast.txt"; return s },
		"the same id": func(s []domain.VenusCatalogEntry) []domain.VenusCatalogEntry {
			return append(s, entry("fast", "", false))
		},
		"no mood":       func(s []domain.VenusCatalogEntry) []domain.VenusCatalogEntry { s[0].Mood = " "; return s },
		"another mood":  func(s []domain.VenusCatalogEntry) []domain.VenusCatalogEntry { s[0].Mood = "温暖"; return s },
		"a pinned mood": func(s []domain.VenusCatalogEntry) []domain.VenusCatalogEntry { s[0].Mood = "动感"; return s },
		"off the beat":  func(s []domain.VenusCatalogEntry) []domain.VenusCatalogEntry { s[0].HighlightStart = &off; return s },
		"no downbeats": func(s []domain.VenusCatalogEntry) []domain.VenusCatalogEntry {
			s[0].Structure.Downbeats = nil
			return s
		},
		"too short":       func(s []domain.VenusCatalogEntry) []domain.VenusCatalogEntry { s[0].Duration = 0.75; return s },
		"an id with caps": func(s []domain.VenusCatalogEntry) []domain.VenusCatalogEntry { s[0].ID = "Fast"; return s },
	} {
		if _, err := domain.NewVenusSongs(domain.VenusCatalogFile{Songs: change(pinned())}); !errors.Is(err, domain.ErrVenusCatalog) {
			t.Errorf("%s: err = %v", name, err)
		}
	}
	if _, err := domain.NewVenusSongs(domain.VenusCatalogFile{Default: "other", Songs: pinned()}); !errors.Is(err, domain.ErrVenusCatalog) {
		t.Errorf("a default not listed: err = %v", err)
	}
	checked := 22.0
	songs := pinned()
	songs[0].HighlightStart = &checked
	catalog, err := domain.NewVenusSongs(domain.VenusCatalogFile{Default: "slow", Songs: songs})
	if err != nil || catalog.Catalog().Songs[0].ID != "slow" || catalog.Catalog().Songs[1].HighlightStart != 22 || catalog.Initial().ID != "slow" {
		t.Fatalf("a checked highlight and a default: %v", err)
	}
}
