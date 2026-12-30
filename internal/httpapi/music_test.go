package httpapi_test

import (
	"context"
	"encoding/binary"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/music"
	"github.com/zhongwater123/A-NAS/internal/openapitest"
)

// silentMP3 is an ID3v2.3 title followed by silent MPEG-1 Layer III frames.
func silentMP3(title string, frames int) []byte {
	body := []byte("TIT2")
	body = binary.BigEndian.AppendUint32(body, uint32(len(title)+1))
	body = append(append(body, 0, 0, 3), title...)
	size := len(body)
	file := append([]byte{'I', 'D', '3', 3, 0, 0, byte(size >> 21 & 0x7f), byte(size >> 14 & 0x7f), byte(size >> 7 & 0x7f), byte(size & 0x7f)}, body...)
	for range frames {
		frame := make([]byte, 417)
		copy(frame, []byte{0xff, 0xfb, 0x90, 0x00})
		file = append(file, frame...)
	}
	return file
}

type contractClient struct {
	t       *testing.T
	handler http.Handler
	cookie  *http.Cookie
	csrf    string
	// forwardedFor is the LAN address the client signed in from, which its
	// requests keep coming from through Caddy (ADR 0012).
	forwardedFor string
}

// request makes a request of the client: its session, CSRF token and
// address, a body declared JSON unless headers say otherwise.
func (c *contractClient) request(method, path, body string, headers map[string]string) *http.Request {
	request := httptest.NewRequest(method, "http://127.0.0.1:8080"+path, strings.NewReader(body))
	if c.cookie != nil {
		request.AddCookie(c.cookie)
	}
	if body != "" {
		request.Header.Set("Content-Type", "application/json")
	}
	if method != http.MethodGet && c.csrf != "" {
		request.Header.Set("X-CSRF-Token", c.csrf)
	}
	if c.forwardedFor != "" {
		request.Header.Set("X-Forwarded-For", c.forwardedFor)
	}
	for name, value := range headers {
		request.Header.Set(name, value)
	}
	return request
}

// do sends a request, checks its status and validates request and response
// against the OpenAPI contract.
func (c *contractClient) do(method, path, body string, headers map[string]string, want int) *httptest.ResponseRecorder {
	c.t.Helper()
	newRequest := func() *http.Request { return c.request(method, path, body, headers) }
	recorder := httptest.NewRecorder()
	c.handler.ServeHTTP(recorder, newRequest())
	if recorder.Code != want {
		c.t.Fatalf("%s %s status = %d, want %d; body=%s", method, path, recorder.Code, want, recorder.Body.String())
	}
	if want == http.StatusForbidden {
		// A client without a CSRF token expects the guard's refusal of its
		// write; any other expects the operation's own.
		forged := method != http.MethodGet && c.csrf == ""
		if code := answerCode(recorder); (code == "csrf_failed") != forged || code == "password_change_required" {
			c.t.Fatalf("%s %s was refused as %q, which is not the refusal this test is about; body=%s", method, path, code, recorder.Body.String())
		}
	}
	if guardAnswer(recorder) {
		return recorder
	}
	openapitest.Check(c.t, newRequest(), recorder)
	return recorder
}

