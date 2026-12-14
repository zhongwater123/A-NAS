package photosapi

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"

	tusd "github.com/tus/tusd/v2/pkg/handler"

	"github.com/zhongwater123/A-NAS/internal/httpjson"
	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/tusupload"
)

// UploadsPath takes resumable uploads over tus 1.0 (ADR 0019), as the
// transfer center's /api/v1/uploads does, into the photo library.
const UploadsPath = PathPrefix + "/uploads"

// VenusProjectUploadMetadata is the tus metadata key that scopes a receipt to a work.
const VenusProjectUploadMetadata = "venusProject"

func (h *handler) uploadRoutes() {
	// The configuration is fixed here; tusd refuses only a malformed one.
	uploads, err := tusupload.New(tusupload.Config{
		Path: UploadsPath, Store: uploadStore{service: h.service, logger: h.logger},
		// The Product Service's socket proxy does not pass on the host and
		// scheme the browser used.
		RelativeLocation: true,
	})
	if err != nil {
		panic(err)
	}
	h.uploads = uploads
	h.mux.HandleFunc("POST "+UploadsPath, h.tus)
	h.mux.HandleFunc("HEAD "+UploadsPath+"/{uploadID}", h.tus)
	h.mux.HandleFunc("PATCH "+UploadsPath+"/{uploadID}", h.tus)
	h.mux.HandleFunc("DELETE "+UploadsPath+"/{uploadID}", h.tus)
	h.mux.HandleFunc("GET "+UploadsPath+"/{uploadID}", h.uploadStatus)
}

func (h *handler) tus(w http.ResponseWriter, r *http.Request) { h.uploads.ServeHTTP(w, r) }

func (h *handler) uploadStatus(w http.ResponseWriter, r *http.Request) {
	principal, _ := principalFrom(r)
	status, err := h.service.UploadStatus(r.Context(), principal, r.PathValue("uploadID"))
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, status)
}

type matchRequest struct {
	Files []photos.FileKey `json:"files"`
}

type assetMatch struct {
	// AssetID is the matching photo or video; absent when there is none.
	AssetID string `json:"assetId,omitempty"`
}

// matchAssets finds the files a browser is about to upload that the
// library already holds, by name, size and modification time.
func (h *handler) matchAssets(w http.ResponseWriter, r *http.Request) {
	principal, _ := principalFrom(r)
	var request matchRequest
	if !decodeJSON(w, r, &request) {
		return
	}
	matches, err := h.service.MatchAssets(r.Context(), principal, r.PathValue("libraryID"), request.Files)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	items := make([]assetMatch, len(matches))
	for i, id := range matches {
		items[i] = assetMatch{AssetID: id}
	}
	httpjson.Write(w, http.StatusOK, itemsResponse[assetMatch]{Items: items})
}

// uploadStore is tusd's data store for photos.Service. tusd keeps the
// request context, which carries the caller's Principal. The metadata a
// client sends:
//
//	filename      the original's name
//	libraryId     the library to add it to
//	directoryId   the virtual directory in it; empty for the library root
//	lastModified  the file's modification time in milliseconds
//	reuse         "true" returns a photo or video of the library with the
//	              same bytes instead of adding a duplicate
//	venusProject  scope of a Venus work's upload receipt
type uploadStore struct {
	service *photos.Service
	logger  *slog.Logger
}

func principalOf(ctx context.Context) (photos.Principal, bool) {
	principal, ok := ctx.Value(principalKey{}).(photos.Principal)
	return principal, ok && principal.UserID != ""
}

func (s uploadStore) NewUpload(ctx context.Context, info tusd.FileInfo) (tusd.Upload, error) {
	principal, ok := principalOf(ctx)
	if !ok {
		return nil, tusupload.Error(http.StatusUnauthorized, "authentication_required", "authentication is required")
	}
	if info.SizeIsDeferred || info.IsPartial || info.IsFinal {
		return nil, tusupload.Error(http.StatusBadRequest, "invalid_request", "uploads must declare their length")
	}
	meta := info.MetaData
	modified, _ := strconv.ParseInt(meta["lastModified"], 10, 64)
	id, err := s.service.BeginUpload(ctx, principal, photos.UploadRequest{
		LibraryID: meta["libraryId"], DirectoryID: meta["directoryId"], Name: meta["filename"],
		Size: info.Size, ModifiedMS: modified, Reuse: meta["reuse"] == "true", VenusProjectID: meta[VenusProjectUploadMetadata],
	})
	if err != nil {
		return nil, s.failure(ctx, err)
	}
	return &upload{store: s, principal: principal, id: id}, nil
}

func (s uploadStore) GetUpload(ctx context.Context, id string) (tusd.Upload, error) {
	principal, ok := principalOf(ctx)
	if !ok {
		return nil, tusd.ErrNotFound
	}
	if _, err := s.service.UploadStatus(ctx, principal, id); err != nil {
		return nil, s.lookupFailure(ctx, err)
	}
	return &upload{store: s, principal: principal, id: id}, nil
}

// lookupFailure answers a request about an upload that exists already: a
// lookup, a part, its end or its cancellation. Only one that is gone or not
// the caller's is not found, tusd's own 404: a client takes that to start
// this file over. The photo API's not_found would tell it the library or
// directory is gone, failing every upload bound there; and a fault reading
// the store answers as itself, so the client asks again.
func (s uploadStore) lookupFailure(ctx context.Context, err error) error {
	if errors.Is(err, photos.ErrNotFound) {
		return tusd.ErrNotFound
	}
	return s.failure(ctx, err)
}

func (s uploadStore) AsTerminatableUpload(value tusd.Upload) tusd.TerminatableUpload {
	return value.(*upload)
}

type upload struct {
	store     uploadStore
	principal photos.Principal
	id        string
}

// GetInfo reports an upload past receiving at its full length, so a
// client that missed the final response does not send it again.
func (u *upload) GetInfo(ctx context.Context) (tusd.FileInfo, error) {
	status, err := u.store.service.UploadStatus(ctx, u.principal, u.id)
	if err != nil {
		return tusd.FileInfo{}, u.store.lookupFailure(ctx, err)
	}
	return tusd.FileInfo{ID: u.id, Size: status.Size, Offset: status.Offset}, nil
}

func (u *upload) WriteChunk(ctx context.Context, offset int64, src io.Reader) (int64, error) {
	written, err := u.store.service.WriteUpload(ctx, u.principal, u.id, offset, src)
	if err != nil {
		return written, u.store.lookupFailure(ctx, err)
	}
	return written, nil
}

func (u *upload) GetReader(context.Context) (io.ReadCloser, error) {
	return nil, tusd.ErrNotImplemented
}

func (u *upload) FinishUpload(ctx context.Context) error {
	if err := u.store.service.FinishUpload(ctx, u.principal, u.id); err != nil {
		return u.store.lookupFailure(ctx, err)
	}
	return nil
}

func (u *upload) Terminate(ctx context.Context) error {
	if err := u.store.service.CancelUpload(ctx, u.principal, u.id); err != nil {
		return u.store.lookupFailure(ctx, err)
	}
	return nil
}

// failure answers a tus request in the photo API's error shape.
func (s uploadStore) failure(ctx context.Context, err error) error {
	status, code, message := describe(err)
	if status == http.StatusInternalServerError {
		s.logger.ErrorContext(ctx, "photo upload failed", "error", err)
	}
	return tusupload.Error(status, code, message)
}
