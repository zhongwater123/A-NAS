package app_test

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/photosapi"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// addCut gives alice's project id the video assetID on the film page: no fileId.
func (e *uploadEnv) addCut(id, key, assetID string) (domain.VenusAsset, error) {
	return e.store.AddVenusAsset(e.t.Context(), alice, "alice", id, key, assetID, "")
}

func assetOf(t *testing.T, e *uploadEnv, id, assetID string) (domain.VenusAsset, bool) {
	t.Helper()
	assets, err := e.store.VenusProjectAssets(t.Context(), alice, id)
	if err != nil {
		t.Fatal(err)
	}
	for _, asset := range assets {
		if asset.AssetID == assetID {
			return asset, true
		}
	}
	return domain.VenusAsset{}, false
}

// 添加素材 · 本机文件 (M7-4, #880; the user's decision of 12-05): a video
// added on the film page of a project made is analysed, listed among its
// videos and not its files, put in a slot once done with every card of it,
// and undone in one step.
func TestAVideoAddedOnTheFilmPageIsAnalysedAndPutIn(t *testing.T) {
	e := newVenusJobEnv(t)
	id, kept := madeFilm(t, e, 1)
	ctx := t.Context()
	added := "asset:new"
	e.lib.add(added, alice, "object:new", 9)
	e.lib.set(func() { e.lib.states[added] = photos.AnalysisWorking })
	asset, err := e.addCut(id, "cut1", added)
	if err != nil || asset.AssetID != added || asset.FileID != "" || asset.Analysis != "running" || asset.AddedAt.IsZero() {
		t.Fatalf("added %+v %v", asset, err)
	}
	// The same request again answers the same video.
	if again, err := e.addCut(id, "cut1", added); err != nil || again.AssetID != added {
		t.Fatalf("again %+v %v", again, err)
	}
	if g, _ := e.lib.grantOf(id); !g.assets[added] {
		t.Fatalf("the grant has %v", g.assets)
	}
	project := e.project(alice, id)
	if len(project.Files) != 4 || project.FileCount != 4 || project.Progress.Files != 4 {
		t.Fatalf("the list took it: %d files, %+v", len(project.Files), project.Progress)
	}
	if listed, ok := assetOf(t, e, id, added); !ok || listed.Analysis != "running" {
		t.Fatalf("listed %+v %v", listed, ok)
	}
	// Still analysed, it cannot be put in.
	var refusal *domain.VenusRefusal
	if _, err := e.store.EditVenusTimeline(ctx, alice, id, 1, domain.VenusEdit{Kind: domain.VenusPlace, Slot: 1, AssetID: added}); !errors.As(err, &refusal) ||
		refusal.Reason != domain.VenusAssetUnusable {
		t.Fatalf("placed while analysed: %v", err)
	}
	// The sweep moves its analysis on, though the project is ready.
	e.lib.set(func() { e.lib.states[added] = photos.AnalysisDone })
	e.sweepAfter(time.Second)
	if listed, _ := assetOf(t, e, id, added); listed.Analysis != "done" {
		t.Fatalf("after the sweep %+v", listed)
	}
	placed, err := e.store.EditVenusTimeline(ctx, alice, id, 1, domain.VenusEdit{Kind: domain.VenusPlace, Slot: 1, AssetID: added})
	if err != nil {
		t.Fatal(err)
	}
	shot := placed.Shots[0]
	if shot.AssetID != added || !shot.Anchor || !strings.HasPrefix(shot.Beat, "c") || placed.Revision != 2 || !placed.CanUndo {
		t.Fatalf("placed %+v", placed)
	}
	// Read again, its beat is found again: the same video put in moves to its middle.
	again, err := e.store.EditVenusTimeline(ctx, alice, id, 2, domain.VenusEdit{Kind: domain.VenusPlace, Slot: 1, AssetID: added})
	if err != nil || again.Shots[0].Beat != shot.Beat {
		t.Fatalf("placed again %+v %v", again, err)
	}
	undone, err := e.store.UndoVenusTimeline(ctx, alice, id, 3)
	if err != nil || undone.Shots[0].Beat != shot.Beat {
		t.Fatalf("undone %+v %v", undone, err)
	}
	back, err := e.store.UndoVenusTimeline(ctx, alice, id, 4)
	if err != nil || back.CanUndo || !back.CanRedo || back.Shots[0].Beat != kept.Shots[0].Beat {
		t.Fatalf("second undo: %v %+v", err, back)
	}
	for rev := 5; rev <= 6; rev++ {
		redone, err := e.store.RedoVenusTimeline(ctx, alice, id, rev)
		if err != nil || !redone.CanUndo || redone.CanRedo != (rev == 5) || redone.Shots[0].Beat != shot.Beat {
			t.Fatalf("redo revision %d: %v %+v", rev, err, redone)
		}
	}
	// A video the project has already answers as it is, nothing added.
	had := kept.Shots[1].AssetID
	if asset, err := e.addCut(id, "cut2", had); err != nil || asset.AssetID != had || asset.FileID == "" {
		t.Fatalf("one it has %+v %v", asset, err)
	}
	if assets, _ := e.store.VenusProjectAssets(ctx, alice, id); len(assets) != 5 {
		t.Fatalf("%d videos", len(assets))
	}
}

