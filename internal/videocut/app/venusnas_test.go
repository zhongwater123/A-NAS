package app_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/ffmpegworker"
	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

const nasAlice = "user:alice"

func nasClip(lib *library, name string, digit string) domain.VenusLocalFile {
	f := localFile(name, 1)
	f.NASAssetID = "photo:nas-" + strings.Repeat(digit, 32)
	lib.add(f.NASAssetID, nasAlice, "nas-"+digit, 1)
	v := lib.videos[f.NASAssetID]
	v.nas = &photos.NASSource{OwnerID: nasAlice, Name: name, Size: f.Size, ModifiedMS: f.ModifiedAt.UnixMilli()}
	lib.videos[f.NASAssetID] = v
	return f
}

func TestVenusNASMixedOnlyUploadsLocalAndChecksSelection(t *testing.T) {
	e := newUploadEnv(t)
	ctx := t.Context()
	f := nasClip(e.lib, "in-space.mov", "a")
	other := nasClip(e.lib, "unselected.mp4", "b")
	project := e.create(nasAlice, "mixed", localFile("camera.mov", 1), failedFile(f.Name))
	p, err := e.store.AddVenusSources(ctx, nasAlice, "alice", project.ID, []domain.VenusLocalFile{f, other})
	if err != nil || len(p.Files) != 3 || !p.Files[1].Selected || p.Files[1].NASAssetID != f.NASAssetID || len(e.lib.asked) > 0 {
		t.Fatalf("attached %+v: %v", p.Files, err)
	}
	no := false
	_, err = e.store.SelectVenusFiles(ctx, nasAlice, p.ID, []app.VenusSelection{{FileID: p.Files[2].ID, Selected: &no}})
	if err != nil {
		t.Fatal(err)
	}
	e.lib.trash(other.NASAssetID)
	p, err = e.store.GenerateVenus(ctx, nasAlice, p.ID, "generate-mixed")
	if err != nil || p.State != domain.VenusUploading || p.Progress.Uploaded != 1 || p.Files[1].Analysis != "running" || p.Files[2].Analysis != "none" {
		t.Fatalf("mixed %+v: %v", p, err)
	}
	e.lib.add("camera", nasAlice, "camera-object", 1)
	_, err = e.store.AddVenusAsset(ctx, nasAlice, "alice", p.ID, "upload-camera", "camera", p.Files[0].ID)
	if err != nil || e.project(nasAlice, p.ID).State != domain.VenusGenerating {
		t.Fatalf("one local upload should finish admission: %v", err)
	}
}

func TestVenusNASAdmissionChecksRevisionAndAccess(t *testing.T) {
	e := newUploadEnv(t)
	ctx := t.Context()
	f := nasClip(e.lib, "draft.mp4", "c")
	create := func(key string) (domain.VenusProject, bool, error) {
		return e.store.CreateVenusWithSources(ctx, nasAlice, "alice", key, "", "", []domain.VenusLocalFile{f})
	}
	f.Size++
	if _, _, err := create("changed"); !errors.Is(err, domain.ErrAssetsRefused) {
		t.Fatal(err)
	}
	f.Size--
	p, created, err := create("draft")
	if err != nil || !created {
		t.Fatal(err)
	}
	if again, created, err := create("draft"); err != nil || created || p.ID != again.ID {
		t.Fatalf("replayed %+v %v", again, err)
	}
	e.store.SetRoom(true)
	if err := e.store.SaveVenusThumbnail(ctx, nasAlice, p.ID, p.Files[0].ID, venusThumbnailJPEG(t, 20)); err != nil {
		t.Fatal(err)
	}
	if image, cacheable, err := e.store.VenusPoster(ctx, nasAlice, p.ID, p.Files[0].ID); err != nil || cacheable || len(image) == 0 {
		t.Fatalf("NAS poster cacheable=%v err=%v", cacheable, err)
	}
	e.lib.trash(f.NASAssetID)
	if _, err := e.store.VenusThumbnail(ctx, nasAlice, p.ID, p.Files[0].ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("revoked thumbnail: %v", err)
	}
	if _, err := e.store.GenerateVenus(ctx, nasAlice, p.ID, "g"); !errors.Is(err, domain.ErrAssetsRefused) {
		t.Fatalf("revoked: %v", err)
	}
	if _, err := e.store.VenusProxy(ctx, nasAlice, p.ID, f.NASAssetID, false); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("proxy: %v", err)
	}
	if len(e.lib.asked) != 0 || e.project(nasAlice, p.ID).State != domain.VenusPending {
		t.Fatal("invalid file started a job")
	}
}

