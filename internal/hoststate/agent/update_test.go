package agent

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/hoststate/agent/wire"
	"github.com/zhongwater123/A-NAS/internal/systemupdate"
)

type updateTransport func(*http.Request) (*http.Response, error)

func (send updateTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	return send(request)
}

func TestSystemUpdateClientRequestsTheNoticeAndCanReadAnOldHost(t *testing.T) {
	for _, host := range []struct {
		name    string
		warning bool
	}{{"old host", false}, {"current host", true}} {
		t.Run(host.name, func(t *testing.T) {
			client := &Client{operationClient: &http.Client{Transport: updateTransport(func(request *http.Request) (*http.Response, error) {
				if request.URL.Query().Get(wire.SystemUpdateEstimateQuery) != "1" {
					t.Errorf("%s %s did not request the size notice", request.Method, request.URL)
				}
				var reply bytes.Buffer
				var status systemupdate.Status
				status.Phase, status.Current, status.Candidate = systemupdate.PhaseReady, "1", "2"
				status.SpaceEstimateIncomplete = host.warning
				err := json.NewEncoder(&reply).Encode(status)
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(&reply)}, err
			})}}
			ctx := t.Context()
			read, readErr := client.SystemUpdate(ctx)
			act, actErr := client.RequestSystemUpdate(ctx, systemupdate.Request{Kind: systemupdate.RequestInstall, By: "owner"})
			settings, settingsErr := client.SetSystemUpdateSettings(ctx, systemupdate.DefaultSettings())
			for _, got := range []struct {
				status systemupdate.Status
				err    error
			}{{read, readErr}, {act, actErr}, {settings, settingsErr}} {
				if got.err != nil || got.status.SpaceEstimateIncomplete != host.warning || got.status.Candidate != "2" {
					t.Errorf("status = %+v, err=%v, want candidate with warning=%t", got.status, got.err, host.warning)
				}
			}
		})
	}
}
