package app_test

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
	"github.com/zhongwater123/A-NAS/internal/videocut/protocol"
)

const uploadOwner = "user:alice"
const uploadBeat = 30 * time.Second

func TestVenusUploadHeartbeatRejectsNegativeBytes(t *testing.T) {
	e := newUploadEnv(t)
	project := e.uploadingAs("p", "clip.mov")
	path := fmt.Sprintf("%s/projects/%s/heartbeat?uploadAttempt=%d", protocol.PathPrefix, project.ID, project.UploadAttempt)
	request := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"sent":-1}`))
	request.Header.Set("Content-Type", "application/json")
	request = request.WithContext(accounts.WithUser(request.Context(), accounts.User{ID: uploadOwner, Username: "alice"}))
	result := httptest.NewRecorder()
	protocol.New(e.store, nil).ServeHTTP(result, request)
	if result.Code != http.StatusBadRequest {
		t.Fatalf("negative sent = %d %s", result.Code, result.Body)
	}
}

func sendUploadBeat(t *testing.T, store *app.Store, project domain.VenusProject, sent *int64) {
	t.Helper()
	if err := store.ReportVenusUploadProgress(t.Context(), uploadOwner, project.ID, project.UploadAttempt, false, sent); err != nil {
		t.Fatal(err)
	}
}

func TestUploadSlotRemainsWhileBytesOrAssetsArrive(t *testing.T) {
	for _, behavior := range []string{"growing offset", "asset", "older client"} {
		t.Run(behavior, func(t *testing.T) {
			e := newUploadEnv(t)
			project := e.uploadingAs("p", "a.mov", "b.mov")
			zero := int64(0)
			sendUploadBeat(t, e.store, project, &zero)
			for elapsed := uploadBeat; elapsed <= app.VenusUploadStall+uploadBeat; elapsed += uploadBeat {
				e.clock.advance(uploadBeat)
				sent := &zero
				switch behavior {
				case "growing offset":
					sent = new(int64(elapsed / uploadBeat))
				case "asset":
					if elapsed == app.VenusUploadStall-uploadBeat {
						if _, err := e.give(project, 0); err != nil {
							t.Fatal(err)
						}
					}
				case "older client":
					sent = nil
				}
				sendUploadBeat(t, e.store, project, sent)
			}
			waiting := e.create("user:bob", "waiting", localFile("waiting.mov", 2))
			if _, err := e.store.GenerateVenus(t.Context(), "user:bob", waiting.ID, "start"); !errors.Is(err, domain.ErrVenusUploadBusy) {
				t.Fatalf("the uploading project lost its place: %v", err)
			}
		})
	}
}

func TestUploadStallReleasesTheSlotAndFencesAutomaticResume(t *testing.T) {
	for _, manual := range []bool{false, true} {
		t.Run(fmt.Sprintf("manual=%v", manual), func(t *testing.T) {
			e := newUploadEnv(t)
			ctx := t.Context()
			project := e.uploadingAs("p", "a.mov")
			sent := int64(42)
			sendUploadBeat(t, e.store, project, &sent)
			for range app.VenusUploadStall / uploadBeat {
				e.clock.advance(uploadBeat)
				sendUploadBeat(t, e.store, project, &sent)
			}
			waiting := e.create("user:bob", "waiting", localFile("waiting.mov", 2))
			started, err := e.store.GenerateVenus(ctx, "user:bob", waiting.ID, "start")
			if err != nil || started.State != domain.VenusUploading {
				t.Fatalf("claim the stalled slot: %s, %v", started.State, err)
			}
			if got := e.project(uploadOwner, project.ID); got.State != domain.VenusUploadInterrupted || got.UploadAttempt != project.UploadAttempt {
				t.Fatalf("stalled upload: %s attempt %d", got.State, got.UploadAttempt)
			}
			if err := e.store.ReportVenusUpload(ctx, "user:bob", started.ID, started.UploadAttempt, true); err != nil {
				t.Fatal(err)
			}
			command := app.VenusResumeRequest{Key: "resume", ExpectedAttempt: &project.UploadAttempt, Sent: &sent}
			if _, err := e.store.ResumeVenusRequest(ctx, uploadOwner, project.ID, command); !errors.Is(err, domain.ErrVenusUploadStalled) {
				t.Fatalf("unchanged offset took back the slot: %v", err)
			}
			if manual {
				command = app.VenusResumeRequest{Key: "manual", Selection: &domain.VenusResumeFiles{
					UploadAttempt: &project.UploadAttempt, AvailableFileIDs: []string{project.Files[0].ID}, MissingFileIDs: []string{},
				}}
			} else {
				sent++
			}
			again, err := e.store.ResumeVenusRequest(ctx, uploadOwner, project.ID, command)
			if err != nil || again.State != domain.VenusUploading || again.UploadAttempt != project.UploadAttempt+1 {
				t.Fatalf("resume after waiting: %s attempt %d, %v", again.State, again.UploadAttempt, err)
			}
		})
	}
}

func TestUploadStallLateVideosAllowAutomaticResume(t *testing.T) {
	for _, tc := range []struct {
		name  string
		files []string
		state domain.VenusState
	}{
		{"one file still pending", []string{"a.mov", "b.mov"}, domain.VenusUploading},
		{"all files already delivered", []string{"a.mov"}, domain.VenusGenerating},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newUploadEnv(t)
			ctx := t.Context()
			project := e.uploadingAs("p", tc.files...)
			sent := int64(42)
			sendUploadBeat(t, e.store, project, &sent)
			for range app.VenusUploadStall / uploadBeat {
				e.clock.advance(uploadBeat)
				sendUploadBeat(t, e.store, project, &sent)
			}
			if err := e.store.SweepVenus(ctx); err != nil {
				t.Fatal(err)
			}
			if got := e.project(uploadOwner, project.ID); got.State != domain.VenusUploadInterrupted {
				t.Fatalf("stalled upload = %s", got.State)
			}
			command := app.VenusResumeRequest{Key: "resume", ExpectedAttempt: &project.UploadAttempt, Sent: &sent}
			if _, err := e.store.ResumeVenusRequest(ctx, uploadOwner, project.ID, command); !errors.Is(err, domain.ErrVenusUploadStalled) {
				t.Fatalf("automatic resume before the video arrived = %v, want upload stalled", err)
			}
			if _, err := e.give(project, 0); err != nil {
				t.Fatal(err)
			}
			if got := e.project(uploadOwner, project.ID); got.State != domain.VenusUploadInterrupted || got.Progress.Uploaded != 1 {
				t.Fatalf("after late video: %s, uploaded %d", got.State, got.Progress.Uploaded)
			}
			if tc.state == domain.VenusGenerating {
				// A finished upload can move on while another project holds the slot.
				waiting := e.create("user:bob", "waiting", localFile("waiting.mov", 2))
				if started, err := e.store.GenerateVenus(ctx, "user:bob", waiting.ID, "start"); err != nil || started.State != domain.VenusUploading {
					t.Fatalf("claim the free upload slot: %s, %v", started.State, err)
				}
			}
			again, err := e.store.ResumeVenusRequest(ctx, uploadOwner, project.ID, command)
			if err != nil || again.State != tc.state {
				t.Fatalf("automatic resume after the video arrived = %s, %v; want %s", again.State, err, tc.state)
			}
		})
	}
}

func TestUploadProgressHasAGracePeriodAfterStoreReopens(t *testing.T) {
	root := t.TempDir()
	c := &clock{at: time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)}
	lib := newLibrary()
	e := &venusEnv{t: t, store: openStore(t, root, lib, c.now), clock: c}
	ctx := t.Context()
	project := e.create(uploadOwner, "upload", localFile("a.mov", 2))
	project, err := e.store.GenerateVenus(ctx, uploadOwner, project.ID, "start")
	if err != nil {
		t.Fatal(err)
	}
	zero := int64(0)
	for range app.VenusUploadStall/uploadBeat - 1 {
		e.clock.advance(uploadBeat)
		sendUploadBeat(t, e.store, project, &zero)
	}
	reopened := openStore(t, root, lib, c.now)
	for range app.VenusUploadStall/uploadBeat - 1 {
		e.clock.advance(uploadBeat)
		sendUploadBeat(t, reopened, project, &zero)
	}
	if err := reopened.SweepVenus(ctx); err != nil {
		t.Fatal(err)
	}
	if got := e.project(uploadOwner, project.ID); got.State != domain.VenusUploading {
		t.Fatalf("restart cut the new observation window short: %s", got.State)
	}
	e.clock.advance(uploadBeat)
	sendUploadBeat(t, reopened, project, &zero)
	if err := reopened.SweepVenus(ctx); err != nil {
		t.Fatal(err)
	}
	if got := e.project(uploadOwner, project.ID); got.State != domain.VenusUploadInterrupted {
		t.Fatalf("sweep did not release the stalled slot: %s", got.State)
	}
}

func TestConcurrentClaimsOfAStalledUploadHaveOneWinner(t *testing.T) {
	e := newUploadEnv(t)
	project := e.uploadingAs("p", "a.mov")
	zero := int64(0)
	sendUploadBeat(t, e.store, project, &zero)
	for range app.VenusUploadStall / uploadBeat {
		e.clock.advance(uploadBeat)
		sendUploadBeat(t, e.store, project, &zero)
	}
	results := make(chan error, 2)
	start := make(chan struct{})
	for _, owner := range []string{"user:bob", "user:charlie"} {
		waiting := e.create(owner, "waiting", localFile("b.mov", 2))
		go func() {
			<-start
			_, err := e.store.GenerateVenus(t.Context(), owner, waiting.ID, "start")
			results <- err
		}()
	}
	close(start)
	var claimed, busy int
	for range 2 {
		switch err := <-results; {
		case err == nil:
			claimed++
		case errors.Is(err, domain.ErrVenusUploadBusy):
			busy++
		default:
			t.Fatal(err)
		}
	}
	if claimed != 1 || busy != 1 {
		t.Fatalf("claims = %d, busy = %d", claimed, busy)
	}
}
