// Package systemupdateapi serves Settings → 系统更新 (docs/specs/system-update.md)
// to administrators: the state of the system update service, which runs as
// root apart from the Product Service; the requests to check, download,
// install and go back; and the settings. It also installs by itself in the
// window the settings name, and writes the service's outcomes to the
// activity record.
package systemupdateapi

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/apiroute"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
	"github.com/zhongwater123/A-NAS/internal/localorigin"
	"github.com/zhongwater123/A-NAS/internal/systemupdate"
)

// Recorder writes to the activity record (accounts.Service.RecordSystemUpdate).
type Recorder interface {
	RecordSystemUpdate(ctx context.Context, actorID, action, resourceID, detail string, at time.Time) (bool, error)
}

// Work names what an install waits for: "storage" while the data volume
// converts or a storage plan runs, "apps" while an app installs or
// uninstalls. Restarting the services would cut them off.
type Work func(ctx context.Context) []string

// API serves the system update; a nil updater answers update_unavailable.
type API struct {
	updater  systemupdate.Updater
	work     Work
	recorder Recorder
	logger   *slog.Logger
	now      func() time.Time
}

func New(updater systemupdate.Updater, work Work, recorder Recorder, logger *slog.Logger) *API {
	if work == nil {
		work = func(context.Context) []string { return nil }
	}
	return &API{updater: updater, work: work, recorder: recorder, logger: logger, now: time.Now}
}

func (a *API) Routes() []apiroute.Route {
	return []apiroute.Route{
		{Method: http.MethodGet, Pattern: "/api/v1/system/update", Posture: apiroute.Admin, Handler: a.ready(a.status)},
		{Method: http.MethodPost, Pattern: "/api/v1/system/update/actions", Posture: apiroute.Admin, Handler: a.ready(a.act)},
		{Method: http.MethodPut, Pattern: "/api/v1/system/update/settings", Posture: apiroute.Admin, Handler: a.ready(a.setSettings)},
	}
}

func (a *API) ready(next apiroute.Handler) apiroute.Handler {
	return func(w http.ResponseWriter, r *http.Request, session accounts.Session) {
		if a.updater == nil {
			httpjson.WriteError(w, http.StatusServiceUnavailable, "update_unavailable", "system update is unavailable")
			return
		}
		next(w, r, session)
	}
}

func (a *API) status(w http.ResponseWriter, r *http.Request, _ accounts.Session) {
	status, err := a.updater.SystemUpdate(r.Context())
	if err != nil {
		a.unavailable(w, r, err)
		return
	}
	a.mirror(r.Context(), status)
	httpjson.Write(w, http.StatusOK, a.document(r.Context(), status))
}

type actionRequest struct {
	Action string `json:"action"`
}

func (a *API) act(w http.ResponseWriter, r *http.Request, session accounts.Session) {
	if err := localorigin.CheckWrite(r); err != nil {
		httpjson.WriteError(w, http.StatusForbidden, "forbidden", "system updates must come from the local desktop")
		return
	}
	var request actionRequest
	if !httpjson.Read(w, r, 256, &request) {
		return
	}
	if !systemupdate.Requestable(request.Action) {
		httpjson.WriteError(w, http.StatusBadRequest, "invalid_request", "the action is check, download, install, revert or restart")
		return
	}
	status, err := a.updater.SystemUpdate(r.Context())
	if err != nil {
		a.unavailable(w, r, err)
		return
	}
	if status.Running {
		httpjson.WriteError(w, http.StatusConflict, "update_busy", "a system update operation is running")
		return
	}
	if !actionReady(request.Action, status) {
		httpjson.WriteError(w, http.StatusConflict, "update_not_ready", "there is nothing to "+request.Action)
		return
	}
	if request.Action == systemupdate.RequestInstall || request.Action == systemupdate.RequestRevert ||
		request.Action == systemupdate.RequestRestart {
		if waiting := a.work(r.Context()); len(waiting) > 0 {
			httpjson.WriteError(w, http.StatusConflict, "update_waiting", "an install waits for "+waiting[0])
			return
		}
	}
	status, err = a.updater.RequestSystemUpdate(r.Context(),
		systemupdate.Request{Kind: request.Action, By: session.User.Username})
	if errors.Is(err, systemupdate.ErrBusy) {
		httpjson.WriteError(w, http.StatusConflict, "update_busy", "a system update operation is running")
		return
	}
	if err != nil {
		a.unavailable(w, r, err)
		return
	}
	version := status.Candidate
	switch request.Action {
	case systemupdate.RequestRevert:
		version = status.Previous
	case systemupdate.RequestRestart:
		version = status.Target
	}
	// A check is not recorded: the page asks for one whenever the last is an
	// hour old, and what a check finds is recorded when it fails.
	if request.Action != systemupdate.RequestCheck {
		a.record(r.Context(), session.User.ID, "system.update."+request.Action, "", map[string]string{"version": version}, time.Time{})
	}
	a.logger.InfoContext(r.Context(), "system update requested", "by", session.User.Username, "action", request.Action)
	httpjson.Write(w, http.StatusAccepted, a.document(r.Context(), status))
}

