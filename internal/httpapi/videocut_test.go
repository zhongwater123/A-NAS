package httpapi_test

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"image"
	"image/jpeg"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/filebroker/wire"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/photoservice"
	"github.com/zhongwater123/A-NAS/internal/serviceproxy"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	videocutdb "github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocut/external"
	"github.com/zhongwater123/A-NAS/internal/videocut/protocol"
	"github.com/zhongwater123/A-NAS/internal/videocutcompute"
)

// songMedia stands in for the media worker as VideoCut uses it:
// every file is two minutes of audio.
type songMedia struct{}

func (songMedia) Probe(context.Context, *os.File) (ffmpegworker.Probe, error) {
	return ffmpegworker.Probe{Format: ffmpegworker.ProbeFormat{Name: "mp3", Duration: 120},
		Streams: []ffmpegworker.ProbeStream{{Type: "audio", Codec: "mp3"}}}, nil
}

func (songMedia) Audio(_ context.Context, _ *os.File, request ffmpegworker.AudioRequest) (io.ReadCloser, error) {
	return io.NopCloser(bytes.NewReader(make([]byte, 4*request.Channels*16))), nil
}

// shortVideos reads every file as a short video.
type shortVideos struct{}

func (shortVideos) Probe(context.Context, *os.File) (ffmpegworker.Probe, error) {
	return ffmpegworker.Probe{
		Format:  ffmpegworker.ProbeFormat{Name: "mov,mp4,m4a,3gp,3g2,mj2", Duration: 8},
		Streams: []ffmpegworker.ProbeStream{{Type: "video", Codec: "h264", PixelFormat: "yuv420p", Width: 1920, Height: 1080}},
	}, nil
}
func (shortVideos) Image(context.Context, *os.File, int) ([]byte, error) {
	return nil, ffmpegworker.ErrUnreadable
}
func (shortVideos) Frame(context.Context, *os.File, float64, int) ([]byte, error) {
	return nil, ffmpegworker.ErrUnreadable
}
func (shortVideos) Stream(context.Context, *os.File, ffmpegworker.StreamRequest) (io.ReadCloser, error) {
	return nil, ffmpegworker.ErrUnreadable
}

