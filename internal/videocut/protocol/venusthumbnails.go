package protocol

import (
	"errors"
	"io"
	"mime"
	"net/http"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

func (h *handler) putVenusThumbnail(w http.ResponseWriter, r *http.Request, user accounts.User) {
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "image/jpeg" {
		h.fail(w, r, domain.ErrInvalid)
		return
	}
	image, err := io.ReadAll(http.MaxBytesReader(w, r.Body, app.MaxVenusThumbnailBytes))
	if err != nil {
		httpjson.WriteDecodeError(w, httpjson.BodyError(err), "validation_failed", "the request is not valid")
		return
	}
	if err := h.store.SaveVenusThumbnail(r.Context(), user.ID, r.PathValue("projectID"), r.PathValue("fileID"), image); err != nil {
		if errors.Is(err, app.ErrVenusThumbnailSpace) {
			httpjson.WriteError(w, http.StatusRequestEntityTooLarge, "storage_full", "there is no confirmed room for the thumbnail outside the volume's reserve")
			return
		}
		h.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *handler) venusThumbnail(w http.ResponseWriter, r *http.Request, user accounts.User) {
	image, cacheable, err := h.store.VenusPoster(r.Context(), user.ID, r.PathValue("projectID"), r.PathValue("fileID"))
	if err != nil {
		h.fail(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "image/jpeg")
	// The first saved thumbnail stays fixed for this file ID.
	if cacheable {
		w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	} else {
		w.Header().Set("Cache-Control", "private, no-store")
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_, _ = w.Write(image)
}