// actionReady reports whether the state has something the action acts on.
func actionReady(action string, status systemupdate.Status) bool {
	switch action {
	case systemupdate.RequestDownload:
		return status.Phase == systemupdate.PhaseAvailable
	case systemupdate.RequestInstall:
		return status.Phase == systemupdate.PhaseReady
	case systemupdate.RequestRevert:
		return status.Previous != "" && status.Phase != systemupdate.PhaseRestartPending
	case systemupdate.RequestRestart:
		return status.Phase == systemupdate.PhaseRestartPending
	}
	return true
}

func (a *API) setSettings(w http.ResponseWriter, r *http.Request, session accounts.Session) {
	if err := localorigin.CheckWrite(r); err != nil {
		httpjson.WriteError(w, http.StatusForbidden, "forbidden", "system updates must come from the local desktop")
		return
	}
	var settings systemupdate.Settings
	if !httpjson.Read(w, r, 512, &settings) {
		return
	}
	if err := settings.Validate(); err != nil {
		httpjson.WriteError(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	status, err := a.updater.SetSystemUpdateSettings(r.Context(), settings)
	if err != nil {
		a.unavailable(w, r, err)
		return
	}
	a.record(r.Context(), session.User.ID, "system.update.settings", "", settings, time.Time{})
	httpjson.Write(w, http.StatusOK, a.document(r.Context(), status))
}

func (a *API) unavailable(w http.ResponseWriter, r *http.Request, err error) {
	a.logger.ErrorContext(r.Context(), "system update unavailable", "error", err)
	httpjson.WriteError(w, http.StatusServiceUnavailable, "update_unavailable", "system update is unavailable")
}

// record reports whether it wrote a new activity event. A zero time is now.
func (a *API) record(ctx context.Context, actorID, action, resourceID string, detail any, at time.Time) bool {
	if a.recorder == nil {
		return false
	}
	data, err := json.Marshal(detail)
	if err == nil {
		var written bool
		written, err = a.recorder.RecordSystemUpdate(ctx, actorID, action, resourceID, string(data), at)
		if err == nil {
			return written
		}
	}
	a.logger.ErrorContext(ctx, "system update not written to the activity record", "action", action, "error", err)
	return false
}

// systemActor is the actor the activity log shows as 系统 and filters as 系统任务
// (internal/activityapi); who started an operation is in the detail.
const systemActor = "system"

// mirror writes the outcomes the service recorded to the activity record, at
// the time each happened; that time names it, so writing it again changes
// nothing.
func (a *API) mirror(ctx context.Context, status systemupdate.Status) {
	for _, record := range slices.Backward(status.Records) {
		detail := map[string]string{"version": record.Version, "from": record.From, "by": record.By}
		if record.Problem != nil {
			detail["problem"] = record.Problem.Code
		}
		a.record(ctx, systemActor, "system.update.result."+record.Kind,
			record.At.UTC().Format(time.RFC3339Nano)+" "+record.Kind, detail, record.At)
	}
}

// Run installs by itself while the settings allow it: every few minutes,
// within the window, a downloaded version is installed once nothing waits
// on the services, asked for once a window. It also writes the outcomes to
// the activity record. It returns when ctx ends.
func (a *API) Run(ctx context.Context, every time.Duration) {
	if a.updater == nil {
		return
	}
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		a.automatic(ctx)
	}
}

func (a *API) automatic(ctx context.Context) {
	status, err := a.updater.SystemUpdate(ctx)
	if err != nil {
		return
	}
	a.mirror(ctx, status)
	now := a.now()
	// A version that is ready is installed; on a device that runs the A-NAS
	// image, one an administrator installed and that waits for a restart is
	// restarted into, as an automatic install of it would be.
	kind, version := systemupdate.RequestInstall, status.Candidate
	if status.Phase == systemupdate.PhaseRestartPending {
		kind, version = systemupdate.RequestRestart, status.Target
	}
	if status.Running || (status.Phase != systemupdate.PhaseReady && status.Phase != systemupdate.PhaseRestartPending) ||
		!status.Settings.AutoInstall || !status.Settings.InWindow(now) || len(a.work(ctx)) > 0 {
		return
	}
	// Record the attempt and claim this window before dispatch. A service
	// restart or a rejected request must not permit a second dispatch.
	window := status.Settings.WindowOpened(now).UTC().Format(time.RFC3339)
	claim := "automatic " + window
	if kind == systemupdate.RequestRestart {
		claim = "automatic restart " + window
	}
	if !a.record(ctx, systemActor, "system.update."+kind, claim,
		map[string]string{"version": version, "by": systemupdate.ByAutomatic}, now) {
		return
	}
	request := systemupdate.Request{Kind: kind, By: systemupdate.ByAutomatic}
	if _, err := a.updater.RequestSystemUpdate(ctx, request); err != nil {
		a.logger.ErrorContext(ctx, "automatic "+kind+" not started", "error", err)
		return
	}
	a.logger.InfoContext(ctx, "automatic "+kind+" started", "version", version)
}

// Document is the page's view of the service.
type Document struct {
	Phase                   systemupdate.Phase    `json:"phase"`
	Running                 bool                  `json:"running"`
	Current                 string                `json:"current,omitempty"`
	Previous                string                `json:"previous,omitempty"`
	Candidate               string                `json:"candidate,omitempty"`
	DownloadBytes           int64                 `json:"downloadBytes"`
	DownloadedBytes         int64                 `json:"downloadedBytes"`
	Suites                  []string              `json:"suites"`
	CheckedAt               *time.Time            `json:"checkedAt,omitempty"`
	InstalledAt             *time.Time            `json:"installedAt,omitempty"`
	Target                  string                `json:"target,omitempty"`
	StartedAt               *time.Time            `json:"startedAt,omitempty"`
	Problem                 *systemupdate.Problem `json:"problem,omitempty"`
	SpaceEstimateIncomplete bool                  `json:"spaceEstimateIncomplete,omitempty"`
	Records                 []systemupdate.Record `json:"records"`
	Settings                systemupdate.Settings `json:"settings"`
	// Waiting names what an install waits for now.
	Waiting []string `json:"waiting"`
	// Image is set on a device that runs the A-NAS image.
	Image *ImageDocument `json:"image,omitempty"`
}

// ImageDocument is what the page shows of a device that runs the A-NAS
// image.
type ImageDocument struct {
	// Base is the base image the device runs, by its release's sequence.
	Base string `json:"base"`
	// Restart says that installing the candidate writes a new base, which
	// takes effect after a restart.
	Restart bool `json:"restart"`
}

func (a *API) document(ctx context.Context, status systemupdate.Status) Document {
	document := Document{
		Phase: status.Phase, Running: status.Running, Current: status.Current, Previous: status.Previous,
		Candidate: status.Candidate, DownloadBytes: status.DownloadBytes, DownloadedBytes: status.DownloadedBytes,
		Suites: status.Suites, CheckedAt: timePointer(status.CheckedAt), InstalledAt: timePointer(status.InstalledAt),
		Target: status.Target, Problem: status.Problem, Records: status.Records,
		Settings: status.Settings, Waiting: a.work(ctx),
	}
	if status.Running || status.Phase.Busy() || status.Phase == systemupdate.PhaseRestartPending {
		document.StartedAt = timePointer(status.StartedAt)
	}
	switch status.Phase {
	case systemupdate.PhaseAvailable, systemupdate.PhaseDownloading, systemupdate.PhaseReady, systemupdate.PhaseInstalling:
		document.SpaceEstimateIncomplete = status.Image == nil && status.Candidate != "" && status.SpaceEstimateIncomplete
	}
	if status.Image != nil {
		document.Image = &ImageDocument{Base: status.Image.Base, Restart: status.Image.Restart}
	}
	if document.Suites == nil {
		document.Suites = []string{}
	}
	if document.Records == nil {
		document.Records = []systemupdate.Record{}
	}
	if document.Waiting == nil {
		document.Waiting = []string{}
	}
	return document
}

func timePointer(value time.Time) *time.Time {
	if value.IsZero() {
		return nil
	}
	return &value
}