// TestVideoCutCenterKeepsToTheContract drives 剪辑中心 through the Product
// Service as development runs it, with the photo library's grants in the
// same process, and with its switch off.
func TestVideoCutCenterKeepsToTheContract(t *testing.T) {
	dir := t.TempDir()
	controlDB := filepath.Join(dir, "control.db")
	store, err := accounts.OpenSQLite(controlDB)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	users := accounts.NewService(store, apiCredentials{}, accounts.Options{PasswordCost: fixturePasswordCost})
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	photoService, err := photos.Open(filepath.Join(dir, "photos"), photos.Options{DisableCapacityReserve: true, Media: shortVideos{}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = photoService.Close() })
	sessions := sessionDirectory(t, controlDB)
	if err := os.Mkdir(filepath.Join(dir, "videocut"), 0o700); err != nil {
		t.Fatal(err)
	}
	// The demo catalog stands in for the licensed songs.
	if err := app.WriteDemoCatalog(filepath.Join(dir, "videocut", app.CatalogDir)); err != nil {
		t.Fatal(err)
	}
	// Jobs are queued and polled here; idleCompute fails any that runs, so a
	// request that wakes one waits for it to end.
	videoCutStore, err := app.Open(t.Context(), filepath.Join(dir, "videocut"),
		app.Options{Grants: photoservice.LocalGrants(photoService, sessions, nil, logger), Logger: logger,
			Media: songMedia{}, JobCompute: idleCompute{}, Editing: ffmpegworker.Local{}, Planner: external.FixedPlanner{},
			AssistantModel: mergeModel{}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = videoCutStore.Close() })
	// Whether the switch is on is the Product Service's answer alone.
	served := 0
	api := protocol.New(videoCutStore, logger)
	counted := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		served++
		api.ServeHTTP(w, r)
	})
	// The File Broker's part: a planning grant for the member behind the request.
	grants := &planGrants{plan: wire.PlanRegistered}
	handler := checkedProduct(t, httpapi.ProductDependencies{
		Reader: fake.NewHealthy(), DataSource: httpapi.DataSourceSimulated, Accounts: users,
		// The headers VideoCut gets are those its socket would carry.
		VideoCut: serviceproxy.Local(counted), PlanGrants: grants, Logger: logger,
		Photos: localPhotos(t, photoService, sessions),
	})
	f := &activityFixture{t: t, handler: handler, client: &contractClient{t: t, handler: handler}}
	owner := f.signIn("/api/v1/setup/admin", "owner", "correct horse battery staple", "", http.StatusCreated)
	owner.do(http.MethodPost, "/api/v1/users", `{"username":"bob","password":"bob password for testing"}`, nil, http.StatusCreated)
	bob := f.signIn("/api/v1/session", "bob", "bob password for testing", "172.18.45.21", http.StatusOK)
	owner.do(http.MethodGet, "/api/v1/videocut", "", nil, http.StatusNoContent)
	if served != 0 {
		t.Fatal("VideoCut was asked whether it is on")
	}
	anonymous := &contractClient{t: t, handler: handler}
	anonymous.do(http.MethodGet, "/api/v1/videocut", "", nil, http.StatusUnauthorized)
	anonymous.do(http.MethodGet, "/api/v1/videocut/projects", "", nil, http.StatusUnauthorized)

	// Venus's operations answer 501 until VideoCut serves them (#694); the
	// Web answers them from its MSW stand-ins meanwhile. The requests that may
	// lead to planning still register a grant behind the member's session
	// first: while the broker cannot register one they answer
	// assistant_unavailable. Generate is forwarded only to check for a
	// previous admission before the broker is asked.
	grants.err = errors.New("the File Broker is restarting")
	before := served
	for _, action := range []string{"generate", "resume", "retry"} {
		route := "/api/v1/videocut/projects/project:x/" + action
		body := ""
		if action == "generate" {
			body = `{"requestKey":"g1"}`
		}
		response := owner.do(http.MethodPost, route, body, nil, http.StatusServiceUnavailable)
		if !strings.Contains(response.Body.String(), `"assistant_unavailable"`) {
			t.Fatalf("%s without a planning grant: %s", route, response.Body.String())
		}
	}
	if served != before+1 || grants.registered != 0 {
		t.Fatal("more than the read-only generate lookup reached VideoCut without a grant")
	}
	grants.err = nil

	// The start and prepare pages (#771): a project of the files the
	// browser read, its list and state, checked against the contract.
	file := func(name string, read bool) string {
		if !read {
			return `{"name":"` + name + `","size":1000,"modifiedAt":"2026-11-20T08:00:00Z","read":false}`
		}
		return `{"name":"` + name + `","size":1000,"modifiedAt":"2026-11-20T08:00:00Z","read":true,"duration":8,"width":1920,"height":1080,"takenAt":"2026-11-02T20:00:00+08:00"}`
	}
	var project struct {
		UploadAttempt int64  `json:"uploadAttempt"`
		ID            string `json:"id"`
		Name          string `json:"name"`
		State         string `json:"state"`
		Files         []struct {
			ID string `json:"id"`
		} `json:"files"`
	}
	decode(t, owner.do(http.MethodPost, "/api/v1/videocut/projects", `{"requestKey":"k1","folderName":"周末","timeZone":"Asia/Shanghai","files":[`+file("a.mov", true)+`,`+file("b.mov", false)+`]}`, nil, http.StatusCreated).Body, &project)
	if project.State != "importing" || project.Name != "周末" || len(project.Files) != 2 {
		t.Fatalf("created %+v", project)
	}
	path := "/api/v1/videocut/projects/" + project.ID
	decode(t, owner.do(http.MethodPatch, path+"/settings", `{"name":"  春游  "}`, nil, http.StatusOK).Body, &project)
	if project.Name != "春游" {
		t.Fatal(project.Name)
	}
	owner.do(http.MethodPatch, path+"/settings", `{"name":"春游","aspect":"9:16"}`, nil, http.StatusBadRequest)
	bob.do(http.MethodPatch, path+"/settings", `{"name":"别人的项目"}`, nil, http.StatusNotFound)
	// Local import stores a picture before any of the original videos arrive.
	thumbnail := path + "/files/" + project.Files[0].ID + "/thumbnail"
	jpegType := map[string]string{"Content-Type": "image/jpeg"}
	var imageBody bytes.Buffer
	if err := jpeg.Encode(&imageBody, image.NewRGBA(image.Rect(0, 0, 32, 18)), nil); err != nil {
		t.Fatal(err)
	}
	owner.do(http.MethodGet, thumbnail, "", nil, http.StatusNotFound)
	owner.do(http.MethodPut, thumbnail, "not an image", jpegType, http.StatusBadRequest)
	owner.do(http.MethodPut, thumbnail, strings.Repeat("x", app.MaxVenusThumbnailBytes+1), jpegType, http.StatusRequestEntityTooLarge)
	bob.do(http.MethodPut, thumbnail, imageBody.String(), jpegType, http.StatusNotFound)
	owner.do(http.MethodPut, thumbnail, imageBody.String(), jpegType, http.StatusNoContent)
	owner.do(http.MethodPut, thumbnail, imageBody.String(), jpegType, http.StatusNoContent)
	bob.do(http.MethodGet, thumbnail, "", nil, http.StatusNotFound)
	saved := owner.do(http.MethodGet, thumbnail, "", nil, http.StatusOK)
	if got, err := io.ReadAll(saved.Body); err != nil || !bytes.Equal(got, imageBody.Bytes()) ||
		saved.Header().Get("Content-Type") != "image/jpeg" || saved.Header().Get("Cache-Control") != "private, max-age=31536000, immutable" {
		t.Fatalf("saved thumbnail: %d bytes, headers %v, error %v", len(got), saved.Header(), err)
	}
	// The catalog and the settings (#776, #777): 试听 by range.
	owner.do(http.MethodGet, "/api/v1/videocut/catalog", "", nil, http.StatusOK)
	// A catalog replaced may keep the id for another file: asked again each
	// time, it is 304 while the file is the same.
	catalogSong := owner.do(http.MethodGet, "/api/v1/videocut/songs/demo-slow/audio", "", map[string]string{"Range": "bytes=0-3"}, http.StatusPartialContent)
	if got := catalogSong.Header().Get("Cache-Control"); got != "private, no-cache" {
		t.Fatalf("a catalog song's Cache-Control = %q", got)
	}
	owner.do(http.MethodGet, "/api/v1/videocut/songs/demo-slow/audio", "", map[string]string{"If-None-Match": catalogSong.Header().Get("ETag")}, http.StatusNotModified)
	owner.do(http.MethodGet, "/api/v1/videocut/songs/other/audio", "", nil, http.StatusNotFound)
	owner.do(http.MethodPatch, path+"/settings", `{"builtinSong":"demo-slow","aspect":"9:16","style":"custom","styleText":"先风景后人物"}`, nil, http.StatusOK)
	owner.do(http.MethodPatch, path+"/settings", `{"length":"full"}`, nil, http.StatusOK)
	owner.do(http.MethodPatch, path+"/settings", `{"length":"full","lengthMode":"auto"}`, nil, http.StatusBadRequest)
	owner.do(http.MethodPatch, path+"/settings", `{"lengthMode":"auto"}`, nil, http.StatusOK)
	owner.do(http.MethodPatch, path+"/settings", `{"builtinSong":"other"}`, nil, http.StatusBadRequest)
	// 未开放: in the catalog, and refused as a style it does not have.
	owner.do(http.MethodPatch, path+"/settings", `{"style":"people"}`, nil, http.StatusBadRequest)
	bob.do(http.MethodPatch, path+"/settings", `{"style":"smart"}`, nil, http.StatusNotFound)
	// A song from the browser (#777), then the project's song to listen to.
	octets := map[string]string{"Content-Type": "application/octet-stream"}
	owner.do(http.MethodPost, path+"/song/import?name=%E6%88%91%E7%9A%84%E6%AD%8C.mp3", "two minutes of song", octets, http.StatusOK)
	owner.do(http.MethodGet, path+"/song/audio", "", map[string]string{"Range": "bytes=0-3"}, http.StatusPartialContent)
	// Back to a song of the catalog, kept before the imported one: the
	// browser's copy of the imported song is not taken for it.
	heard := owner.do(http.MethodGet, path+"/song/audio", "", nil, http.StatusOK)
	owner.do(http.MethodPatch, path+"/settings", `{"builtinSong":"demo-fast"}`, nil, http.StatusOK)
	owner.do(http.MethodGet, path+"/song/audio", "", map[string]string{
		"If-None-Match": heard.Header().Get("ETag"), "If-Modified-Since": heard.Header().Get("Last-Modified"),
	}, http.StatusOK)
	// The film's parts as the catalog song makes them (#852), before any
	// timeline; another member's project is not found.
	var structure domain.VenusSongStructure
	decode(t, owner.do(http.MethodGet, path+"/song", "", nil, http.StatusOK).Body, &structure)
	if structure.Song.ID != "demo-fast" || len(structure.Parts) == 0 {
		t.Fatalf("song structure = %+v", structure)
	}
	bob.do(http.MethodGet, path+"/song", "", nil, http.StatusNotFound)
	owner.do(http.MethodPost, "/api/v1/videocut/projects", `{"requestKey":"k1","folderName":"周末","files":[`+file("a.mov", true)+`,`+file("b.mov", false)+`]}`, nil, http.StatusOK)
	owner.do(http.MethodPost, "/api/v1/videocut/projects", `{"requestKey":"k1","folderName":"周末","files":[`+file("c.mov", true)+`]}`, nil, http.StatusConflict)
	owner.do(http.MethodPost, path+"/generate", `{"requestKey":"g1"}`, nil, http.StatusConflict)
	owner.do(http.MethodPost, path+"/heartbeat", "", nil, http.StatusNoContent)
	failed := `{"name":"b.mov","size":1000,"modifiedAt":"2026-11-20T08:00:00Z","read":true,"readFailed":true}`
	decode(t, owner.do(http.MethodPost, path+"/files", `{"files":[`+failed+`]}`, nil, http.StatusOK).Body, &project)
	if project.State != "pending" {
		t.Fatalf("after b failed: %+v", project)
	}
	owner.do(http.MethodPatch, path+"/selection", `{"files":[{"fileId":"`+project.Files[1].ID+`","selected":true}]}`, nil, http.StatusBadRequest)
	owner.do(http.MethodPatch, path+"/selection", `{"files":[{"fileId":"`+project.Files[0].ID+`","starred":true}]}`, nil, http.StatusOK)
	owner.do(http.MethodPost, path+"/files", `{"files":[{"name":"huge.mov","size":4294967297,"modifiedAt":"2026-11-20T08:00:00Z","read":false}]}`, nil, http.StatusUnprocessableEntity)
	owner.do(http.MethodDelete, path+"/files/"+project.Files[1].ID, "", nil, http.StatusOK)

	// Ignoring every read failure returns an empty, editable project.
	// Skipping the last usable video still deletes it.
	var draft domain.VenusProject
	decode(t, owner.do(http.MethodPost, "/api/v1/videocut/projects", `{"requestKey":"empty-draft","files":[`+failed+`,`+strings.Replace(failed, "b.mov", "c.mov", 1)+`]}`, nil, http.StatusCreated).Body, &draft)
	draftPath := "/api/v1/videocut/projects/" + draft.ID
	removePath := draftPath + "/files/" + draft.Files[0].ID
	decode(t, owner.do(http.MethodDelete, removePath+"?ignoreAllFailed=true", "", nil, http.StatusOK).Body, &draft)
	if draft.State != domain.VenusPending || draft.Files == nil || len(draft.Files) != 0 || draft.FileCount != 0 {
		t.Fatalf("after ignoring the last failure: %+v", draft)
	}
	decode(t, owner.do(http.MethodPost, draftPath+"/files", `{"files":[`+file("again.mov", true)+`]}`, nil, http.StatusOK).Body, &draft)
	owner.do(http.MethodDelete, draftPath+"/files/"+draft.Files[0].ID+"?ignoreAllFailed=true", "", nil, http.StatusConflict)
	owner.do(http.MethodDelete, draftPath+"/files/"+draft.Files[0].ID, "", nil, http.StatusNoContent)

	decode(t, owner.do(http.MethodPost, "/api/v1/videocut/projects", `{"requestKey":"cancel-draft","files":[`+file("a.mov", false)+`,`+file("b.mov", false)+`]}`, nil, http.StatusCreated).Body, &draft)
	cancelPath := "/api/v1/videocut/projects/" + draft.ID + "/cancel-import"
	cancel := `{"fileIds":["` + draft.Files[0].ID + `"]}`
	bob.do(http.MethodPost, cancelPath, cancel, nil, http.StatusNotFound)
	decode(t, owner.do(http.MethodPost, cancelPath, cancel, nil, http.StatusOK).Body, &draft)
	if len(draft.Files) != 1 || draft.Files[0].Name != "b.mov" {
		t.Fatalf("after cancelling one read: %+v", draft)
	}
	owner.do(http.MethodPost, cancelPath, cancel, nil, http.StatusOK)
	owner.do(http.MethodPost, cancelPath, `{"fileIds":["`+draft.Files[0].ID+`"]}`, nil, http.StatusNoContent)

	bob.do(http.MethodGet, path, "", nil, http.StatusNotFound)
	decode(t, owner.do(http.MethodPost, path+"/generate", `{"requestKey":"g1"}`, nil, http.StatusOK).Body, &project)
	if project.State != "uploading" || grants.registered == 0 {
		t.Fatalf("generated %+v, grants %d", project, grants.registered)
	}
	firstAttempt := project.UploadAttempt
	owner.do(http.MethodPost, path+"/cancel-import", `{"fileIds":["`+project.Files[0].ID+`"]}`, nil, http.StatusConflict)
	generateRegistrations := grants.attempted
	grants.err = errors.New("the File Broker restarted after generation was admitted")
	decode(t, owner.do(http.MethodPost, path+"/generate", `{"requestKey":"g1"}`, nil, http.StatusOK).Body, &project)
	if project.State != "uploading" || project.UploadAttempt != firstAttempt || grants.attempted != generateRegistrations {
		t.Fatalf("generate replay did not recover its attempt without asking the broker: %+v", project)
	}
	owner.do(http.MethodPost, path+"/generate", `{"requestKey":"new-key"}`, nil, http.StatusServiceUnavailable)
	if grants.attempted != generateRegistrations+1 {
		t.Fatal("a new generate request skipped the broker")
	}
	grants.err = nil
	var waiting domain.VenusProject
	decode(t, bob.do(http.MethodPost, "/api/v1/videocut/projects", `{"requestKey":"wait","files":[`+file("waiting.mov", true)+`]}`, nil, http.StatusCreated).Body, &waiting)
	blocked := bob.do(http.MethodPost, "/api/v1/videocut/projects/"+waiting.ID+"/generate", `{"requestKey":"waiting-for-upload"}`, nil, http.StatusConflict)
	var conflict struct {
		Error struct{ Code string }
	}
	decode(t, blocked.Body, &conflict)
	if conflict.Error.Code != "upload_busy" {
		t.Fatalf("upload slot conflict = %q", conflict.Error.Code)
	}
	owner.do(http.MethodPost, path+"/files", `{"files":[`+file("c.mov", true)+`]}`, nil, http.StatusConflict)
	// Uploading, there is nothing to resume (#780); a video the member does
	// not have is refused.
	owner.do(http.MethodPost, path+"/resume", "", nil, http.StatusConflict)
	owner.do(http.MethodPost, path+"/assets", `{"requestKey":"a1","assetId":"asset:none","fileId":"`+project.Files[0].ID+`"}`, nil, http.StatusUnprocessableEntity)
	if project.UploadAttempt == 0 {
		t.Fatal("the uploading response has no attempt")
	}
	leaving := path + "/heartbeat?leaving=true&uploadAttempt=" + strconv.FormatInt(project.UploadAttempt, 10)
	owner.do(http.MethodPost, path+"/heartbeat?leaving=true", "", nil, http.StatusBadRequest)
	bob.do(http.MethodPost, leaving, "", nil, http.StatusNotFound)
	owner.do(http.MethodPost, leaving, "", nil, http.StatusNoContent)
	decode(t, owner.do(http.MethodGet, path, "", nil, http.StatusOK).Body, &project)
	if project.State != "upload_interrupted" {
		t.Fatalf("after leaving: %+v", project)
	}
	owner.do(http.MethodPost, path+"/heartbeat?uploadAttempt="+strconv.FormatInt(project.UploadAttempt, 10), "", nil, http.StatusConflict)
	owner.do(http.MethodPatch, path+"/settings", `{"builtinSong":"demo-slow","aspect":"16:9","style":"smart"}`, nil, http.StatusConflict)
	oldAttempt := project.UploadAttempt
	keyed := path + "/resume?requestKey=resume-from-tab-a&uploadAttempt=" + strconv.FormatInt(oldAttempt, 10)
	decode(t, owner.do(http.MethodPost, keyed, "", nil, http.StatusOK).Body, &project)
	if project.UploadAttempt != oldAttempt+1 {
		t.Fatalf("resume changed attempt from %d to %d", oldAttempt, project.UploadAttempt)
	}
	grants.err = errors.New("the File Broker restarted after admission")
	registrations := grants.attempted
	decode(t, owner.do(http.MethodPost, keyed, "", nil, http.StatusOK).Body, &project)
	if grants.attempted != registrations {
		t.Fatal("resuming an admitted request consulted the broker")
	}
	if project.UploadAttempt != oldAttempt+1 {
		t.Fatalf("resume replay changed attempt to %d", project.UploadAttempt)
	}
	owner.do(http.MethodPost, path+"/resume?requestKey=not-admitted", "", nil, http.StatusServiceUnavailable)
	if grants.attempted != registrations+1 {
		t.Fatal("a new resume skipped the planning registrar")
	}
	grants.err = nil
	owner.do(http.MethodPost, path+"/generate", `{"requestKey":"g1"}`, nil, http.StatusConflict)
	owner.do(http.MethodPost, path+"/heartbeat?uploadAttempt="+strconv.FormatInt(project.UploadAttempt, 10), "", nil, http.StatusNoContent)
	progress := path + "/heartbeat?uploadAttempt=" + strconv.FormatInt(project.UploadAttempt, 10)
	owner.do(http.MethodPost, progress, `{"sent":4096}`, nil, http.StatusNoContent)
	owner.do(http.MethodPost, leaving, "", nil, http.StatusNoContent)
	decode(t, owner.do(http.MethodGet, path, "", nil, http.StatusOK).Body, &project)
	if project.State != "uploading" {
		t.Fatalf("after stale leaving: %+v", project)
	}
	attempt := strconv.FormatInt(project.UploadAttempt, 10)
	owner.do(http.MethodPost, path+"/heartbeat?leaving=true&uploadAttempt="+attempt, "", nil, http.StatusNoContent)
	stale := path + "/resume?requestKey=never-admitted&uploadAttempt=" + strconv.FormatInt(oldAttempt, 10)
	owner.do(http.MethodPost, stale, "", nil, http.StatusConflict)
	reselected := `{"uploadAttempt":` + attempt + `,"availableFileIds":["` + project.Files[0].ID + `"],"missingFileIds":[]}`
	manual := path + "/resume?requestKey=resume-with-files"
	owner.do(http.MethodPost, manual, reselected, nil, http.StatusOK)
	owner.do(http.MethodPost, manual, reselected, nil, http.StatusOK)
	var list struct {
		Items []struct {
			ID     string `json:"id"`
			Sample bool   `json:"sample"`
		} `json:"items"`
	}
	decode(t, owner.do(http.MethodGet, "/api/v1/videocut/projects", "", nil, http.StatusOK).Body, &list)
	if len(list.Items) != 2 || list.Items[0].ID != project.ID || !list.Items[1].Sample {
		t.Fatalf("list = %+v", list)
	}
	// The film page's events (#877): a batch is kept, once whatever its key
	// is sent again, the sample's too; another member's work is not found.
	events := `{"requestKey":"ev1","events":[{"name":"page.enter","at":"2026-12-05T09:00:00.000Z","data":{"page":"cut"}},` +
		`{"name":"shot.replace","at":"2026-12-05T09:00:02.000Z","data":{"slot":3,"sinceLast":2,"anchored":true}},{"name":"heartbeat","at":"2026-12-05T09:00:30.000Z"}]}`
	owner.do(http.MethodPost, path+"/events", events, nil, http.StatusNoContent)
	owner.do(http.MethodPost, path+"/events", events, nil, http.StatusNoContent)
	owner.do(http.MethodPost, "/api/v1/videocut/projects/sample/events", events, nil, http.StatusNoContent)
	bob.do(http.MethodPost, path+"/events", events, nil, http.StatusNotFound)
	// Deleting the sample takes it out of this member's list alone; its
	// link still reads (PRD v0.5).
	owner.do(http.MethodDelete, "/api/v1/videocut/projects/sample", "", nil, http.StatusNoContent)
	decode(t, owner.do(http.MethodGet, "/api/v1/videocut/projects", "", nil, http.StatusOK).Body, &list)
	if len(list.Items) != 1 || list.Items[0].ID != project.ID {
		t.Fatalf("list after deleting the sample = %+v", list)
	}
	owner.do(http.MethodGet, "/api/v1/videocut/projects/sample", "", nil, http.StatusOK)

	// 重试 after a failure (#852) goes back to generating, with a planning
	// grant registered first; another member's project is not found.
	failVenus(t, filepath.Join(dir, "videocut"), project.ID)
	bob.do(http.MethodPost, path+"/retry", "", nil, http.StatusNotFound)
	retryGrants := grants.registered
	decode(t, owner.do(http.MethodPost, path+"/retry", "", nil, http.StatusOK).Body, &project)
	if project.State != "generating" || grants.registered != retryGrants+1 {
		t.Fatalf("retried %+v, grants %d", project, grants.registered-retryGrants)
	}
	// The job it wakes runs on the store's scheduler and, with no videos
	// here, fails the project again: wait for it, so that it writes nothing
	// under the steps below.
	receiptWaitFor(t, func() bool {
		decode(t, owner.do(http.MethodGet, path, "", nil, http.StatusOK).Body, &project)
		return project.State == "failed"
	})
	// Only a failed project is retried: bob's still waits for the upload slot.
	bob.do(http.MethodPost, "/api/v1/videocut/projects/"+waiting.ID+"/retry", "", nil, http.StatusConflict)

	// The prepare action is available after a failure and does not ask for
	// a VNAS grant. The same project can then begin generation again.
	bob.do(http.MethodPost, path+"/prepare", "", nil, http.StatusNotFound)
	decode(t, owner.do(http.MethodPost, path+"/prepare", "", nil, http.StatusOK).Body, &project)
	if project.State != "pending" {
		t.Fatalf("returned to prepare: %+v", project)
	}
	owner.do(http.MethodPost, path+"/generate", `{"requestKey":"g-recovered"}`, nil, http.StatusOK)

	// The film page's timeline (#883): none while the film is not made; once
	// it is, the one generating wrote, with nothing to undo yet. No job runs
	// here, so the project is finished as generating finishes it. The
	// sample's is the one installed (#852 G7): none yet.
	owner.do(http.MethodGet, path+"/timeline", "", nil, http.StatusConflict)
	bob.do(http.MethodGet, path+"/timeline", "", nil, http.StatusNotFound)
	// Editing rechecks the timeline's footage against the library. Give
	// the synthetic film two actual granted assets before editing it.
	ownerID, err := users.UserIDForUsername(t.Context(), "owner")
	if err != nil {
		t.Fatal(err)
	}
	principal := photos.Principal{UserID: ownerID, Username: "owner", Admin: true}
	libraries, err := photoService.Libraries(t.Context(), principal)
	if err != nil {
		t.Fatal(err)
	}
	var private string
	for _, library := range libraries {
		if library.Kind == photos.LibraryKindPrivate {
			private = library.ID
		}
	}
	importVideo := func(name string) string {
		t.Helper()
		data := "\x00\x00\x00\x18ftypisom" + strings.Repeat("\x00", 980) + name
		asset, err := photoService.Import(t.Context(), principal, photos.ImportRequest{LibraryID: private, Name: name, Content: strings.NewReader(data)})
		if err != nil {
			t.Fatal(err)
		}
		return asset.ID
	}
	first, replacement := importVideo("a.mp4"), importVideo("c.mp4")
	finishVenus(t, filepath.Join(dir, "videocut"), project.ID, domain.VenusReady, first, replacement)
	for _, asset := range []string{first, replacement} {
		owner.do(http.MethodPost, path+"/assets", `{"requestKey":"add-`+asset+`","assetId":"`+asset+`"}`, nil, http.StatusOK)
	}
	var covered domain.VenusProject
	decode(t, owner.do(http.MethodGet, path, "", nil, http.StatusOK).Body, &covered)
	if covered.CoverFileID != "" || covered.CoverAssetID != first || covered.CoverAt == nil || *covered.CoverAt != 1 {
		t.Fatalf("made cover source: file %q, asset %q, time %v", covered.CoverFileID, covered.CoverAssetID, covered.CoverAt)
	}
	var timeline struct {
		Revision int  `json:"revision"`
		CanUndo  bool `json:"canUndo"`
		Shots    []struct {
			AssetID string `json:"assetId"`
		} `json:"shots"`
	}
	decode(t, owner.do(http.MethodGet, path+"/timeline", "", nil, http.StatusOK).Body, &timeline)
	if timeline.Revision != 1 || timeline.CanUndo || len(timeline.Shots) != 2 || timeline.Shots[1].AssetID != "asset:b" {
		t.Fatalf("timeline = %+v", timeline)
	}
	bob.do(http.MethodGet, path+"/timeline", "", nil, http.StatusNotFound)
	owner.do(http.MethodGet, "/api/v1/videocut/projects/sample/timeline", "", nil, http.StatusNotFound)
	if err := app.WriteDemoSample(filepath.Join(dir, "videocut", app.SampleDir)); err != nil {
		t.Fatal(err)
	}
	bob.do(http.MethodGet, "/api/v1/videocut/projects/sample/timeline", "", nil, http.StatusOK)

	// Editing it (#884): a slot's candidates, an edit on the revision read,
	// one step of undo and redo; an edit on a revision gone is a conflict, and
	// one the rules refuse says why. The sample's cannot be edited.
	var candidates struct {
		Items []struct {
			Beat string `json:"beat"`
		} `json:"items"`
	}
	decode(t, owner.do(http.MethodGet, path+"/slots/2/candidates", "", nil, http.StatusOK).Body, &candidates)
	if len(candidates.Items) != 1 || candidates.Items[0].Beat != "card:asset:c/1" {
		t.Fatalf("candidates = %+v", candidates)
	}
	owner.do(http.MethodGet, path+"/slots/2/candidates?distinctAssets=true", "", nil, http.StatusOK)
	owner.do(http.MethodPost, path+"/assistant", `{"text":"湖景","slot":2,"distinctAssets":true}`, nil, http.StatusOK)
	bob.do(http.MethodPost, path+"/assistant", `{"text":"湖景","slot":2,"distinctAssets":true}`, nil, http.StatusNotFound)
	owner.do(http.MethodGet, path+"/slots/9/candidates", "", nil, http.StatusNotFound)
	// The suggested tags, and a tag's pictures; the sample has none.
	owner.do(http.MethodGet, path+"/slots/2/candidates?tag=%E7%BE%8E%E9%A3%9F", "", nil, http.StatusOK)
	owner.do(http.MethodGet, path+"/slots/2/candidates?tag=food", "", nil, http.StatusBadRequest)
	owner.do(http.MethodGet, path+"/tags", "", nil, http.StatusOK)
	bob.do(http.MethodGet, path+"/tags", "", nil, http.StatusNotFound)
	bob.do(http.MethodGet, "/api/v1/videocut/projects/sample/tags", "", nil, http.StatusOK)
	bob.do(http.MethodGet, path+"/slots/2/candidates", "", nil, http.StatusNotFound)
	var stepped struct {
		Revision     int   `json:"revision"`
		CanUndo      bool  `json:"canUndo"`
		CanRedo      bool  `json:"canRedo"`
		ChangedSlots []int `json:"changedSlots"`
	}
	step := func(route, body string, status, revision int, canUndo, canRedo bool) {
		t.Helper()
		response := owner.do(http.MethodPost, path+route, body, nil, status)
		if status != http.StatusOK {
			return
		}
		decode(t, response.Body, &stepped)
		if stepped.Revision != revision || stepped.CanUndo != canUndo || stepped.CanRedo != canRedo || len(stepped.ChangedSlots) == 0 {
			t.Fatalf("%s %s = %+v", route, body, stepped)
		}
	}
	// The user may trash the source after previewing its cached frames.
	// Reject the edit, refresh the candidate pool, then retry on the same
	// revision after the source is restored.
	if _, err := photoService.Trash(t.Context(), principal, replacement); err != nil {
		t.Fatal(err)
	}
	refused := owner.do(http.MethodPost, path+"/timeline/edits", `{"baseRevision":1,"edit":{"kind":"replace","slot":2,"beat":"card:asset:c/1","from":4}}`, nil, http.StatusUnprocessableEntity)
	decode(t, refused.Body, &conflict)
	if conflict.Error.Code != "edit_refused" {
		t.Fatalf("unavailable replacement: %q", conflict.Error.Code)
	}
	decode(t, owner.do(http.MethodGet, path+"/slots/2/candidates?distinctAssets=true", "", nil, http.StatusOK).Body, &candidates)
	// The only remaining alternative is a neighbouring shot. It can be
	// reused explicitly, while the trashed source must never reappear.
	if len(candidates.Items) != 1 || candidates.Items[0].Beat != "card:"+first+"/1" {
		t.Fatalf("expected only the granted neighbour: %+v", candidates)
	}
	if _, err := photoService.Restore(t.Context(), principal, replacement); err != nil {
		t.Fatal(err)
	}
	step("/timeline/edits", `{"baseRevision":1,"edit":{"kind":"replace","slot":2,"beat":"card:asset:c/1"}}`, http.StatusOK, 2, true, false)
	step("/timeline/edits", `{"baseRevision":1,"edit":{"kind":"set_in_point","slot":1,"from":2}}`, http.StatusConflict, 0, false, false)
	step("/timeline/edits", `{"baseRevision":2,"edit":{"kind":"remove","slot":1}}`, http.StatusUnprocessableEntity, 0, false, false)
	step("/timeline/undo", `{"baseRevision":2}`, http.StatusOK, 3, false, true)
	step("/timeline/undo", `{"baseRevision":3}`, http.StatusConflict, 0, false, false)
	step("/timeline/redo", `{"baseRevision":3}`, http.StatusOK, 4, true, false)
	step("/timeline/redo", `{"baseRevision":4}`, http.StatusConflict, 0, false, false)
	step("/timeline/edits", `{"baseRevision":4,"edit":{"kind":"set_in_point","slot":1,"from":2}}`, http.StatusOK, 5, true, false)
	decode(t, owner.do(http.MethodGet, path+"/timeline", "", nil, http.StatusOK).Body, &timeline)
	if timeline.Revision != 5 || !timeline.CanUndo || timeline.Shots[1].AssetID != replacement {
		t.Fatalf("timeline after editing = %+v", timeline)
	}
	owner.do(http.MethodPost, "/api/v1/videocut/projects/sample/timeline/undo", `{"baseRevision":1}`, nil, http.StatusForbidden)
	decode(t, owner.do(http.MethodGet, "/api/v1/videocut/projects/sample/slots/1/candidates", "", nil, http.StatusOK).Body, &candidates)
	if len(candidates.Items) != 3 {
		t.Fatalf("the sample's candidates = %+v", candidates)
	}
	owner.do(http.MethodPost, "/api/v1/videocut/projects/sample/timeline/edits", `{"baseRevision":1,"edit":{"kind":"remove","slot":1}}`, nil, http.StatusForbidden)
	var assets struct {
		Items []struct {
			AssetID string `json:"assetId"`
		} `json:"items"`
	}
	decode(t, owner.do(http.MethodGet, path+"/assets", "", nil, http.StatusOK).Body, &assets)
	bob.do(http.MethodGet, path+"/assets", "", nil, http.StatusNotFound)
	decode(t, bob.do(http.MethodGet, "/api/v1/videocut/projects/sample/assets", "", nil, http.StatusOK).Body, &assets)
	if len(assets.Items) != 6 {
		t.Fatalf("the sample's videos = %+v", assets)
	}

	// The export (#886): nothing to download before the first; asked for,
	// the project is exporting, at 0 until it renders (no export runs here),
	// and the same key again answers it as it is; exporting, it cannot be
	// exported again. The sample's is rendered in advance (#852 G7): its
	// export changes nothing, and its film downloads at once.
	owner.do(http.MethodGet, path+"/film", "", nil, http.StatusNotFound)
	var exporting struct {
		State          string `json:"state"`
		ExportProgress *struct {
			Percent int  `json:"percent"`
			Queued  bool `json:"queued"`
		} `json:"exportProgress"`
	}
	decode(t, owner.do(http.MethodPost, path+"/export", `{"requestKey":"e1","baseRevision":4}`, nil, http.StatusConflict).Body, &conflict)
	if conflict.Error.Code != "timeline_conflict" {
		t.Fatalf("export with a stale timeline: %q", conflict.Error.Code)
	}
	decode(t, owner.do(http.MethodPost, path+"/export", `{"requestKey":"e1","baseRevision":5}`, nil, http.StatusOK).Body, &exporting)
	if exporting.State != "exporting" || exporting.ExportProgress == nil || exporting.ExportProgress.Percent != 0 || exporting.ExportProgress.Queued {
		t.Fatalf("exporting %+v", exporting)
	}
	owner.do(http.MethodPost, path+"/export", `{"requestKey":"e1"}`, nil, http.StatusOK)
	owner.do(http.MethodPost, path+"/export", `{"requestKey":"e2"}`, nil, http.StatusConflict)
	bob.do(http.MethodPost, path+"/export", `{"requestKey":"e3"}`, nil, http.StatusNotFound)
	var sample struct {
		State string `json:"state"`
		Film  struct {
			Size int64 `json:"size"`
		} `json:"film"`
	}
	decode(t, owner.do(http.MethodPost, "/api/v1/videocut/projects/sample/export", `{"requestKey":"e4"}`, nil, http.StatusOK).Body, &sample)
	if sample.State != "ready" || sample.Film.Size == 0 {
		t.Fatalf("the sample exported: %+v", sample)
	}
	sampleFilm := owner.do(http.MethodGet, "/api/v1/videocut/projects/sample/film", "", nil, http.StatusOK)
	if int64(sampleFilm.Body.Len()) != sample.Film.Size || !strings.Contains(sampleFilm.Header().Get("Content-Disposition"), "attachment") {
		t.Fatalf("the sample's film: %d bytes, %q", sampleFilm.Body.Len(), sampleFilm.Header().Get("Content-Disposition"))
	}
	// Failed, it is ready again with why, as the page tells it.
	settleExport(t, filepath.Join(dir, "videocut"), project.ID, "")
	var failedExport struct {
		State         string `json:"state"`
		ExportFailure *struct {
			Reason  string `json:"reason"`
			Retries int    `json:"retries"`
		} `json:"exportFailure"`
	}
	decode(t, owner.do(http.MethodGet, path, "", nil, http.StatusOK).Body, &failedExport)
	if failedExport.State != "ready" || failedExport.ExportFailure == nil || failedExport.ExportFailure.Reason != "render_failed" || failedExport.ExportFailure.Retries != 0 {
		t.Fatalf("failed export %+v", failedExport)
	}
	owner.do(http.MethodGet, path+"/film", "", nil, http.StatusNotFound)
	// Exported, the film downloads as 作品名.mp4, by range too.
	owner.do(http.MethodPost, path+"/export", `{"requestKey":"e5"}`, nil, http.StatusOK)
	settleExport(t, filepath.Join(dir, "videocut"), project.ID, "the film's bytes")
	var exported struct {
		State string `json:"state"`
		Film  *struct {
			ExportedAt string `json:"exportedAt"`
			Size       int    `json:"size"`
		} `json:"film"`
	}
	decode(t, owner.do(http.MethodGet, path, "", nil, http.StatusOK).Body, &exported)
	if exported.State != "exported" || exported.Film == nil || exported.Film.ExportedAt == "" || exported.Film.Size != len("the film's bytes") {
		t.Fatalf("exported %+v", exported)
	}
	film := owner.do(http.MethodGet, path+"/film", "", nil, http.StatusOK)
	if film.Body.String() != "the film's bytes" || film.Header().Get("Content-Type") != "video/mp4" ||
		film.Header().Get("Content-Disposition") != "attachment; filename*=utf-8''%E6%98%A5%E6%B8%B8.mp4" {
		t.Fatalf("film %q %v", film.Body.String(), film.Header())
	}
	if part := owner.do(http.MethodGet, path+"/film", "", map[string]string{"Range": "bytes=4-7"}, http.StatusPartialContent); part.Body.String() != "film" {
		t.Fatalf("part of the film %q", part.Body.String())
	}
	owner.do(http.MethodGet, path+"/film", "", map[string]string{"Range": "bytes=100-"}, http.StatusRequestedRangeNotSatisfiable)
	bob.do(http.MethodGet, path+"/film", "", nil, http.StatusNotFound)
	// Edited, the film is no longer the timeline's: ready, nothing to
	// download (M9-1; the user's decision of 12-05), until the next export
	// makes the film again in its place. The summary keeps the timeline's
	// length only, without exportedAt or size (#924).
	step("/timeline/edits", `{"baseRevision":5,"edit":{"kind":"set_in_point","slot":1,"from":3}}`, http.StatusOK, 6, true, false)
	var edited struct {
		State string                     `json:"state"`
		Film  map[string]json.RawMessage `json:"film"`
	}
	decode(t, owner.do(http.MethodGet, path, "", nil, http.StatusOK).Body, &edited)
	var length struct {
		Duration float64 `json:"duration"`
	}
	decode(t, owner.do(http.MethodGet, path+"/timeline", "", nil, http.StatusOK).Body, &length)
	var duration float64
	if err := json.Unmarshal(edited.Film["duration"], &duration); err != nil {
		t.Fatalf("edited after its export, the film's duration %s: %v", edited.Film["duration"], err)
	}
	// Only the length is left, and it is the timeline's (#924).
	if edited.State != "ready" || len(edited.Film) != 1 || length.Duration <= 0 || duration != length.Duration {
		t.Fatalf("edited after its export %+v, the timeline's length %v", edited, length.Duration)
	}
	owner.do(http.MethodGet, path+"/film", "", nil, http.StatusNotFound)
	owner.do(http.MethodPost, path+"/export", `{"requestKey":"e6"}`, nil, http.StatusOK)
	settleExport(t, filepath.Join(dir, "videocut"), project.ID, "the film again")
	if again := owner.do(http.MethodGet, path+"/film", "", nil, http.StatusOK); again.Body.String() != "the film again" {
		t.Fatalf("the film exported again %q", again.Body.String())
	}
	owner.do(http.MethodDelete, path, "", nil, http.StatusNoContent)
	owner.do(http.MethodGet, path, "", nil, http.StatusNotFound)

	// A failed project with a written timeline still shows its first shot.
	var failedCoverProject struct {
		ID    string
		Files []struct{ ID string }
	}
	decode(t, owner.do(http.MethodPost, "/api/v1/videocut/projects", `{"requestKey":"failed-cover","files":[`+file("cover.mov", true)+`]}`, nil, http.StatusCreated).Body, &failedCoverProject)
	failedCoverThumbnail := "/api/v1/videocut/projects/" + failedCoverProject.ID + "/files/" + failedCoverProject.Files[0].ID + "/thumbnail"
	owner.do(http.MethodPut, failedCoverThumbnail, imageBody.String(), jpegType, http.StatusNoContent)
	finishVenus(t, filepath.Join(dir, "videocut"), failedCoverProject.ID, domain.VenusFailed, "asset:a", "asset:c")
	var covers struct{ Items []domain.VenusSummary }
	decode(t, owner.do(http.MethodGet, "/api/v1/videocut/projects", "", nil, http.StatusOK).Body, &covers)
	if len(covers.Items) == 0 {
		t.Fatal("failed cover project missing")
	}
	cover := covers.Items[0]
	if cover.ID != failedCoverProject.ID || cover.State != domain.VenusFailed || cover.Film != nil ||
		cover.CoverFileID != "" || cover.CoverAssetID != "asset:a" || cover.CoverAt == nil || *cover.CoverAt != 1 {
		t.Fatalf("failed project cover = %+v", cover)
	}

	// The film page's assistant (#887) on the sample, with a stand-in for
	// the member's Hermes: whether searching works, a sentence's reply, and
	// its 赞踩; the rounds' own operations are not forwarded.
	owner.do(http.MethodGet, "/api/v1/videocut/assistant", "", nil, http.StatusOK)
	var reply struct {
		ID       string `json:"id"`
		Kind     string `json:"kind"`
		Category string `json:"category"`
	}
	decode(t, owner.do(http.MethodPost, "/api/v1/videocut/projects/sample/assistant", `{"text":"把这两镜合并","slot":2}`, nil, http.StatusOK).Body, &reply)
	if reply.Kind != "unsupported" || reply.Category != "merge" {
		t.Fatalf("reply = %+v", reply)
	}
	rating := "/api/v1/videocut/projects/sample/assistant/" + reply.ID + "/rating"
	owner.do(http.MethodPost, rating, `{"rating":"down","reasons":["misunderstood"],"text":"想合并"}`, nil, http.StatusNoContent)
	owner.do(http.MethodPost, rating, `{"rating":"none"}`, nil, http.StatusNoContent)
	bob.do(http.MethodPost, rating, `{"rating":"up"}`, nil, http.StatusNotFound)
	before = served
	browser := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:8080"+protocol.InternalPrefix+"/assistant/rounds", strings.NewReader(`{"projectId":"sample","text":"撤销"}`))
	browser.AddCookie(owner.cookie)
	browser.Header.Set("X-Forwarded-For", owner.forwardedFor)
	handler.ServeHTTP(httptest.NewRecorder(), browser)
	if served != before {
		t.Fatal("a browser reached the rounds' operations")
	}

	var notices struct {
		Items []domain.Notice `json:"items"`
	}
	decode(t, bob.do(http.MethodGet, "/api/v1/videocut/notices", "", nil, http.StatusOK).Body, &notices)
	if len(notices.Items) != 0 {
		t.Fatalf("notices = %+v", notices)
	}

	checkNASVideo(t, photoService, ownerID, owner, bob)
	// Switched off, the API is not there at all.
	off := checkedProduct(t, httpapi.ProductDependencies{
		Reader: fake.NewHealthy(), DataSource: httpapi.DataSourceSimulated, Accounts: users, Logger: logger,
	})
	for _, call := range []struct{ method, path, body string }{
		{http.MethodGet, "/api/v1/videocut", ""},
		{http.MethodGet, "/api/v1/videocut/projects", ""},
		{http.MethodGet, "/api/v1/videocut/notices", ""},
		{http.MethodPost, "/api/v1/videocut/projects", `{"requestKey":"disabled","files":[` + file("a.mov", true) + `]}`},
	} {
		t.Run("disabled "+call.method+" "+call.path, func(t *testing.T) {
			offClient := *owner
			offClient.t, offClient.handler = t, off
			got := offClient.do(call.method, call.path, call.body, nil, http.StatusNotFound)
			if code := answerCode(got); code != "not_found" {
				t.Errorf("switched off, %s %s: code = %q", call.method, call.path, code)
			}
		})
	}
}

