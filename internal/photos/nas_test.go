package photos_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
)

func nasSource(t *testing.T, s *photos.Service) (photos.NASSource, string) {
	t.Helper()
	filename := filepath.Join(t.TempDir(), "original.mp4")
	if err := os.WriteFile(filename, mp4Bytes(1), 0600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(filename)
	if err != nil {
		t.Fatal(err)
	}
	source := photos.NASSource{OwnerID: namedAlice.UserID, EntryID: "file:1", Name: info.Name(), Size: info.Size(), ModifiedMS: info.ModTime().UnixMilli()}
	s.SetNASOpener(func(_ context.Context, got photos.NASSource) (*os.File, error) {
		if got != source {
			return nil, photos.ErrNotFound
		}
		return os.Open(filename)
	})
	return source, filename
}

func TestNASGrantReadsTheOriginalWithoutCopyingOrUploading(t *testing.T) {
	ctx := t.Context()
	s, _, root := videoService(t, phoneVideo())
	source, filename := nasSource(t, s)
	asset, err := s.ReferenceNAS(ctx, namedAlice, source)
	if err != nil || asset.Video == nil || asset.Video.Duration != 42.5 || asset.Width != 1080 || asset.Height != 1920 || !strings.HasPrefix(asset.ID, "photo:nas-") {
		t.Fatalf("reference = %+v, %v", asset, err)
	}
	same, err := s.ReferenceNAS(ctx, namedAlice, source)
	if err != nil || asset.ID != same.ID {
		t.Fatalf("reference repeated = %+v, %v", same, err)
	}
	frame, err := s.NASPoster(ctx, namedAlice, asset.ID)
	if err != nil || !bytes.HasPrefix(frame, []byte{0xff, 0xd8}) {
		t.Fatalf("poster: %d bytes, %v", len(frame), err)
	}
	for _, dir := range []string{"objects", "staging"} {
		entries, err := os.ReadDir(filepath.Join(root, dir))
		if err != nil || len(entries) != 0 {
			t.Fatalf("%s: %v, %v", dir, entries, err)
		}
	}
	if report, err := s.Reconcile(ctx); err != nil || report.MissingObjects != 0 {
		t.Fatalf("reconcile = %+v, %v", report, err)
	}
	db := catalog(t, root)
	var jobs int
	if err := db.QueryRow("SELECT COUNT(*) FROM jobs").Scan(&jobs); err != nil || jobs != 0 {
		t.Fatalf("jobs before submission = %d, %v", jobs, err)
	}
	owner := granting(namedAlice)
	ids := []string{asset.ID}
	grant, err := s.RegisterGrant(ctx, owner, "project:1", ids)
	if err != nil {
		t.Fatal(err)
	}
	looked, err := s.LookupGrant(ctx, owner, grant.ID, ids)
	if err != nil || len(looked) != 1 || looked[0].NAS == nil || *looked[0].NAS != source {
		t.Fatalf("grant source: %+v, %v", looked, err)
	}
	bulk := []string{asset.ID}
	for i := range photos.MaxNASLookup {
		bulk = append(bulk, fmt.Sprintf("photo:%d", i))
	}
	batch, err := s.LookupGrant(ctx, owner, grant.ID, bulk)
	if err != nil || len(batch) != len(bulk) || batch[0].NAS != nil || batch[0].Status != photos.GrantAvailable {
		t.Fatalf("bulk lookups should omit metadata: %+v, %v", batch, err)
	}
	file, object, err := s.OpenGrant(ctx, owner, grant.ID, asset.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = file.Close() }()
	got, err := file.Stat()
	if err != nil {
		t.Fatal(err)
	}
	want, err := os.Stat(filename)
	if err != nil || !os.SameFile(got, want) {
		t.Fatalf("grant opened a different file: %v", err)
	}
	data, err := io.ReadAll(file)
	if err != nil || !bytes.Equal(data, mp4Bytes(1)) {
		t.Fatalf("original bytes = %d, %v", len(data), err)
	}
	if err := s.AnalyzeGrant(ctx, owner, grant.ID, ids, false); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow("SELECT COUNT(*) FROM jobs WHERE object_id = ?", object).Scan(&jobs); err != nil || jobs == 0 {
		t.Fatalf("no analysis after submission: jobs = %d, %v", jobs, err)
	}
	// Replace the file without changing its size, name or reported mtime.
	if err := os.Remove(filename); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filename, mp4Bytes(2), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(filename, want.ModTime(), want.ModTime()); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s.OpenGrant(ctx, owner, grant.ID, asset.ID); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("original changed: %v", err)
	}
	if _, err := s.RegisterGrant(ctx, owner, "project:2", ids); !errors.Is(err, photos.ErrGrantAssets) {
		t.Fatalf("registered changed original: %v", err)
	}
	next, err := s.ReferenceNAS(ctx, namedAlice, source)
	if err != nil || next.ID == asset.ID {
		t.Fatalf("replacement reused old analysis: %s, %v", next.ID, err)
	}
}

