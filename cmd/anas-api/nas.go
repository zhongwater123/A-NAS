package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/filebroker/wire"
	"github.com/zhongwater123/A-NAS/internal/files"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/photosapi"
)

type nasFiles struct {
	accounts *accounts.Service
	files    *files.Service
}

// guard is behind the product session and CSRF checks. Only the member's
// original request can authorize a selection, never a callback from the
// photo service. Both services validate the same bounded request body.
func (n nasFiles) guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != photosapi.PathPrefix+"/nas-videos" {
			next.ServeHTTP(w, r)
			return
		}
		ctx := r.Context()
		current, err := n.accounts.ResolveSession(ctx, accounts.SessionToken(ctx))
		if err != nil || current.User.MustChangePassword {
			httpjson.WriteError(w, http.StatusUnauthorized, "authentication_required", "authentication is required")
			return
		}
		var buf bytes.Buffer
		req := r.WithContext(ctx)
		req.Body = io.NopCloser(io.TeeReader(r.Body, &buf))
		selected, err := photosapi.DecodeNASVideo(req)
		if err != nil {
			httpjson.WriteError(w, http.StatusBadRequest, "invalid_request", "invalid NAS video selection")
			return
		}
		entry := files.Entry{ID: selected.EntryID, Name: selected.Name, SizeBytes: selected.Size, ModifiedAt: selected.ModifiedAt}
		err = nasError(n.files.SelectVideo(ctx, current.User, entry))
		if errors.Is(err, photos.ErrOriginalUnavailable) {
			httpjson.WriteError(w, http.StatusServiceUnavailable, "original_unavailable", "the original on the NAS cannot be opened now; try again later")
			return
		}
		if err != nil {
			httpjson.WriteError(w, http.StatusNotFound, "not_found", "video not found")
			return
		}
		req.Body = io.NopCloser(&buf)
		next.ServeHTTP(w, req)
	})
}

// The File Broker needs a current session even for a background read.
// Like other background file work this uses only sessions the Product
// Service has already seen, and never sends the token to the photo service.
func (n nasFiles) open(ctx context.Context, source photos.NASSource) (*os.File, error) {
	for _, session := range n.accounts.RememberedSessions(ctx) {
		if session.User.ID == source.OwnerID {
			ctx = accounts.WithSessionToken(ctx, session.Token)
			video := files.Entry{ID: source.EntryID, Name: source.Name, SizeBytes: source.Size, ModifiedAt: time.UnixMilli(source.ModifiedMS)}
			file, err := n.files.OpenSelectedVideo(ctx, session.User, video)
			return file, nasError(err)
		}
	}
	return nil, fmt.Errorf("%w: its member has no session", photos.ErrOriginalUnavailable)
}

// nasError tells a video gone or no longer allowed (photos.ErrNotFound),
// which VideoCut drops from the work, from one that cannot be opened now,
// which it waits for.
func nasError(err error) error {
	var broker *wire.Error
	switch {
	case err == nil:
		return nil
	case errors.As(err, &broker) && broker.Code == wire.CodeUnauthenticated:
		// The session ended just now, not the member's access to the file.
	case errors.Is(err, files.ErrNotFound), errors.Is(err, files.ErrForbidden),
		errors.Is(err, fs.ErrNotExist), errors.Is(err, fs.ErrPermission):
		return photos.ErrNotFound
	}
	return fmt.Errorf("%w: %v", photos.ErrOriginalUnavailable, err)
}