// failVenus fails Venus project id, under root, at the generate step as
// too_few_assets, as the planning does when it runs out of videos.
func failVenus(t *testing.T, root, id string) {
	t.Helper()
	database, err := sqlitedb.Open(filepath.Join(root, videocutdb.DatabaseName), sqlitedb.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = database.Close() }()
	if _, err := database.ExecContext(t.Context(), "UPDATE venus_projects SET state = 'failed', failure_step = 'generate', failure_reason = 'too_few_assets' WHERE id = ?", id); err != nil {
		t.Fatal(err)
	}
}

// A NAS draft can be reopened and submitted with just the project ID.
// The file-service boundary is replaced here; the Catalog and grants are real.
func checkNASVideo(t *testing.T, lib *photos.Service, ownerID string, owner, bob *contractClient) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "test.mp4")
	if err := os.WriteFile(path, []byte("\x00\x00\x00\x18ftypisom"+strings.Repeat("\x00", 988)), 0600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	lib.SetNASOpener(func(_ context.Context, source photos.NASSource) (*os.File, error) {
		if source.OwnerID != ownerID || source.EntryID != "entry:clip" || source.Name != "test.mp4" {
			return nil, photos.ErrNotFound
		}
		file, err := os.Open(path)
		if errors.Is(err, fs.ErrNotExist) {
			// As the Product Service answers for a file that is gone.
			return nil, photos.ErrNotFound
		}
		return file, err
	})
	const endpoint = "/api/v1/photos/nas-videos"
	metadata := `"name":"test.mp4","size":1000,"modifiedAt":"` + info.ModTime().UTC().Truncate(time.Millisecond).Format(time.RFC3339Nano) + `"`
	body := `{"entryId":"entry:clip",` + metadata + `}`
	owner.do(http.MethodPost, endpoint, `{"entryId":"../clip",`+metadata+`}`, nil, http.StatusBadRequest)
	bob.do(http.MethodPost, endpoint, body, nil, http.StatusNotFound)
	var ref struct {
		AssetID  string  `json:"assetId"`
		Duration float64 `json:"duration"`
	}
	decode(t, owner.do(http.MethodPost, endpoint, body, nil, http.StatusOK).Body, &ref)
	if !domain.NASAssetID.MatchString(ref.AssetID) || ref.Duration != 8 {
		t.Fatalf("NAS reference: %+v", ref)
	}
	const projects = "/api/v1/videocut/projects"
	create := `{"requestKey":"nas-direct","files":[{` + metadata + `,"read":true,"nasAssetId":"` + ref.AssetID + `"}]}`
	bob.do(http.MethodPost, projects, create, nil, http.StatusUnprocessableEntity)
	var project domain.VenusProject
	decode(t, owner.do(http.MethodPost, projects, create, nil, http.StatusCreated).Body, &project)
	route := projects + "/" + project.ID
	decode(t, owner.do(http.MethodGet, route, "", nil, http.StatusOK).Body, &project)
	if project.State != domain.VenusPending || len(project.Files) != 1 || project.Files[0].NASAssetID != ref.AssetID || project.Files[0].Analysis != "none" {
		t.Fatalf("NAS draft = %+v", project)
	}
	decode(t, owner.do(http.MethodPost, route+"/generate", `{"requestKey":"nas-submit"}`, nil, http.StatusOK).Body, &project)
	if project.State != domain.VenusGenerating && project.State != domain.VenusQueued {
		t.Fatalf("expected a job without upload, got %s", project.State)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	owner.do(http.MethodPost, endpoint, body, nil, http.StatusNotFound)
}

// finishVenus leaves a timeline of two shots with the given project state.
func finishVenus(t *testing.T, root, id string, state domain.VenusState, first, replacement string) {
	t.Helper()
	shot := func(slot int, asset string) domain.VenusShot {
		start := float64(slot-1) * 2
		return domain.VenusShot{Slot: slot, Part: 1, Start: start, End: start + 2, Bars: 1, Beat: "card:" + asset + "/1",
			AssetID: asset, SourceDuration: 8, From: 1, To: 3, Speed: 1}
	}
	timeline, err := json.Marshal(domain.VenusTimeline{Revision: 1, Duration: 4,
		Parts: []domain.VenusPart{{Index: 1, Label: "段落 1", Section: "verse", Start: 0, End: 4,
			Slots: []domain.VenusSlotSpan{{Slot: 1, Start: 0, End: 2}, {Slot: 2, Start: 2, End: 4}}}},
		Shots:      []domain.VenusShot{shot(1, first), shot(2, "asset:b")},
		Candidates: [][]domain.VenusShot{{}, {{Beat: "card:asset:c/1", AssetID: replacement, SourceDuration: 8, From: 4, To: 6, Speed: 1}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	database, err := sqlitedb.Open(filepath.Join(root, videocutdb.DatabaseName), sqlitedb.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = database.Close() }()
	err = sqlitedb.WithTx(t.Context(), database, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(t.Context(), "UPDATE venus_projects SET state = ? WHERE id = ?", state, id); err != nil {
			return err
		}
		_, err := tx.ExecContext(t.Context(), `INSERT INTO venus_timelines(project_id, revision, timeline_json, created_at, updated_at)
			VALUES(?, 1, ?, '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z')`, id, string(timeline))
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}

// settleExport ends Venus project id's export, under root, as the export
// runner does (app.RunVenusExports): with film the film it made, in its
// place on the store; with none, failed as render_failed.
func settleExport(t *testing.T, root, id, film string) {
	t.Helper()
	database, err := sqlitedb.Open(filepath.Join(root, videocutdb.DatabaseName), sqlitedb.Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = database.Close() }()
	if film == "" {
		_, err = database.ExecContext(t.Context(), `UPDATE venus_projects SET state = 'ready', export_failure_reason = 'render_failed',
			export_failed_at = '2026-12-05T01:00:00Z', export_failures = export_failures + 1, export_requested_at = NULL WHERE id = ?`, id)
		if err != nil {
			t.Fatal(err)
		}
		return
	}
	if err := os.MkdirAll(filepath.Join(root, "films"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "films", id+".mp4"), []byte(film), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err = database.ExecContext(t.Context(), `UPDATE venus_projects SET state = 'exported', exported_at = '2026-12-05T02:00:00Z',
		film_size = ?, film_duration = 4, export_failure_reason = '', export_failed_at = NULL, export_failures = 0,
		export_requested_at = NULL WHERE id = ?`, len(film), id)
	if err != nil {
		t.Fatal(err)
	}
}

// planGrants stands in for the File Broker's assistant_plan.
type planGrants struct {
	plan       string
	err        error
	registered int
	attempted  int
}

func (g *planGrants) RegisterAssistantPlan(ctx context.Context) (string, error) {
	g.attempted++
	if accounts.SessionToken(ctx) == "" {
		return "", errors.New("no session for the planning grant")
	}
	if g.err != nil {
		return "", g.err
	}
	g.registered++
	return g.plan, nil
}

// mergeModel stands in for the member's Hermes (#887, 12e): every sentence
// is 合并, not in this version.
type mergeModel struct{}

func (mergeModel) Ask(ctx context.Context, prompt app.AssistantPrompt, call app.AssistantCall) error {
	arguments, err := json.Marshal(map[string]string{"token": prompt.Token, "kind": "unsupported", "category": "merge"})
	if err != nil {
		return err
	}
	_, err = call(ctx, "reply", arguments)
	return err
}

// idleCompute lets jobs be queued, and fails any that runs in this test.
type idleCompute struct{}

func (idleCompute) PassingPeaks(context.Context, []float64) ([]bool, error) {
	return nil, errors.New("no compute worker")
}

func (idleCompute) Catalog(context.Context, videocutcompute.CatalogRequest) ([]string, error) {
	return nil, errors.New("no job runs here")
}

func (idleCompute) Fill(context.Context, videocutcompute.FillRequest, []float32, int) (videocutcompute.FillAnswer, error) {
	return videocutcompute.FillAnswer{}, errors.New("no job runs here")
}

func (idleCompute) Likeness(context.Context, []float32, []float32, int) (float64, error) {
	return 0, errors.New("no job runs here")
}

func (idleCompute) PlanBrief(context.Context, videocutcompute.PlanBriefRequest) (videocutcompute.PlanBrief, error) {
	return videocutcompute.PlanBrief{}, errors.New("no job runs here")
}

func (idleCompute) ShotsAnswer(context.Context, json.RawMessage, json.RawMessage, []int) (json.RawMessage, error) {
	return nil, errors.New("no job runs here")
}

func (idleCompute) Clear(context.Context, videocutcompute.ClearRequest, []byte, []byte, []byte, int, int) ([2]float64, error) {
	return [2]float64{}, errors.New("no job runs here")
}

func (idleCompute) Retrieve(context.Context, videocutcompute.RetrievalRequest) ([]videocutcompute.SearchMatch, error) {
	return nil, nil
}
