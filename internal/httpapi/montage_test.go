package httpapi_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/filebroker/wire"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/montage"
	"github.com/zhongwater123/A-NAS/internal/montageapi"
	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/photoservice"
	"github.com/zhongwater123/A-NAS/internal/serviceproxy"
)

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

func shortVideo(seed byte) []byte {
	b := make([]byte, 600)
	binary.BigEndian.PutUint32(b, 24)
	copy(b[4:], "ftypisom")
	b[len(b)-1] = seed
	return b
}

const montagePath = montageapi.PathPrefix

// montageProduct is the product with 剪辑中心 as development runs it: the
// photo library's grants in the same process, and the member's music. The
// owner has two videos in their own photo library.
type montageProduct struct {
	*contentProduct
	store  *montage.Store
	photos *photos.Service
	grants *planGrants
	videos []string
	// asked are the requests that reached the montage center, and told the
	// headers of the last one.
	asked []string
	told  http.Header
}

func newMontageProduct(t *testing.T) *montageProduct {
	t.Helper()
	p := &montageProduct{grants: &planGrants{}}
	p.contentProduct = newContentProduct(t, files.Options{}, func(content *contentProduct, to *httpapi.ProductDependencies) {
		p.photos, to.Photos = content.openPhotos(t, shortVideos{})
		to.Music = content.openMusic(t)
		root := filepath.Join(content.dir, "montage")
		if err := os.Mkdir(root, 0o700); err != nil {
			t.Fatal(err)
		}
		var err error
		// Jobs are queued and polled here; no job runs.
		p.store, err = montage.Open(t.Context(), root, montage.Options{
			Grants: photoservice.LocalGrants(p.photos, content.sessions(t), nil, to.Logger), Logger: to.Logger,
			Media: songMedia{}, Music: songStructure{}, Compute: songExcerpt{},
			JobCompute: idleCompute{}, Editing: ffmpegworker.Local{}, Planner: montage.FixedPlanner{},
		})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = p.store.Close() })
		api := montageapi.New(p.store, to.Logger)
		// The headers the montage center gets are those its socket would carry.
		to.Montage = serviceproxy.Local(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			p.asked, p.told = append(p.asked, r.Method+" "+r.URL.Path), r.Header
			api.ServeHTTP(w, r)
		}))
		to.PlanGrants = p.grants
	})
	_, own := photoLibrariesOf(t, p.owner)
	for seed := range byte(2) {
		p.videos = append(p.videos, importContentPhoto(t, p.photos, p.ownerUser, own.ID, "clip.mp4", shortVideo(seed)).ID)
	}
	return p
}

// project makes a project of the owner's first video.
func (p *montageProduct) project(t *testing.T) (project montage.ProjectDetail, path string) {
	t.Helper()
	body := `{"requestKey":"k1","name":"海边","assetIds":["` + p.videos[0] + `"]}`
	decode(t, p.owner.do(http.MethodPost, montagePath+"/projects", body, nil, http.StatusCreated).Body, &project)
	return project, montagePath + "/projects/" + project.ID
}

