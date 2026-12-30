package domain

import (
	"errors"
	"fmt"
	"math"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// The built-in catalog (docs/architecture/venus-start-prepare.md, 设置与曲库):
// 10 to 20 songs, each with its mood, whether the page shows it without
// opening 音乐库, and allin1's structure worked out offline. The songs are
// licensed for the NAS, not for the public repository, so the catalog is
// installed next to the store (docs/runbooks/install-videocut-catalog.md) rather
// than built in; VenusCatalogFile is what is installed.

// MaxVenusCatalogSongs bounds the catalog (VideoCutCatalog.songs).
const MaxVenusCatalogSongs = 20

// The tempos of the three songs the page shows (固定显示): one each.
const (
	VenusFast   = "fast"
	VenusMedium = "medium"
	VenusSlow   = "slow"
)

var venusTempos = []string{VenusFast, VenusMedium, VenusSlow}

// VenusMoods are the five categories of the catalog's songs, in the order
// 音乐库 groups them (M4-1, PRD A.1).
var VenusMoods = []string{"动感", "欢快", "轻松", "静谧", "自然"}

// venusPinnedMoods are the categories of the three songs the page shows, by
// tempo: 欢快, 轻松 and 静谧.
var venusPinnedMoods = map[string]string{VenusFast: "欢快", VenusMedium: "轻松", VenusSlow: "静谧"}

// ErrVenusCatalog reports a catalog file VideoCut will not serve.
var ErrVenusCatalog = errors.New("the song catalog is not valid")

// VenusCatalogFile is the catalog as installed: catalog.json beside the
// songs' files.
type VenusCatalogFile struct {
	// Default is the song a new project starts with; without it the fast one
	// the page shows.
	Default string              `json:"default,omitempty"`
	Songs   []VenusCatalogEntry `json:"songs"`
}

// VenusCatalogEntry is one song as installed.
type VenusCatalogEntry struct {
	ID       string  `json:"id"`
	Title    string  `json:"title"`
	File     string  `json:"file"`
	Duration float64 `json:"duration"`
	Mood     string  `json:"mood"`
	Pinned   bool    `json:"pinned"`
	// Tempo is fast, medium or slow: one each among the pinned songs.
	Tempo string `json:"tempo,omitempty"`
	// HighlightStart, when given, is the highlight a person checked
	// (高潮起点人工核对); it must be on a beat. Without it VenusHighlight.
	HighlightStart *float64                  `json:"highlightStart,omitempty"`
	Structure      videocutcompute.Structure `json:"structure"`
	// Energy samples the whole recording at equal intervals: the film page's
	// waveform, and what VenusByLoudness finds the choruses by. Keep the
	// curve out of Structure, which is part of the generation key.
	Energy []float64 `json:"energy,omitempty"`
}

// VenusCatalogSong is a song as the catalog shows it (VideoCutCatalogSong).
type VenusCatalogSong struct {
	ID             string  `json:"id"`
	Title          string  `json:"title"`
	Duration       float64 `json:"duration"`
	Mood           string  `json:"mood"`
	HighlightStart float64 `json:"highlightStart"`
	Pinned         bool    `json:"pinned"`
}

// VenusCatalogItem is an aspect (VideoCutCatalogItem).
type VenusCatalogItem struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

// VenusCatalogStyle is a style preset (VideoCutCatalogStyle). One not Open
// is shown as 未开放: no project can choose it, and one that chose it before
// is planned as the default (VenusOpenStyle).
type VenusCatalogStyle struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Open  bool   `json:"open"`
}

// VenusCatalogDefaults are what a new project starts with.
type VenusCatalogDefaults struct {
	Song   string `json:"song"`
	Aspect string `json:"aspect"`
	Style  string `json:"style"`
}

// VenusCatalog is the catalog as the page reads it (VideoCutCatalog).
type VenusCatalog struct {
	Songs    []VenusCatalogSong   `json:"songs"`
	Aspects  []VenusCatalogItem   `json:"aspects"`
	Styles   []VenusCatalogStyle  `json:"styles"`
	Defaults VenusCatalogDefaults `json:"defaults"`
}

// The aspects (M4-2) and style presets (M4-4) of the catalog. Which styles
// are open is said here alone: the server and the page both go by it. Only
// 智能推荐 is, as the others' effect was never compared on real footage
// (docs/decisions/2026-12-30-venus-styles-not-open.md).
var (
	VenusAspects = []VenusCatalogItem{{VenusLandscape, "横屏 16:9"}, {VenusPortrait, "竖屏 9:16"}}
	VenusStyles  = []VenusCatalogStyle{
		{ID: VenusStyleSmart, Label: "智能推荐", Open: true},
		{ID: VenusStylePeople, Label: "人物优先"},
		{ID: VenusStyleScenery, Label: "风景优先"},
		{ID: VenusStyleChronological, Label: "时间顺序"},
	}
)