// openMusic opens a music library in p.dir.
func (p *contentProduct) openMusic(t *testing.T) *music.Service {
	t.Helper()
	store, err := music.OpenSQLite(filepath.Join(p.dir, "music.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	library := music.New(store, filepath.Join(p.dir, "covers"), p.files, p.accounts, music.Options{Worker: decodingWorker{}})
	t.Cleanup(library.Close)
	return library
}

const musicPath = "/api/v1/music"

// scanMusic scans the member's library and returns its tracks' IDs by title.
func scanMusic(t *testing.T, client contentClient) map[string]string {
	t.Helper()
	client.do(http.MethodPost, musicPath+"/library/scan", "", nil, http.StatusAccepted)
	var status music.Status
	waitForContent(t, "the music scan", func() bool {
		decode(t, client.do(http.MethodGet, musicPath+"/library", "", nil, http.StatusOK).Body, &status)
		return status.Scan.State == "idle"
	})
	var library music.Library
	decode(t, client.do(http.MethodGet, musicPath+"/tracks", "", nil, http.StatusOK).Body, &library)
	if status.Tracks != len(library.Items) {
		t.Fatalf("library status = %+v, tracks = %+v", status, library.Items)
	}
	tracks := map[string]string{}
	for _, track := range library.Items {
		tracks[track.Title] = track.ID
	}
	return tracks
}

func TestTheMusicLibraryPlaysAndKeepsWhatAMemberDoes(t *testing.T) {
	p := newContentProduct(t, files.Options{}, func(p *contentProduct, to *httpapi.ProductDependencies) { to.Music = p.openMusic(t) })
	p.write(t, "shared/Music/song.mp3", silentMP3("Song", 40))
	p.write(t, "shared/Music/lossless.ape", []byte("MAC "))
	tracks := scanMusic(t, p.owner)
	song, lossless := tracks["Song"], tracks["Lossless"]
	if len(tracks) != 2 || song == "" || lossless == "" {
		t.Fatalf("tracks = %v", tracks)
	}

	// A browser plays the one as it is, with Range, and the other decoded
	// from where it asks, without.
	partial := p.owner.do(http.MethodGet, musicPath+"/tracks/"+song+"/stream", "", map[string]string{"Range": "bytes=0-2"}, http.StatusPartialContent)
	if partial.Body.String() != "ID3" || partial.Header().Get("Content-Type") != "audio/mpeg" {
		t.Errorf("range of the song = %q %v", partial.Body, partial.Header())
	}
	decoded := p.owner.do(http.MethodGet, musicPath+"/tracks/"+lossless+"/stream?start=12.5", "", map[string]string{"Range": "bytes=0-"}, http.StatusOK)
	if decoded.Body.String() != "fLaC from 12.5" || decoded.Header().Get("Content-Type") != "audio/flac" || decoded.Header().Get("Accept-Ranges") != "none" {
		t.Errorf("decoded track = %q %v", decoded.Body, decoded.Header())
	}
	const cover = musicPath + "/covers/0123456789abcdef0123456789abcdef"
	p.owner.refused(http.MethodGet, musicPath+"/tracks/"+lossless+"/stream?start=999", "", http.StatusUnprocessableEntity, "validation_failed")
	p.owner.refused(http.MethodGet, musicPath+"/tracks/"+lossless+"/stream?start=-1", "", http.StatusBadRequest, "invalid_request")
	p.owner.refused(http.MethodGet, musicPath+"/tracks/file:missing/stream", "", http.StatusNotFound, "not_found")
	p.owner.refused(http.MethodGet, musicPath+"/tracks/"+song+"/lyrics", "", http.StatusNotFound, "not_found")
	p.owner.refused(http.MethodGet, cover, "", http.StatusNotFound, "not_found")
	p.owner.refused(http.MethodGet, cover+"?size=huge", "", http.StatusBadRequest, "invalid_request")

	// listed is the track IDs on a list of the member's.
	listed := func(client contentClient, list string) []string {
		t.Helper()
		var answer struct {
			Items []struct {
				TrackID string `json:"trackId"`
			} `json:"items"`
		}
		decode(t, client.do(http.MethodGet, musicPath+list, "", nil, http.StatusOK).Body, &answer)
		ids := []string{}
		for _, item := range answer.Items {
			ids = append(ids, item.TrackID)
		}
		return ids
	}
	p.owner.do(http.MethodPut, musicPath+"/favorites/"+song, "", nil, http.StatusNoContent)
	p.owner.do(http.MethodPost, musicPath+"/plays", `{"trackId":"`+song+`"}`, nil, http.StatusNoContent)
	for _, list := range []string{"/favorites", "/recent"} {
		if mine, others := listed(p.owner, list), listed(p.alice, list); !slices.Equal(mine, []string{song}) || len(others) != 0 {
			t.Errorf("%s = %v, another member's %v", list, mine, others)
		}
	}
	p.owner.do(http.MethodDelete, musicPath+"/favorites/"+song, "", nil, http.StatusNoContent)
	p.owner.do(http.MethodDelete, musicPath+"/recent", "", nil, http.StatusNoContent)
	if favorites, recent := listed(p.owner, "/favorites"), listed(p.owner, "/recent"); len(favorites)+len(recent) != 0 {
		t.Errorf("after removing them: favorites %v, recent %v", favorites, recent)
	}

	var playlist music.Playlist
	decode(t, p.owner.do(http.MethodPost, musicPath+"/playlists", `{"name":"Mix","trackIds":["`+song+`"]}`, nil, http.StatusCreated).Body, &playlist)
	path, made := musicPath+"/playlists/"+playlist.ID, playlist.UpdatedAt.Format(time.RFC3339Nano)
	decode(t, p.owner.do(http.MethodPost, path+"/tracks", `{"trackIds":["`+lossless+`"]}`, nil, http.StatusOK).Body, &playlist)
	// The order of a list another browser has added to is not saved.
	p.owner.refused(http.MethodPatch, path, `{"trackIds":[],"updatedAt":"`+made+`"}`, http.StatusConflict, "playlist_changed")
	p.owner.refused(http.MethodPost, path+"/tracks", `{"trackIds":[""]}`, http.StatusUnprocessableEntity, "validation_failed")
	p.owner.refused(http.MethodPatch, path, `{"name":" "}`, http.StatusUnprocessableEntity, "validation_failed")
	var playlists struct {
		Items []music.Playlist `json:"items"`
	}
	decode(t, p.owner.do(http.MethodGet, musicPath+"/playlists", "", nil, http.StatusOK).Body, &playlists)
	if len(playlists.Items) != 1 || !reflect.DeepEqual(playlists.Items[0], playlist) || playlist.Name != "Mix" || !slices.Equal(playlist.TrackIDs, []string{song, lossless}) {
		t.Fatalf("playlists = %+v, want %+v", playlists.Items, playlist)
	}
	decode(t, p.owner.do(http.MethodPatch, path, `{"name":"Evening","trackIds":[],"updatedAt":"`+playlist.UpdatedAt.Format(time.RFC3339Nano)+`"}`, nil, http.StatusOK).Body, &playlist)
	if playlist.Name != "Evening" || len(playlist.TrackIDs) != 0 {
		t.Fatalf("changed playlist = %+v", playlist)
	}
	p.owner.do(http.MethodDelete, path, "", nil, http.StatusNoContent)
	p.owner.refused(http.MethodDelete, path, "", http.StatusNotFound, "not_found")

	const sources = musicPath + "/sources"
	p.owner.refused(http.MethodPut, sources, `{"custom":true,"items":[{"spaceId":"space:unknown"}]}`, http.StatusNotFound, "not_found")
	var folders music.Sources
	decode(t, p.owner.do(http.MethodPut, sources, `{"custom":true,"items":[{"spaceId":"`+p.shared.ID+`"}]}`, nil, http.StatusOK).Body, &folders)
	if !folders.Custom || len(folders.Items) != 1 || folders.Items[0].SpaceID != p.shared.ID {
		t.Fatalf("chosen sources = %+v", folders)
	}
	p.owner.do(http.MethodPut, sources, `{"custom":false}`, nil, http.StatusOK)
	decode(t, p.owner.do(http.MethodGet, sources, "", nil, http.StatusOK).Body, &folders)
	if folders.Custom {
		t.Fatalf("default sources = %+v", folders)
	}
}

// decodingWorker stands in for the media worker: an APE file probes as a
// one-minute song, and decoding answers with where it started.
type decodingWorker struct{ ffmpegworker.Worker }

func (decodingWorker) Probe(context.Context, *os.File) (ffmpegworker.Probe, error) {
	return ffmpegworker.Probe{Format: ffmpegworker.ProbeFormat{Name: "ape", Duration: 60, Tags: map[string]string{"title": "Lossless"}}}, nil
}

func (decodingWorker) Audio(_ context.Context, _ *os.File, request ffmpegworker.AudioRequest) (io.ReadCloser, error) {
	return io.NopCloser(strings.NewReader("fLaC from " + strconv.FormatFloat(request.Start, 'f', -1, 64))), nil
}
