// Package transfersapi exposes 传输中心: /api/v1/transfers to follow and
// manage uploads and downloads, and /api/v1/uploads, the tus endpoint that
// uploads arrive at (ADR 0019). Like feedbackapi it does not authenticate:
// the Product Service attaches the signed-in user (accounts.WithUser) and the session
// token the File Broker needs, and checks CSRF on writes.
package transfersapi

import (
	"context"
	"log/slog"
	"net/http"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/apiroute"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
	"github.com/zhongwater123/A-NAS/internal/transfers"
	"github.com/zhongwater123/A-NAS/internal/tusupload"
)

const (
	TransfersPath = "/api/v1/transfers"
	UploadsPath   = "/api/v1/uploads"
)

func userOf(ctx context.Context) (accounts.User, bool) {
	user, ok := accounts.UserFrom(ctx)
	return user, ok && user.ID != ""
}

type handler struct {
	service *transfers.Service
	uploads http.Handler
	logger  *slog.Logger
	mux     *apiroute.Mux
}

// New returns the transfer API. A nil service answers 503
// transfers_unavailable.
func New(service *transfers.Service, logger *slog.Logger) (http.Handler, error) {
	if logger == nil {
		logger = slog.Default()
	}
	h := &handler{service: service, logger: logger, mux: apiroute.NewMux()}
	if service != nil {
		uploads, err := tusupload.New(tusupload.Config{Path: UploadsPath, Store: uploadStore{service: service, logger: logger}})
		if err != nil {
			return nil, err
		}
		h.uploads = uploads
	}
	routes := map[string]func(http.ResponseWriter, *http.Request, accounts.User){
		"GET " + TransfersPath:                   h.list,
		"DELETE " + TransfersPath:                h.clear,
		"POST " + TransfersPath + "/downloads":   h.createDownload,
		"GET " + TransfersPath + "/{id}":         h.get,
		"DELETE " + TransfersPath + "/{id}":      h.remove,
		"GET " + TransfersPath + "/{id}/content": h.content,
		"POST " + TransfersPath + "/{id}/pause":  h.pause,
		"POST " + TransfersPath + "/{id}/cancel": h.cancel,
		// tus 1.0 without its extensions for downloads and concatenation.
		"POST " + UploadsPath:             h.upload,
		"HEAD " + UploadsPath + "/{id}":   h.upload,
		"PATCH " + UploadsPath + "/{id}":  h.upload,
		"DELETE " + UploadsPath + "/{id}": h.upload,
	}
	for pattern, route := range routes {
		h.mux.HandleFunc(pattern, h.withUser(route))
	}
	h.mux.HandleFunc(TransfersPath+"/", func(w http.ResponseWriter, _ *http.Request) {
		httpjson.WriteError(w, http.StatusNotFound, "not_found", "resource not found")
	})
	return h, nil
}

// Endpoints are the operations the transfer API serves under TransfersPath
// and UploadsPath.
func Endpoints() []apiroute.Endpoint {
	h, _ := New(nil, nil)
	return h.(*handler).mux.Endpoints()
}

func (h *handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if h.service == nil {
		httpjson.WriteError(w, http.StatusServiceUnavailable, "transfers_unavailable", "transfers are unavailable")
		return
	}
	h.mux.ServeHTTP(w, r)
}

func (h *handler) withUser(next func(http.ResponseWriter, *http.Request, accounts.User)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		user, ok := userOf(r.Context())
		if !ok {
			httpjson.WriteError(w, http.StatusUnauthorized, "authentication_required", "authentication is required")
			return
		}
		next(w, r, user)
	}
}

func (h *handler) list(w http.ResponseWriter, r *http.Request, user accounts.User) {
	items, err := h.service.List(r.Context(), user)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	if items == nil {
		items = []transfers.Transfer{}
	}
	httpjson.Write(w, http.StatusOK, map[string]any{"items": items})
}

func (h *handler) get(w http.ResponseWriter, r *http.Request, user accounts.User) {
	t, err := h.service.Get(r.Context(), user, r.PathValue("id"))
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, t)
}

func (h *handler) createDownload(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var request struct {
		EntryIDs []string `json:"entryIds"`
	}
	if !httpjson.Read(w, r, httpjson.Limit, &request) {
		return
	}
	t, err := h.service.CreateDownload(r.Context(), user, request.EntryIDs)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusCreated, t)
}

// content sends a download. Once the response has begun, a failure cuts
// the connection so that the browser reports the download failed instead of
// keeping a truncated file.
func (h *handler) content(w http.ResponseWriter, r *http.Request, user accounts.User) {
	started, err := h.service.ServeDownload(w, r, user, r.PathValue("id"))
	if err == nil {
		return
	}
	if started {
		panic(http.ErrAbortHandler)
	}
	h.fail(w, r, err)
}

func (h *handler) pause(w http.ResponseWriter, r *http.Request, user accounts.User) {
	t, err := h.service.Pause(r.Context(), user, r.PathValue("id"))
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, t)
}

func (h *handler) cancel(w http.ResponseWriter, r *http.Request, user accounts.User) {
	t, err := h.service.Cancel(r.Context(), user, r.PathValue("id"))
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, t)
}

func (h *handler) remove(w http.ResponseWriter, r *http.Request, user accounts.User) {
	if err := h.service.Remove(r.Context(), user, r.PathValue("id")); err != nil {
		h.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *handler) clear(w http.ResponseWriter, r *http.Request, user accounts.User) {
	if err := h.service.ClearFinished(r.Context(), user); err != nil {
		h.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *handler) upload(w http.ResponseWriter, r *http.Request, _ accounts.User) {
	if r.Method == http.MethodHead {
		r = r.WithContext(context.WithValue(r.Context(), uploadReceiptKey{}, true))
	}
	h.uploads.ServeHTTP(w, r)
}

// statuses gives each failure code of transfers.FailureOf its HTTP status.
var statuses = map[string]int{
	"forbidden":            http.StatusForbidden,
	"not_found":            http.StatusNotFound,
	"name_conflict":        http.StatusConflict,
	"folder_blocked":       http.StatusConflict,
	"transfer_state":       http.StatusConflict,
	"canceled":             http.StatusGone,
	"interrupted":          http.StatusBadRequest,
	"validation_failed":    http.StatusUnprocessableEntity,
	"volume_unavailable":   http.StatusLocked,
	"too_many_uploads":     http.StatusTooManyRequests,
	"insufficient_storage": http.StatusInsufficientStorage,
}

func statusOf(failure *transfers.Failure) int {
	if status, ok := statuses[failure.Code]; ok {
		return status
	}
	return http.StatusInternalServerError
}

func (h *handler) fail(w http.ResponseWriter, r *http.Request, err error) {
	failure := transfers.FailureOf(err)
	status := statusOf(failure)
	if status == http.StatusInternalServerError {
		h.logger.ErrorContext(r.Context(), "transfer request failed", "path", r.URL.Path, "error", err)
	}
	httpjson.WriteError(w, status, failure.Code, failure.Message)
}