// VenusBuiltinSong is a song of the catalog with what a project needs of it.
type VenusBuiltinSong struct {
	VenusCatalogSong
	File      string
	Span      VenusSpan
	Structure videocutcompute.Structure
	energy    []float64
}

// ProjectSong is the song as a project's settings name it.
func (s VenusBuiltinSong) ProjectSong() *VenusSong {
	duration, highlight := s.Duration, s.HighlightStart
	return &VenusSong{Source: VenusSongBuiltin, ID: s.ID, Title: s.Title, Duration: &duration, Status: VenusSongReady,
		HighlightStart: &highlight}
}

// The sources and states of a project's song (VideoCutProjectSong).
const (
	VenusSongBuiltin   = "builtin"
	VenusSongImported  = "imported"
	VenusSongAnalysing = "analysing"
	VenusSongReady     = "ready"
	VenusSongUnusable  = "unusable"
)

// VenusSongs is a catalog checked and ready to serve.
type VenusSongs struct {
	songs   []VenusBuiltinSong
	byID    map[string]int
	initial string
}

var venusSongID = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

var venusSongFormats = []string{".mp3", ".m4a", ".wav", ".flac"}

// NewVenusSongs checks an installed catalog: 1 to 20 songs, each with a
// file of its own beside catalog.json, one of the five moods, a span a film
// can be cut to and a highlight on a beat; three pinned, one of each tempo,
// 欢快 fast, 轻松 medium and 静谧 slow. The songs stay in the order they are
// listed, pinned or not.
func NewVenusSongs(file VenusCatalogFile) (*VenusSongs, error) {
	if len(file.Songs) == 0 || len(file.Songs) > MaxVenusCatalogSongs {
		return nil, fmt.Errorf("%w: it has %d songs, not 1 to %d", ErrVenusCatalog, len(file.Songs), MaxVenusCatalogSongs)
	}
	catalog := &VenusSongs{byID: map[string]int{}}
	pinned := map[string]string{} // the song of each tempo
	files := map[string]bool{}
	for _, entry := range file.Songs {
		song, err := builtinSong(entry)
		if err != nil {
			return nil, err
		}
		if _, seen := catalog.byID[entry.ID]; seen || files[entry.File] {
			return nil, fmt.Errorf("%w: song %q is listed twice", ErrVenusCatalog, entry.ID)
		}
		catalog.byID[entry.ID], files[entry.File] = len(catalog.songs), true
		catalog.songs = append(catalog.songs, song)
		if !entry.Pinned {
			continue
		}
		if !slices.Contains(venusTempos, entry.Tempo) || pinned[entry.Tempo] != "" {
			return nil, fmt.Errorf("%w: pinned song %q needs a tempo of its own among fast, medium and slow", ErrVenusCatalog, entry.ID)
		}
		if want := venusPinnedMoods[entry.Tempo]; song.Mood != want {
			return nil, fmt.Errorf("%w: the %s pinned song %q is %s, not %s", ErrVenusCatalog, entry.Tempo, entry.ID, song.Mood, want)
		}
		pinned[entry.Tempo] = entry.ID
	}
	if len(pinned) != len(venusTempos) {
		return nil, fmt.Errorf("%w: it pins %d songs, not one fast, one medium and one slow", ErrVenusCatalog, len(pinned))
	}
	catalog.initial = pinned[VenusFast]
	if file.Default != "" {
		if _, ok := catalog.byID[file.Default]; !ok {
			return nil, fmt.Errorf("%w: the default song %q is not listed", ErrVenusCatalog, file.Default)
		}
		catalog.initial = file.Default
	}
	return catalog, nil
}

