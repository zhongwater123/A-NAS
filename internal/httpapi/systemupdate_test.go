package httpapi_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/systemupdate"
	"github.com/zhongwater123/A-NAS/internal/systemupdateapi"
)

// hostUpdater is the update service in memory, whose candidate's size is
// only estimated; it fails with err when that is set.
type hostUpdater struct {
	systemupdate.Updater
	err error
}

func (u *hostUpdater) SystemUpdate(ctx context.Context) (systemupdate.Status, error) {
	if u.err != nil {
		return systemupdate.Status{}, u.err
	}
	status, err := u.Updater.SystemUpdate(ctx)
	status.SpaceEstimateIncomplete = status.Candidate != ""
	return status, err
}

func TestSystemUpdateFollowsTheContractForAdministratorsAlone(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const path, actions, settings = "/api/v1/system/update", "/api/v1/system/update/actions", "/api/v1/system/update/settings"
		var waiting []string
		updater := &hostUpdater{Updater: systemupdate.NewMemory("1.0.1", "1.0.2", time.Minute, false)}
		h := openHousehold(t, httpapi.ProductDependencies{})
		h = h.with(t, httpapi.ProductDependencies{SystemUpdate: systemupdateapi.New(updater, func(context.Context) []string { return waiting }, h.accounts,
			slog.New(slog.NewTextHandler(io.Discard, nil)))})
		status := func() systemupdateapi.Document {
			t.Helper()
			var status systemupdateapi.Document
			h.owner.read(path, &status)
			return status
		}
		h.alice.refused(http.MethodGet, path, "", http.StatusForbidden, "forbidden")
		h.alice.refused(http.MethodPost, actions, `{"action":"install"}`, http.StatusForbidden, "forbidden")
		if got := status(); got.Phase != systemupdate.PhaseReady || got.Candidate != "1.0.2" || got.Running || !got.SpaceEstimateIncomplete {
			t.Fatalf("status = %+v, want 1.0.2 ready", got)
		}

		// An install waits while the services must not restart.
		waiting = []string{"apps"}
		h.owner.refused(http.MethodPost, actions, `{"action":"install"}`, http.StatusConflict, "update_waiting")
		if got := status(); len(got.Waiting) != 1 || got.Waiting[0] != "apps" || got.Current != "1.0.1" || got.Running {
			t.Fatalf("status while apps work = %+v", got)
		}
		waiting = nil
		h.owner.refused(http.MethodPost, actions, `{"action":"format"}`, http.StatusBadRequest, "invalid_request")
		h.owner.refused(http.MethodPost, actions, `{"action":"revert"}`, http.StatusConflict, "update_not_ready")
		h.owner.do(http.MethodPost, actions, `{"action":"install"}`, nil, http.StatusAccepted)
		h.owner.refused(http.MethodPost, actions, `{"action":"check"}`, http.StatusConflict, "update_busy")
		time.Sleep(time.Minute)
		if got := status(); got.Phase != systemupdate.PhaseUpToDate || got.Current != "1.0.2" || got.Previous != "1.0.1" || got.SpaceEstimateIncomplete ||
			got.Records[0].Kind != systemupdate.RecordUpdated || got.Records[0].By != "owner" {
			t.Fatalf("after the install = %+v", got)
		}
		h.owner.refused(http.MethodPost, actions, `{"action":"install"}`, http.StatusConflict, "update_not_ready")
		h.owner.do(http.MethodPost, actions, `{"action":"revert"}`, nil, http.StatusAccepted)
		time.Sleep(time.Minute)
		if got := status(); got.Current != "1.0.1" || got.Previous != "" || got.Records[0].Kind != systemupdate.RecordReverted {
			t.Fatalf("after going back = %+v", got)
		}

		h.owner.do(http.MethodPut, settings, `{"autoDownload":false,"autoInstall":true,"windowStart":"23:30","windowEnd":"02:00"}`, nil, http.StatusOK)
		h.owner.refused(http.MethodPut, settings, `{"autoDownload":false,"autoInstall":true,"windowStart":"02:00","windowEnd":"02:00"}`, http.StatusBadRequest, "invalid_request")
		if got := status().Settings; got != (systemupdate.Settings{AutoInstall: true, WindowStart: "23:30", WindowEnd: "02:00"}) {
			t.Fatalf("settings = %+v", got)
		}

		// Requests and outcomes are in the activity record under 系统, each
		// outcome once however often the page reads it.
		counts := map[string]int{}
		for _, item := range h.owner.activity("?category=system").Items {
			counts[item.Action]++
			// Outcomes are the system's, requests the administrator's.
			if outcome := strings.HasPrefix(item.Action, "system.update.result."); item.System != outcome {
				t.Errorf("%s: system = %v", item.Action, item.System)
			}
		}
		if want := map[string]int{
			"system.update.install": 1, "system.update.revert": 1, "system.update.settings": 1,
			"system.update.result.updated": 2, "system.update.result.reverted": 1,
		}; !maps.Equal(counts, want) {
			t.Errorf("activity = %v, want %v", counts, want)
		}

		updater.err = errors.New("the Host Agent does not answer")
		h.owner.refused(http.MethodGet, path, "", http.StatusServiceUnavailable, "update_unavailable")
	})
}