// A NAS draft's grant is registered before its project is kept. Stopped in
// between, reconciling revokes it, and leaves alone one VideoCut did not make.
func TestVenusNASGrantWithoutItsProjectIsRevoked(t *testing.T) {
	e := newUploadEnv(t)
	ctx := t.Context()
	f := nasClip(e.lib, "draft.mp4", "d")
	other, err := e.lib.Register(ctx, "alice", "project:montage", []string{f.NASAssetID})
	if err != nil {
		t.Fatal(err)
	}
	e.store.Exec(t, "CREATE TRIGGER fault BEFORE INSERT ON venus_projects BEGIN SELECT RAISE(ABORT, 'injected failure'); END")
	if _, _, err := e.store.CreateVenusWithSources(ctx, nasAlice, "alice", "draft", "", "", []domain.VenusLocalFile{f}); err == nil {
		t.Fatal("the project was kept")
	}
	e.store.Exec(t, "DROP TRIGGER fault")
	var left []string
	e.lib.mu.Lock()
	for id := range e.lib.grants {
		if id != other.ID {
			left = append(left, id)
		}
	}
	e.lib.mu.Unlock()
	if len(left) != 1 {
		t.Fatalf("grants registered for the draft = %v", left)
	}
	_ = e.store.Close()
	e.store = openStore(t, e.root, e.lib, e.clock.now)
	e.store.Upkeep(ctx)
	if revoked := e.lib.revokedGrants(); !slices.Equal(revoked, left) {
		t.Fatalf("revoked = %v; want the draft's grant alone, %v", revoked, left)
	}
}

// The model and planner are deterministic fixtures. Every source FD the
// renderer receives must come from the real Catalog and project grant.
type nasRenderer struct {
	*library
	catalog   *photos.Service
	principal photos.Principal
	grantID   string
	originals map[string]os.FileInfo
	opens     int
}

func (n *nasRenderer) Open(ctx context.Context, grantID, assetID string) (*os.File, string, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if _, err := n.grantedVideo(grantID, assetID); err != nil {
		return nil, "", err
	}
	file, obj, err := n.catalog.OpenGrant(ctx, n.principal, n.grantID, assetID)
	if err != nil {
		return nil, "", err
	}
	info, err := file.Stat()
	if err != nil || !os.SameFile(info, n.originals[assetID]) {
		_ = file.Close()
		return nil, "", errors.New("not the NAS original")
	}
	n.opens++
	return file, obj, nil
}

func TestVenusNASRealFFmpegExport(t *testing.T) {
	tools, ok := ffmpegworker.LocalTools()
	if !ok {
		t.Skip("FFmpeg not installed")
	}
	media := ffmpegworker.Local{Tools: tools}
	ctx := t.Context()
	lib, err := photos.Open(t.TempDir(), photos.Options{Media: media, DisableCapacityReserve: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = lib.Close() })
	root := t.TempDir()
	lib.SetNASOpener(func(_ context.Context, s photos.NASSource) (*os.File, error) {
		if s.OwnerID != nasAlice || filepath.Base(s.Name) != s.Name {
			return nil, os.ErrPermission
		}
		return os.Open(filepath.Join(root, s.Name))
	})
	p := photos.Principal{UserID: nasAlice, Username: "alice"}
	r := &nasRenderer{library: newLibrary(), catalog: lib, principal: photos.Principal{UserID: nasAlice, Username: "alice", Grant: true}, originals: map[string]os.FileInfo{}}
	e := exportWithGrants(t, r.library, r)
	var files []domain.VenusLocalFile
	for _, name := range []string{"a.mp4", "b.mp4"} {
		path := realVideo(t, tools, root, name, "640x360")
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		source := photos.NASSource{OwnerID: nasAlice, EntryID: "entry:" + name, Name: name, Size: info.Size(), ModifiedMS: info.ModTime().UnixMilli()}
		asset, err := lib.ReferenceNAS(ctx, p, source)
		if err != nil {
			t.Fatal(err)
		}
		grant, err := lib.RegisterGrant(ctx, r.principal, "renderer", []string{asset.ID})
		if err != nil {
			t.Fatal(err)
		}
		r.grantID = grant.ID
		r.originals[asset.ID] = info
		videos, err := lib.LookupGrant(ctx, r.principal, grant.ID, []string{asset.ID})
		if err != nil || len(videos) != 1 || videos[0].NAS == nil {
			t.Fatalf("lookup %+v %v", videos, err)
		}
		r.add(asset.ID, nasAlice, videos[0].ObjectID, 1)
		v := r.videos[asset.ID]
		v.nas = videos[0].NAS
		r.videos[asset.ID] = v
		files = append(files, domain.VenusLocalFile{Name: name, Size: info.Size(), ModifiedAt: info.ModTime().Truncate(time.Millisecond), NASAssetID: asset.ID, Read: true})
	}
	draft, _, err := e.store.CreateVenusWithSources(ctx, nasAlice, "alice", "nas-only", "", "", files)
	if err != nil {
		t.Fatal(err)
	}
	project, err := e.store.GenerateVenus(ctx, nasAlice, draft.ID, "start-nas")
	if err != nil || project.State != domain.VenusGenerating {
		t.Fatalf("NAS-only state %s, %v", project.State, err)
	}
	e.sweepAfter(time.Second)
	if ready := e.runVenus(project.ID); ready.State != domain.VenusReady {
		t.Fatalf("generation: %s %+v", ready.State, ready.Failure)
	}
	e.store.SetEditing(media)
	r.opens = 0
	e.export(project.ID, "nas-export")
	e.store.ExportOnce(ctx)
	result := e.project(nasAlice, project.ID)
	if result.State != domain.VenusExported || result.Film == nil || result.Film.Size == nil || *result.Film.Size < 10000 || r.opens == 0 {
		t.Fatalf("export %s %+v", result.State, result.ExportFailure)
	}
	t.Logf("verified %d original opens, %.3fs MP4, %d bytes", r.opens, result.Film.Duration, *result.Film.Size)
}
