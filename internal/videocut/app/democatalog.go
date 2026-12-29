package app

import (
	"encoding/json"
	"errors"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"slices"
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
}

var demoSongs = []demoSong{
	{"demo-fast", "演示·快", "欢快", domain.VenusFast, 140, true},
	{"demo-medium", "演示·中", "轻松", domain.VenusMedium, 110, true},
	{"demo-slow", "演示·慢", "静谧", domain.VenusSlow, 80, true},
	{"demo-nature", "演示·自然", "自然", "", 90, false},
	{"demo-sunrise", "演示·日出", "欢快", "", 128, false},
	{"demo-river", "演示·溪谷", "自然", "", 96, false},
	{"demo-cloud", "演示·云海", "轻松", "", 105, false},
	{"demo-road", "演示·公路", "动感", "", 132, false},
	{"demo-night", "演示·夜空", "静谧", "", 72, false},
}

// Keep the intro and first verse/chorus of the original click tracks at
// their exact offsets. Older timelines still find their entire excerpt.
// The demo now plays all 14 bars, so a small set of clips can fill it.
var demoSections = []struct {
	label string
	bars  int
}{{"intro", 2}, {"verse", 6}, {"chorus", 6}}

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
	var catalog domain.VenusCatalogFile
	for _, song := range demoSongs {
		structure, duration := demoStructure(song.bpm)
		file := song.id + ".wav"
		samples := demoSamples(structure, duration)
		if err := writeDemoWAV(filepath.Join(dir, file), samples); err != nil {
			return err
		}
		catalog.Songs = append(catalog.Songs, domain.VenusCatalogEntry{ID: song.id, Title: song.title, File: file,
			Duration: duration, Mood: song.mood, Tempo: song.tempo, Pinned: song.pinned, Structure: structure, Energy: demoEnergy(samples)})
	}
	data, err := json.MarshalIndent(catalog, "", " ")
	if err != nil {
		return err
	}
	return atomicfile.Write(filepath.Join(dir, CatalogFile), data, 0o600)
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

// demoSamples are the clicks of a song of structure, at demoRate.
func demoSamples(structure videocutcompute.Structure, duration float64) []int {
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
	return samples
}

// demoEnergy is how loud samples are every tenth of a second, 1 the loudest
// (VenusCatalogEntry.Energy), as scripts/videocut-catalog.py measures the
// licensed songs.
func demoEnergy(samples []int) []float64 {
	var energy []float64
	for window := range slices.Chunk(samples, demoRate/10) {
		sum := 0.0
		for _, sample := range window {
			sum += float64(sample) * float64(sample)
		}
		energy = append(energy, math.Sqrt(sum/float64(len(window))))
	}
	loudest := slices.Max(energy)
	for i := range energy {
		energy[i] = math.Round(energy[i]/loudest*1000) / 1000
	}
	return energy
}

// writeDemoWAV writes samples at path as a mono 16-bit WAV, in place of the
// file there once it is whole.
func writeDemoWAV(path string, samples []int) error {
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
