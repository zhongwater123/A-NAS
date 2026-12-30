package transfersapi

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"

	tusd "github.com/tus/tusd/v2/pkg/handler"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/transfers"
	"github.com/zhongwater123/A-NAS/internal/tusupload"
)

// uploadStore is tusd's data store for transfers.Service. tusd keeps the
// request context's values, so every call runs as the signed-in user with
// the session token the File Broker checks. The metadata a client sends:
//
//	filename      the file's name
//	spaceId       the space to upload to
//	parentId      the folder in it; empty for the space root
//	relativePath  folders to create below it, "/"-separated (folder uploads)
//	conflict      ask (default), rename or replace; see files.ConflictPolicy
//	lastModified  the file's modification time in milliseconds
//	batch         groups the uploads one action started
type uploadStore struct {
	service *transfers.Service
	logger  *slog.Logger
}

func (s uploadStore) NewUpload(ctx context.Context, info tusd.FileInfo) (tusd.Upload, error) {
	user, ok := userOf(ctx)
	if !ok {
		return nil, uploadError(http.StatusUnauthorized, "authentication_required", "authentication is required")
	}
	if info.SizeIsDeferred || info.IsPartial || info.IsFinal {
		return nil, uploadError(http.StatusBadRequest, "invalid_request", "uploads must declare their length")
	}
	meta := info.MetaData
	conflict := files.ConflictPolicy(meta["conflict"])
	if conflict == "" {
		conflict = files.ConflictAsk
	}
	var directories []string
	if relative := strings.Trim(meta["relativePath"], "/"); relative != "" {
		directories = strings.Split(relative, "/")
	}
	lastModified, _ := strconv.ParseInt(meta["lastModified"], 10, 64)
	t, err := s.service.BeginUpload(ctx, user, transfers.UploadRequest{
		SpaceID: meta["spaceId"], ParentID: meta["parentId"], Directories: directories,
		Name: meta["filename"], Size: info.Size, Conflict: conflict,
		Batch: meta["batch"], RelativePath: strings.Join(directories, "/"), LastModified: lastModified,
	})
	if err != nil {
		return nil, s.failure(ctx, err)
	}
	return &upload{store: s, user: user, id: t.ID, initialEmpty: info.Size == 0}, nil
}

func (s uploadStore) GetUpload(ctx context.Context, id string) (tusd.Upload, error) {
	user, ok := userOf(ctx)
	if !ok {
		return nil, tusd.ErrNotFound
	}
	if _, err := s.service.UploadStatus(ctx, user, id); err != nil {
		return nil, s.uploadStatusFailure(ctx, err)
	}
	return &upload{store: s, user: user, id: id}, nil
}

func (s uploadStore) AsTerminatableUpload(value tusd.Upload) tusd.TerminatableUpload {
	return value.(*upload)
}

type upload struct {
	store        uploadStore
	user         accounts.User
	id           string
	initialEmpty bool // only on the NewUpload handle, never a known-ID lookup
}

// GetInfo reports a completed upload at its full length, so a client that
// missed the final response does not send it again.
func (u *upload) GetInfo(ctx context.Context) (tusd.FileInfo, error) {
	t, err := u.store.service.UploadStatus(ctx, u.user, u.id)
	if err != nil {
		return tusd.FileInfo{}, u.store.uploadStatusFailure(ctx, err)
	}
	offset := t.TransferredBytes
	switch t.State {
	case transfers.StateCompleted:
		offset = t.TotalBytes
	case transfers.StateFailed, transfers.StateCanceled:
		// Only discard the upload URL when no final save could have happened.
		if t.State == transfers.StateFailed && t.Error != nil && (t.Error.Code == "service_restarted" || t.Error.Code == "expired") {
			status := tusupload.Error(http.StatusNotFound, "upload_lost", "the upload must start again")
			status.HTTPResponse.Header["Upload-Receipt-State"] = "lost"
			return tusd.FileInfo{}, status
		}
		// A HEAD response has no body. Keep this distinct from genuine 404
		// (which tus-js-client may use to create another upload).
		status := tusupload.Error(http.StatusLocked, "upload_receipt_terminal", "the upload has a terminal receipt")
		state := string(t.State)
		if t.Error != nil && t.Error.Code == "upload_result_unknown" {
			state = "unknown"
		}
		status.HTTPResponse.Header["Upload-Receipt-State"] = state
		return tusd.FileInfo{}, status
	}
	return tusd.FileInfo{ID: u.id, Size: t.TotalBytes, Offset: offset}, nil
}

func (u *upload) WriteChunk(ctx context.Context, offset int64, src io.Reader) (int64, error) {
	written, err := u.store.service.WriteUpload(ctx, u.user, u.id, offset, src)
	if err != nil {
		return written, u.store.failure(ctx, err)
	}
	return written, nil
}

func (u *upload) GetReader(context.Context) (io.ReadCloser, error) {
	return nil, tusd.ErrNotImplemented
}

func (u *upload) FinishUpload(ctx context.Context) error {
	if _, err := u.store.service.FinishUpload(ctx, u.user, u.id); err != nil {
		if u.initialEmpty && (errors.Is(err, transfers.ErrUploadReceiptPending) || errors.Is(err, files.ErrUploadUnsettled)) {
			// The initial POST may have saved a zero-byte file without returning its URL.
			// A browser retries 423 and would send a second creation request.
			failure := transfers.FailureOf(err)
			return uploadError(http.StatusUnprocessableEntity, failure.Code, failure.Message)
		}
		return u.store.failure(ctx, err)
	}
	return nil
}

func (u *upload) Terminate(ctx context.Context) error {
	t, err := u.store.service.Cancel(ctx, u.user, u.id)
	if err != nil {
		return u.store.uploadStatusFailure(ctx, err)
	}
	if t.State != transfers.StateCanceled {
		return tusupload.Error(http.StatusLocked, "upload_receipt_terminal", "the upload already ended")
	}
	return nil
}

// uploadStatusFailure keeps a genuine missing upload distinct from an
// unavailable receipt. tus-js-client retries a 423 as the same upload
// even when a creation endpoint was set on the initial request.
func (s uploadStore) uploadStatusFailure(ctx context.Context, err error) error {
	if errors.Is(err, transfers.ErrNotFound) {
		return tusd.ErrNotFound
	}
	if ctx.Err() == nil && !errors.Is(err, transfers.ErrUploadReceiptPending) {
		s.logger.ErrorContext(ctx, "read upload status", "error", err)
	}
	return s.failure(ctx, transfers.ErrUploadReceiptPending)
}

// failure answers in the product API's JSON error shape, which clients
// read the same way on every endpoint.
func (s uploadStore) failure(ctx context.Context, err error) error {
	described := transfers.FailureOf(err)
	status := statusOf(described)
	if status == http.StatusInternalServerError {
		s.logger.ErrorContext(ctx, "upload failed", "error", err)
	}
	return uploadError(status, described.Code, described.Message)
}

func uploadError(status int, code, message string) tusd.Error {
	return tusupload.Error(status, code, message)
}
