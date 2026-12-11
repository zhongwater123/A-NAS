package app

import (
	"encoding/json"
	"errors"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"strings"

	"github.com/go-audio/audio"
	"github.com/go-audio/wav"
	"github.com/google/renameio/v2"

	"github.com/zhongwater123/A-NAS/internal/atomicfile"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// The demo catalog stands in for the licensed songs where none are
// installed: development and its Fake preview, and the tests. Its songs are
// click tracks made here, a click on every beat and a higher one on every
// downbeat, with the structure they were made to.

// demoSong is a demo song: its tempo in beats a minute, and its sections in
// bars of four beats.
type demoSong struct {
	id, title, mood, tempo string
	bpm                    float64
	pinned                 bool
	legacyFingerprint      string
}

// The last column is each song's fingerprint in its historical version, so
// that unchanged demos keep their IDs. Never update a value to match new
// content; delete the whole value once no data volume needs it.
var demoSongs = []demoSong{
	{"demo-fast", "演示·快", "欢快", domain.VenusFast, 140, true, "031fb1ef1597685faebf2895ffb6ccf89c749ace97cb41d994456688811c9553"},
	{"demo-medium", "演示·中", "轻松", domain.VenusMedium, 110, true, "b49ddddaba0cba6f60bccff732a66c647a9d7d1c59f1cc35586f80ea93be65f8"},
	{"demo-slow", "演示·慢", "静谧", domain.VenusSlow, 80, true, "c5c62ece297e68fb6fda23c9044ceff82605d0f87e54ca6f5b2af976862561aa"},
	{"demo-nature", "演示·自然", "自然", "", 90, false, "91951436bb07e6e2be0075efc8efc46487803a1d41acd6eee5e123a0b2674c06"},
}

// demoSections are every demo song's sections, in bars.
var demoSections = []struct {
	label string
	bars  int
}{{"intro", 2}, {"verse", 6}, {"chorus", 6}, {"verse", 4}, {"chorus", 6}, {"outro", 2}}

const demoRate = 8000

// WriteDemoCatalog installs the demo catalog in dir unless another catalog
// is there; a demo catalog there is written again, as this version makes
// it.
func WriteDemoCatalog(dir string) error {
	switch data, err := os.ReadFile(filepath.Join(dir, CatalogFile)); {
	case errors.Is(err, fs.ErrNotExist):
	case err != nil:
		return err
	default:
		var installed domain.VenusCatalogFile
		if json.Unmarshal(data, &installed) != nil || !demo(installed) {
			return nil
		}
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	stage, err := os.MkdirTemp(dir, ".demo-")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(stage) }()
	var catalog domain.VenusCatalogFile
	for _, song := range demoSongs {
		structure, duration := demoStructure(song.bpm)
		wavPath := filepath.Join(stage, song.id+".wav")
		if err := writeDemoWAV(wavPath, structure, duration); err != nil {
			return err
		}
		hash, err := catalogAudioHash(wavPath)
		if err != nil {
			return err
		}
		entry := domain.VenusCatalogEntry{ID: song.id, Title: song.title, Duration: duration,
			Mood: song.mood, Tempo: song.tempo, Pinned: song.pinned, Structure: structure}
		entry.ID = song.catalogID(entry, hash)
		entry.File = entry.ID + ".wav"
		if err := os.Rename(wavPath, filepath.Join(dir, entry.File)); err != nil {
			return err
		}
		catalog.Songs = append(catalog.Songs, entry)
	}
	data, err := json.MarshalIndent(catalog, "", " ")
	if err != nil {
		return err
	}
	return atomicfile.Write(filepath.Join(dir, CatalogFile), data, 0o600)
}

func (song demoSong) catalogID(entry domain.VenusCatalogEntry, audioSHA string) string {
	// Existing demos retain their IDs only for the exact historical audio and timing.
	fingerprint := demoFingerprint(entry, audioSHA)
	if fingerprint == song.legacyFingerprint {
		return song.id
	}
	return song.id + "-" + fingerprint[:32]
}

// demo reports whether an installed catalog is a demo catalog: every song
// is one of its click tracks.
func demo(installed domain.VenusCatalogFile) bool {
	for _, song := range installed.Songs {
		if !strings.HasPrefix(song.ID, "demo-") {
			return false
		}
	}
	return len(installed.Songs) > 0
}

func demoStructure(bpm float64) (videocutcompute.Structure, float64) {
	beat := 60 / bpm
	round := func(t float64) float64 { return math.Round(t*100) / 100 }
	structure := videocutcompute.Structure{Model: "demo", BPM: bpm}
	at := 0
	for _, section := range demoSections {
		start := at
		for range section.bars {
			for i := range 4 {
				t := round(float64(at) * beat)
				structure.Beats = append(structure.Beats, t)
				if i == 0 {
					structure.Downbeats = append(structure.Downbeats, t)
				}
				at++
			}
		}
		structure.Segments = append(structure.Segments, videocutcompute.Section{
			Start: round(float64(start) * beat), End: round(float64(at) * beat), Label: section.label})
	}
	return structure, round(float64(at) * beat)
}

// writeDemoWAV writes the clicks at path as a mono 16-bit WAV, in place
// of the file there once it is whole.
func writeDemoWAV(path string, structure videocutcompute.Structure, duration float64) error {
	samples := make([]int, int(duration*demoRate))
	click := func(at, pitch float64) {
		first := int(at * demoRate)
		for i := 0; i < demoRate/20 && first+i < len(samples); i++ {
			t := float64(i) / demoRate
			samples[first+i] += int(9000 * math.Exp(-t*60) * math.Sin(2*math.Pi*pitch*t))
		}
	}
	for _, beat := range structure.Beats {
		pitch := 880.0
		if domain.OnBeat(structure.Downbeats, beat) {
			pitch = 1760
		}
		click(beat, pitch)
	}
	// renameio, as atomicfile uses, fills a temporary file beside path and
	// renames it into place; the encoder seeks back to write the header, so
	// it takes the file rather than bytes. The demo catalog is made again
	// when it is lost, so the directory is not synced (atomicfile.WriteCache).
	file, err := renameio.NewPendingFile(path, renameio.WithTempDir(filepath.Dir(path)), renameio.WithStaticPermissions(0o600))
	if err != nil {
		return err
	}
	defer func() { _ = file.Cleanup() }()
	encoder := wav.NewEncoder(file, demoRate, 16, 1, 1)
	err = encoder.Write(&audio.IntBuffer{Format: &audio.Format{NumChannels: 1, SampleRate: demoRate}, Data: samples, SourceBitDepth: 16})
	if err = errors.Join(err, encoder.Close()); err != nil {
		return err
	}
	return file.CloseAtomicallyReplace()
}

// demoFingerprint identifies a demo song's audio and timing.
func demoFingerprint(entry domain.VenusCatalogEntry, audioSHA string) string {
	return digest(audioSHA, digest(digestJSON(entry.Duration), digestJSON(entry.Structure)))
}