// Putting in an added video whose analysis cannot be read says why as the
// grant's errors are said (review round 1 of #880): the photo library not
// reached or its member inactive is photos_unavailable, the grant gone
// grant_revoked; only the video gone is asset_unusable.
func TestPlacingAnAddedVideoSaysWhyItsAnalysisCouldNotBeRead(t *testing.T) {
	e := newVenusJobEnv(t)
	id, _ := madeFilm(t, e, 1)
	added := "asset:new"
	e.lib.add(added, alice, "object:new", 9)
	if _, err := e.addCut(id, "cut", added); err != nil {
		t.Fatal(err)
	}
	e.sweepAfter(time.Second)
	place := func() error {
		revision := e.store.Text(t, "SELECT revision FROM venus_timelines WHERE project_id = ?", id)
		var base int
		if _, err := fmt.Sscan(revision, &base); err != nil {
			t.Fatal(err)
		}
		_, err := e.store.EditVenusTimeline(t.Context(), alice, id, base, domain.VenusEdit{Kind: domain.VenusPlace, Slot: 1, AssetID: added})
		return err
	}
	for name, fault := range map[string]error{
		"the library not reached": errDown,
		"its member inactive":     refused(photosapi.GrantOwnerInactive),
	} {
		e.lib.set(func() { e.lib.analysisFault = fault })
		if err := place(); !errors.Is(err, domain.ErrPhotosUnavailable) {
			t.Errorf("%s: %v", name, err)
		}
	}
	e.lib.set(func() { e.lib.analysisFault = refused(photosapi.GrantNotFound) })
	if err := place(); !errors.Is(err, domain.ErrGrantRevoked) {
		t.Errorf("the grant gone: %v", err)
	}
	// Gone from the library between the lookup and the read: unusable.
	e.lib.set(func() { e.lib.analysisFault = refused(photosapi.GrantAssetNotFound) })
	var refusal *domain.VenusRefusal
	if err := place(); !errors.As(err, &refusal) || refusal.Reason != domain.VenusAssetUnusable {
		t.Errorf("gone while read: %v", err)
	}
	e.lib.set(func() { e.lib.analysisFault = nil })
	// In the trash before the lookup: unusable too.
	e.lib.trash(added)
	if err := place(); !errors.As(err, &refusal) || refusal.Reason != domain.VenusAssetUnusable {
		t.Errorf("in the trash: %v", err)
	}
}

// A video added on the film page whose analysis fails is asked for once
// again, then skipped, as an imported one is (docs/specs/venus.md, 分析).
func TestAVideoAddedOnTheFilmPageIsSkippedWhenItsAnalysisFailsTwice(t *testing.T) {
	e := newVenusJobEnv(t)
	id, _ := madeFilm(t, e, 1)
	added := "asset:bad"
	e.lib.add(added, alice, "object:bad", 9)
	e.lib.set(func() { e.lib.states[added] = photos.AnalysisFailed })
	if _, err := e.addCut(id, "cut", added); err != nil {
		t.Fatal(err)
	}
	e.sweepAfter(time.Second)
	e.lib.set(func() { e.lib.states[added] = photos.AnalysisFailed })
	e.sweepAfter(time.Second)
	if listed, _ := assetOf(t, e, id, added); listed.Analysis != "skipped" {
		t.Fatalf("failed twice %+v", listed)
	}
}