func builtinSong(entry VenusCatalogEntry) (VenusBuiltinSong, error) {
	invalid := func(why string) (VenusBuiltinSong, error) {
		return VenusBuiltinSong{}, fmt.Errorf("%w: song %q %s", ErrVenusCatalog, entry.ID, why)
	}
	switch {
	case !venusSongID.MatchString(entry.ID):
		return invalid("needs an id of lowercase letters, digits and dashes")
	case strings.TrimSpace(entry.Title) == "" || utf8.RuneCountInString(entry.Title) > VenusMaxSongTitle:
		return invalid("needs a title of at most 200 characters")
	case entry.File != filepath.Base(entry.File) || strings.HasPrefix(entry.File, ".") ||
		!slices.Contains(venusSongFormats, strings.ToLower(filepath.Ext(entry.File))):
		return invalid("needs an MP3, M4A, WAV or FLAC file beside catalog.json")
	case !(entry.Duration >= venusMinPart && entry.Duration <= VenusMaxSongSeconds):
		return invalid("needs to last 1 second to 8 minutes")
	case !slices.Contains(VenusMoods, strings.TrimSpace(entry.Mood)):
		return invalid("needs a mood of 动感, 欢快, 轻松, 静谧 or 自然")
	case entry.Tempo != "" && !slices.Contains(venusTempos, entry.Tempo):
		return invalid("has a tempo other than fast, medium or slow")
	}
	downbeats := sortedPositive(entry.Structure.Downbeats)
	if len(downbeats) < 2 || downbeats[1] > entry.Duration {
		return invalid("needs at least two downbeats within the recording")
	}
	if len(entry.Energy) > 10000 {
		return invalid("has more than 10000 energy samples")
	}
	for _, sample := range entry.Energy {
		if !(sample >= 0 && sample <= 1) {
			return invalid("has energy outside 0 to 1")
		}
	}
	structure := VenusByLoudness(entry.Structure, entry.Energy, entry.Duration/float64(max(len(entry.Energy), 1)))
	highlight := VenusHighlight(structure, entry.Duration)
	if entry.HighlightStart != nil {
		highlight = *entry.HighlightStart
		if !OnBeat(entry.Structure.Beats, highlight) || highlight < 0 || highlight >= entry.Duration {
			return invalid("has a highlight that is not on a beat within the song")
		}
	}
	song := VenusBuiltinSong{File: entry.File, Span: VenusSpan{End: entry.Duration}, Structure: structure, energy: entry.Energy}
	song.ID, song.Title, song.Duration = entry.ID, strings.TrimSpace(entry.Title), entry.Duration
	song.Mood, song.HighlightStart, song.Pinned = strings.TrimSpace(entry.Mood), highlight, entry.Pinned
	return song, nil
}

// Catalog is the catalog as the page reads it.
func (c *VenusSongs) Catalog() VenusCatalog {
	songs := make([]VenusCatalogSong, len(c.songs))
	for i, song := range c.songs {
		songs[i] = song.VenusCatalogSong
	}
	// The first visible song must be the one new projects select, including
	// installations that explicitly configured a different default.
	if at := c.byID[c.initial]; at > 0 {
		first := songs[at]
		copy(songs[1:at+1], songs[:at])
		songs[0] = first
	}
	return VenusCatalog{Songs: songs, Aspects: VenusAspects, Styles: VenusStyles,
		Defaults: VenusCatalogDefaults{Song: c.initial, Aspect: VenusLandscape, Style: VenusStyleSmart}}
}

// Song is the song of the catalog with id.
func (c *VenusSongs) Song(id string) (VenusBuiltinSong, bool) {
	if c == nil {
		return VenusBuiltinSong{}, false
	}
	i, ok := c.byID[id]
	if !ok {
		return VenusBuiltinSong{}, false
	}
	return c.songs[i], true
}

// SongStructure is VenusStructureOf with the waveform of the part of the
// recording the film plays: Energy covers From to To. An imported song and a
// catalog built without energy have none.
func (c *VenusSongs) SongStructure(song VenusSong, music VenusMusic) VenusSongStructure {
	answer := VenusStructureOf(song, music)
	track, ok := c.Song(song.ID)
	if !ok || song.Source != VenusSongBuiltin || len(track.energy) == 0 ||
		!(answer.From >= 0 && answer.From < answer.To && answer.To <= track.Duration) {
		return answer
	}
	count := len(track.energy)
	first := int(math.Floor(answer.From / track.Duration * float64(count)))
	end := int(math.Ceil(answer.To / track.Duration * float64(count)))
	answer.Energy = slices.Clone(track.energy[first:end])
	answer.EnergyStep = track.Duration / float64(count)
	return answer
}

// Initial is the song a new project starts with.
func (c *VenusSongs) Initial() VenusBuiltinSong {
	song, _ := c.Song(c.initial)
	return song
}

// VenusStyle reports whether a project can choose style: an open preset of
// the catalog, or custom.
func VenusStyle(style string) bool {
	return style == VenusStyleCustom || VenusOpenStyle(style) == style
}

// VenusOpenStyle is the preset a project whose settings name style is planned
// by: style itself while it is open, else 智能推荐, the default.
func VenusOpenStyle(style string) string {
	if slices.ContainsFunc(VenusStyles, func(item VenusCatalogStyle) bool { return item.Open && item.ID == style }) {
		return style
	}
	return VenusStyleSmart
}

// Limits of a song, built in or imported (docs/specs/venus-start-prepare.md,
// 配乐; the reasons in docs/architecture/videocut-music.md). An imported
// song is held to them through app's MaxSongBytes, MinSongSeconds,
// MaxSongSeconds and SongTitle, which are these.
const (
	VenusMaxSongBytes   = 100 << 20
	VenusMinSongSeconds = 30.0
	VenusMaxSongSeconds = 8 * 60.0
	VenusMaxSongTitle   = 200
)