func TestAMontageProjectIsMadeIntoAFilm(t *testing.T) {
	p := newMontageProduct(t)
	const projects = montagePath + "/projects"
	// Whether the switch is on is the Product Service's answer alone.
	p.owner.do(http.MethodGet, montagePath, "", nil, http.StatusNoContent)
	if len(p.asked) != 0 {
		t.Fatalf("the montage center was asked whether it is on: %v", p.asked)
	}
	if none := p.owner.do(http.MethodGet, projects, "", nil, http.StatusOK); strings.TrimSpace(none.Body.String()) != `{"items":[]}` {
		t.Fatalf("projects = %s", none.Body)
	}

	project, path := p.project(t)
	repeated, others := montage.ProjectDetail{}, `{"requestKey":"k1","assetIds":["`+p.videos[0]+`"]}`
	decode(t, p.owner.do(http.MethodPost, projects, `{"requestKey":"k1","name":"海边","assetIds":["`+p.videos[0]+`"]}`, nil, http.StatusOK).Body, &repeated)
	if repeated.ID != project.ID {
		t.Fatalf("the same request made %s, then %s", project.ID, repeated.ID)
	}
	p.alice.refused(http.MethodPost, projects, others, http.StatusUnprocessableEntity, "assets_unavailable")
	p.owner.do(http.MethodPost, path+"/assets", `{"requestKey":"k3","assetIds":["`+p.videos[1]+`"]}`, nil, http.StatusOK)
	p.owner.do(http.MethodPatch, path, `{"name":"海边一日","chronological":false}`, nil, http.StatusOK)

	// A film: 202 and the job to poll; one job at a time.
	const generate = `{"requestKey":"g1"}`
	p.owner.refused(http.MethodPost, path+"/generate", generate, http.StatusNotFound, "no_song")
	if _, err := p.store.PutSong(t.Context(), p.ownerUser.ID, project.ID, montage.SongSource{TrackID: "track:1", Title: "test", ContentType: "audio/mpeg"}, bytes.NewReader(silentMP3("test", 4600))); err != nil {
		t.Fatal(err)
	}
	var job, again montage.Job
	p.grants.registered = 0
	decode(t, p.owner.do(http.MethodPost, path+"/generate", generate, nil, http.StatusAccepted).Body, &job)
	if job.State != montage.JobQueued || len(job.Steps) != 3+5*montage.DefaultPlans || p.grants.registered != 1 || p.told.Get(montageapi.AssistantHeader) != "on" {
		t.Fatalf("job = %+v, %d planning grants, the montage center was told %q", job, p.grants.registered, p.told.Get(montageapi.AssistantHeader))
	}
	decode(t, p.owner.do(http.MethodPost, path+"/generate", generate, nil, http.StatusAccepted).Body, &again)
	if again.ID != job.ID {
		t.Fatalf("the same request started %s, then %s", job.ID, again.ID)
	}
	decode(t, p.owner.do(http.MethodGet, path, "", nil, http.StatusOK).Body, &project)
	if project.Name != "海边一日" || project.Chronological || project.AssetCount != 2 || project.Assets[1].Status != montage.AssetAvailable ||
		project.Job == nil || project.Job.ID != job.ID {
		t.Fatalf("project = %+v", project)
	}
	var page montage.ProjectPage
	decode(t, p.owner.do(http.MethodGet, projects, "", nil, http.StatusOK).Body, &page)
	if len(page.Items) != 1 || page.Items[0].AssetCount != 2 {
		t.Fatalf("projects = %+v", page)
	}

	// The requests that may lead to planning register a grant behind the
	// member's session first. While the broker cannot, the montage center is
	// not asked.
	jobPath := montagePath + "/jobs/" + job.ID
	drop := `{"assetIds":["` + p.videos[1] + `"]}`
	before := len(p.asked)
	p.grants.err = errors.New("the File Broker is restarting")
	for _, planning := range [][2]string{
		{path + "/generate", `{"requestKey":"g4"}`}, {jobPath + "/replan", ""}, {jobPath + "/retry-analysis", ""},
		{jobPath + "/drop-assets", drop}, {montagePath + "/versions/version:x/recut", `{"requestKey":"r1","change":"结尾留长一点"}`},
	} {
		// do checks the bodies against the contract too; two of them are
		// never accepted here.
		if answer := p.owner.do(http.MethodPost, planning[0], planning[1], nil, http.StatusServiceUnavailable); answerCode(answer) != "assistant_unavailable" {
			t.Errorf("%s without a planning grant = %s", planning[0], answer.Body)
		}
	}
	if len(p.asked) != before {
		t.Fatalf("requests without a planning grant reached the montage center: %v", p.asked[before:])
	}
	p.grants.err = nil

	p.owner.refused(http.MethodPost, path+"/generate", `{"requestKey":"g2"}`, http.StatusConflict, "job_in_progress")
	for _, c := range [][2]string{{"/replan", ""}, {"/retry", ""}, {"/drop-assets", drop}} {
		p.owner.refused(http.MethodPost, jobPath+c[0], c[1], http.StatusConflict, "job_state")
	}
	// Another member reaches neither the project nor its job.
	for _, c := range [][3]string{
		{http.MethodGet, path, ""}, {http.MethodDelete, path, ""}, {http.MethodPost, path + "/generate", `{"requestKey":"g3"}`},
		{http.MethodGet, jobPath, ""}, {http.MethodPost, jobPath + "/cancel", ""},
	} {
		p.alice.refused(c[0], c[1], c[2], http.StatusNotFound, "not_found")
	}
	if notices := p.owner.do(http.MethodGet, montagePath+"/notices", "", nil, http.StatusOK); strings.TrimSpace(notices.Body.String()) != `{"items":[]}` {
		t.Fatalf("notices of a queued job = %s", notices.Body)
	}
	if queued := p.owner.do(http.MethodGet, jobPath, "", nil, http.StatusOK); !strings.Contains(queued.Body.String(), job.ID) {
		t.Fatalf("job = %s", queued.Body)
	}
	decode(t, p.owner.do(http.MethodPost, jobPath+"/cancel", "", nil, http.StatusOK).Body, &job)
	if job.State != montage.JobCancelled {
		t.Fatalf("cancelled job = %+v", job)
	}
	p.owner.refused(http.MethodPost, jobPath+"/cancel", "", http.StatusConflict, "job_state")

	// Deleting the project leaves the videos in the photo library, and soon
	// gives back the grant to read them.
	p.owner.do(http.MethodDelete, path, "", nil, http.StatusNoContent)
	p.owner.refused(http.MethodGet, jobPath, "", http.StatusNotFound, "not_found")
	p.owner.refused(http.MethodGet, path, "", http.StatusNotFound, "not_found")
	if found, err := p.photos.Lookup(t.Context(), photos.Principal{UserID: p.ownerUser.ID, Username: "owner"}, p.videos); err != nil || len(found) != 2 {
		t.Fatalf("the videos after deleting the project = %+v, %v", found, err)
	}
	waitForContent(t, "the return of the project's grant", func() bool {
		grants, err := p.photos.Grants(t.Context(), "", 10)
		return err == nil && len(grants) == 0
	})
}

