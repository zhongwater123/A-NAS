package httpapi_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/montage"
	"github.com/zhongwater123/A-NAS/internal/montageapi"
)

// songMedia stands in for the media worker as the montage center uses it:
// every file is two minutes of audio.
type songMedia struct{}

func (songMedia) Probe(context.Context, *os.File) (ffmpegworker.Probe, error) {
	return ffmpegworker.Probe{Format: ffmpegworker.ProbeFormat{Name: "mp3", Duration: 120},
		Streams: []ffmpegworker.ProbeStream{{Type: "audio", Codec: "mp3"}}}, nil
}

func (songMedia) Audio(_ context.Context, _ *os.File, request ffmpegworker.AudioRequest) (io.ReadCloser, error) {
	return io.NopCloser(bytes.NewReader(make([]byte, 4*request.Channels*16))), nil
}

// songStructure stands in for allin1, and songExcerpt for the compute
// Worker's music operation.
type songStructure struct{}

func (songStructure) Analyze(_ context.Context, stereo, mono *os.File, whole <-chan error) (montage.Analysis, error) {
	_, _ = io.Copy(io.Discard, stereo)
	_, _ = io.Copy(io.Discard, mono)
	if err := <-whole; err != nil {
		return montage.Analysis{}, err
	}
	var downbeats []float64
	for t := 0.0; t < 120; t += 2 {
		downbeats = append(downbeats, t)
	}
	return montage.Analysis{Structure: montage.Structure{BPM: 120, Beats: downbeats, Downbeats: downbeats,
		Segments: []montage.Section{{Start: 0, End: 30, Label: "intro"}, {Start: 30, End: 90, Label: "chorus"}, {Start: 90, End: 120, Label: "outro"}}},
		Loudness: []float32{0.2, 0.3}}, nil
}

type songExcerpt struct{}

func (songExcerpt) Music(_ context.Context, request montage.MusicRequest) (montage.Selection, error) {
	start := 30.0
	if request.Start != nil {
		start = *request.Start
	}
	end := min(start+request.Target, 120)
	return montage.Selection{Tempo: 120, Bar: 2, Excerpt: [2]float64{start, end}, Seconds: end - start, Chorus: true,
		Parts: []montage.Part{{Start: 0, End: end - start, Level: "高潮", Label: "chorus", Slots: [][2]float64{{0, end - start}}}}}, nil
}

// The Product Service opens the track as the member and has the montage
// center copy it, which then plays and analyses its copy.
func TestASongComesFromTheMembersMusicLibrary(t *testing.T) {
	p := newMontageProduct(t)
	p.write(t, "private/owner/Music/Symphony.mp3", silentMP3("Symphony", 4600))
	p.write(t, "private/alice/Music/Fire.mp3", silentMP3("Fire", 4600))
	mine, others := scanMusic(t, p.owner)["Symphony"], scanMusic(t, p.alice)["Fire"]
	if mine == "" || others == "" {
		t.Fatalf("tracks = %q, %q", mine, others)
	}
	_, path := p.project(t)
	song := path + "/song"
	p.owner.refused(http.MethodGet, song, "", http.StatusNotFound, "no_song")
	// Another member's track answers as a missing one, and neither reaches
	// the montage center.
	before := len(p.asked)
	for _, track := range []string{others, "file:missing"} {
		p.owner.refused(http.MethodPut, song, `{"trackId":"`+track+`"}`, http.StatusNotFound, "not_found")
	}
	if len(p.asked) != before {
		t.Fatalf("a refused track reached the montage center: %v", p.asked[before:])
	}
	// The browser cannot say what the song is.
	var detail montage.SongDetail
	decode(t, p.owner.do(http.MethodPut, song, `{"trackId":"`+mine+`"}`, map[string]string{montageapi.SongHeader: "forged"}, http.StatusOK).Body, &detail)
	if detail.Title != "Symphony" || detail.State != montage.SongAnalyzing || detail.Transcode {
		t.Fatalf("song = %+v", detail)
	}
	if told, err := base64.StdEncoding.DecodeString(p.told.Get(montageapi.SongHeader)); err != nil || !strings.Contains(string(told), `"title":"Symphony"`) || !strings.Contains(string(told), `"trackId":"`+mine+`"`) {
		t.Fatalf("the montage center was told %q, %v", p.told, err)
	}
	p.alice.refused(http.MethodPut, song, `{"trackId":"`+others+`"}`, http.StatusNotFound, "not_found")
	p.alice.refused(http.MethodGet, song, "", http.StatusNotFound, "not_found")
	p.alice.refused(http.MethodGet, song+"/audio", "", http.StatusNotFound, "not_found")

	partial := p.owner.do(http.MethodGet, song+"/audio", "", map[string]string{"Range": "bytes=0-2"}, http.StatusPartialContent)
	if partial.Body.String() != "ID3" || partial.Header().Get("Content-Type") != "audio/mpeg" {
		t.Fatalf("audio = %q %v", partial.Body, partial.Header())
	}
	p.owner.refused(http.MethodPatch, path, `{"songStart":12}`, http.StatusConflict, "song_not_ready")
	if err := p.store.AnalyzeWaiting(t.Context()); err != nil {
		t.Fatal(err)
	}
	p.owner.do(http.MethodPatch, path, `{"songStart":12}`, nil, http.StatusOK)
	decode(t, p.owner.do(http.MethodGet, song, "", nil, http.StatusOK).Body, &detail)
	if detail.State != montage.SongReady || detail.Selection == nil || detail.Selection.Excerpt[0] != 12 || detail.DefaultStart == nil || *detail.DefaultStart != 30 {
		t.Fatalf("song = %+v", detail)
	}
}