// A video added on the film page that the photo library cannot analyse, its
// local model missing, is skipped: no job waits on it to fail the project,
// and the page would say 分析中 for ever (#905 review, 12-06).
func TestAVideoAddedOnTheFilmPageIsSkippedWithoutALocalModel(t *testing.T) {
	e := newVenusJobEnv(t)
	id, _ := madeFilm(t, e, 1)
	added := "asset:nomodel"
	e.lib.add(added, alice, "object:nomodel", 9)
	e.lib.set(func() { e.lib.states[added] = photos.AnalysisUnavailable })
	if _, err := e.addCut(id, "cut", added); err != nil {
		t.Fatal(err)
	}
	e.sweepAfter(time.Second)
	if listed, _ := assetOf(t, e, id, added); listed.Analysis != "skipped" {
		t.Fatalf("without a local model %+v", listed)
	}
}

// Only a project made takes a video on the film page: exporting, generating
// or another's is refused, the sample is read only, one deleted is gone,
// and another member's video is refused.
func TestAVideoIsAddedOnTheFilmPageOnlyToAProjectMade(t *testing.T) {
	e := newVenusJobEnv(t)
	id, _ := madeFilm(t, e, 1)
	e.lib.add("asset:new", alice, "object:new", 9)
	e.lib.add("asset:bob", "user:bob", "object:bob", 9)
	if _, err := e.addCut(id, "r1", "asset:bob"); !errors.Is(err, domain.ErrAssetsRefused) {
		t.Fatalf("bob's video: %v", err)
	}
	if _, err := e.addCut(app.VenusSampleID, "r2", "asset:new"); !errors.Is(err, domain.ErrSampleReadOnly) {
		t.Fatalf("the sample: %v", err)
	}
	e.store.Exec(t, "UPDATE venus_projects SET state = 'exporting' WHERE id = ?", id)
	if _, err := e.addCut(id, "r3", "asset:new"); !errors.Is(err, domain.ErrProjectState) {
		t.Fatalf("exporting: %v", err)
	}
	e.store.Exec(t, "UPDATE venus_projects SET state = 'exported' WHERE id = ?", id)
	if _, err := e.addCut(id, "r4", "asset:new"); err != nil {
		t.Fatalf("exported: %v", err)
	}
	uploading := e.uploadingAs("k9", "z.mov")
	if _, err := e.addCut(uploading.ID, "r5", "asset:new"); !errors.Is(err, domain.ErrProjectState) {
		t.Fatalf("uploading: %v", err)
	}
	if err := e.store.DeleteVenusProject(t.Context(), alice, id); err != nil {
		t.Fatal(err)
	}
	if _, err := e.addCut(id, "r6", "asset:new"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("deleted: %v", err)
	}
}

// 已导入素材 (M7-4) lays the videos out by the day shot: the list gives each
// video when it was shot, as the project's list keeps it.
func TestTheProjectsVideosSayWhenTheyWereShot(t *testing.T) {
	e := newVenusJobEnv(t)
	id, _ := madeFilm(t, e, 1)
	e.store.Exec(t, "UPDATE venus_files SET taken_at = '2026-11-02T20:00:00+08:00' WHERE project_id = ? AND asset_id <> ''", id)
	assets, err := e.store.VenusProjectAssets(t.Context(), alice, id)
	if err != nil || len(assets) == 0 {
		t.Fatalf("assets %+v %v", assets, err)
	}
	want := time.Date(2026, 11, 2, 12, 0, 0, 0, time.UTC)
	for _, asset := range assets {
		if asset.TakenAt == nil || !asset.TakenAt.Equal(want) {
			t.Fatalf("%s taken at %v, want %v", asset.AssetID, asset.TakenAt, want)
		}
	}
}