// Switched off, 剪辑中心 is not there at all.
func TestWithoutTheMontageCenterItsAddressesAreUnknown(t *testing.T) {
	p := newContentProduct(t, files.Options{}, nil)
	for _, path := range []string{"", "/projects"} {
		p.owner.refused(http.MethodGet, montagePath+path, "", http.StatusNotFound, "not_found")
	}
}

// planGrants stands in for the File Broker's assistant_plan.
type planGrants struct {
	err        error
	registered int
}

func (g *planGrants) RegisterAssistantPlan(ctx context.Context) (string, error) {
	if accounts.SessionToken(ctx) == "" {
		return "", errors.New("no session for the planning grant")
	}
	if g.err != nil {
		return "", g.err
	}
	g.registered++
	return wire.PlanRegistered, nil
}

// idleCompute lets jobs be queued; no job runs in this test.
type idleCompute struct{}

func (idleCompute) Catalog(context.Context, montage.CatalogRequest) ([]string, error) {
	return nil, errors.New("no job runs here")
}

func (idleCompute) Fill(context.Context, montage.FillRequest, []float32, int) (montage.FillAnswer, error) {
	return montage.FillAnswer{}, errors.New("no job runs here")
}

func (idleCompute) Likeness(context.Context, []float32, []float32, int) (float64, error) {
	return 0, errors.New("no job runs here")
}

func (idleCompute) PlanBrief(context.Context, montage.PlanBriefRequest) (montage.PlanBrief, error) {
	return montage.PlanBrief{}, errors.New("no job runs here")
}

func (idleCompute) ShotsAnswer(context.Context, json.RawMessage, json.RawMessage, []int) (json.RawMessage, error) {
	return nil, errors.New("no job runs here")
}

func (idleCompute) Clear(context.Context, montage.ClearRequest, []byte, []byte, []byte, int, int) ([2]float64, error) {
	return [2]float64{}, errors.New("no job runs here")
}