func TestNASPruneDropsOnlyUnreferencedMetadata(t *testing.T) {
	ctx := t.Context()
	now := time.Now()
	s, err := photos.Open(filepath.Join(t.TempDir(), "photos"), photos.Options{Media: &videoDecoder{probe: phoneVideo()}, DisableCapacityReserve: true, Now: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = s.Close() }()
	source, filename := nasSource(t, s)
	asset, err := s.ReferenceNAS(ctx, namedAlice, source)
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(6 * 24 * time.Hour)
	if _, err = s.ReferenceNAS(ctx, namedAlice, source); err != nil {
		t.Fatal(err)
	}
	prune := func(days int) {
		t.Helper()
		now = now.Add(time.Duration(days) * 24 * time.Hour)
		if _, err := s.PruneMontageAnalysis(ctx); err != nil {
			t.Fatal(err)
		}
	}
	prune(2)
	grant, err := s.RegisterGrant(ctx, granting(namedAlice), "project:1", []string{asset.ID})
	if err != nil {
		t.Fatal(err)
	}
	prune(10)
	if _, err = s.NASPoster(ctx, namedAlice, asset.ID); err != nil {
		t.Fatal(err)
	}
	if err = s.RevokeGrant(ctx, grant.ID); err != nil {
		t.Fatal(err)
	}
	prune(1)
	prune(8)
	if _, err = s.NASPoster(ctx, namedAlice, asset.ID); !errors.Is(err, photos.ErrNotFound) {
		t.Fatalf("expired reference: %v", err)
	}
	if _, err = os.Stat(filename); err != nil {
		t.Fatal(err)
	}
}

func TestNASAnalysisReopensTheOriginalAfterRestart(t *testing.T) {
	f := newMontageFixture(t)
	f.enableCompute(t)
	source, path := nasSource(t, f.service)
	asset, err := f.service.ReferenceNAS(t.Context(), namedAlice, source)
	if err != nil {
		t.Fatal(err)
	}
	grant, _ := f.grant(t, namedAlice, "project:restart", asset)
	f.restart(t)
	f.service.SetNASOpener(func(_ context.Context, got photos.NASSource) (*os.File, error) {
		if got != source {
			return nil, photos.ErrNotFound
		}
		return os.Open(path)
	})
	processAI(t, f.service, f.embedder, f.gate)
	analysis, vectors := f.analysis(t, namedAlice, grant.ID, asset.ID)
	if len(vectors) == 0 || analysis.CardCount == 0 || len(analysis.CardList) == 0 {
		t.Fatalf("expected windows and cards from the original: %+v", analysis)
	}
}

// While the original cannot be opened, as while the Product Service restarts
// or the member is signed out, no answer says that it is missing, which
// VideoCut would drop the video for, and the analysis waits without spending
// an attempt.
func TestNASOriginalUnavailableIsNotMissing(t *testing.T) {
	ctx := t.Context()
	f := newMontageFixture(t)
	f.enableCompute(t)
	source, path := nasSource(t, f.service)
	asset, err := f.service.ReferenceNAS(ctx, namedAlice, source)
	if err != nil {
		t.Fatal(err)
	}
	grant, _ := f.grant(t, namedAlice, "project:away", asset)
	owner, ids := granting(namedAlice), []string{asset.ID}
	away := true
	f.service.SetNASOpener(func(context.Context, photos.NASSource) (*os.File, error) {
		if away {
			// As dialing the socket a stopped Product Service removed.
			return nil, fmt.Errorf("dial unix: %w", fs.ErrNotExist)
		}
		return os.Open(path)
	})
	unavailable := func(what string, err error) {
		t.Helper()
		if !errors.Is(err, photos.ErrOriginalUnavailable) || errors.Is(err, photos.ErrNotFound) || errors.Is(err, photos.ErrGrantAssets) {
			t.Fatalf("%s = %v; want the original unavailable", what, err)
		}
	}
	_, err = f.service.LookupGrant(ctx, owner, grant.ID, ids)
	unavailable("lookup", err)
	_, _, err = f.service.OpenGrant(ctx, owner, grant.ID, asset.ID)
	unavailable("open", err)
	_, err = f.service.RegisterGrant(ctx, owner, "project:other", ids)
	unavailable("register", err)
	_, err = f.service.ReferenceNAS(ctx, namedAlice, source)
	unavailable("reference", err)
	_, err = f.service.NASPoster(ctx, namedAlice, asset.ID)
	unavailable("poster", err)

	// Each stage that reads the original waits a minute at a time, more
	// often than a job has attempts, and goes on once it opens again.
	embedder := newDescribingEmbedder()
	embedder.model = "reader-1"
	for _, derivation := range []string{"montage-windows/v1", qualityJob, describeJob} {
		away = true
		for range 5 {
			processAI(t, f.service, embedder, f.gate)
			f.wantJob(t, derivation, jobRow{state: "pending"})
			f.clock.Advance(time.Minute)
		}
		away = false
		for {
			if _, left := f.job(t, derivation); !left {
				break
			}
			if worked, err := f.service.ProcessAIJob(ctx, embedder, f.gate); !worked || err != nil {
				t.Fatalf("%s once the original opens again = %v, %v", derivation, worked, err)
			}
		}
	}
	processAI(t, f.service, embedder, f.gate)
	if looked, err := f.service.LookupGrant(ctx, owner, grant.ID, ids); err != nil || looked[0].Status != photos.GrantAvailable {
		t.Fatalf("lookup once it opens again = %+v, %v", looked, err)
	}
	analysis, vectors := f.analysis(t, namedAlice, grant.ID, asset.ID)
	if len(vectors) == 0 || analysis.CardCount == 0 || len(analysis.Descriptions) == 0 {
		t.Fatalf("the analysis did not go on: %+v", analysis)
	}
}
