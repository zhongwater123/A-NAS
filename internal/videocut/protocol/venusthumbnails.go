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
		if errors.Is(httpjson.BodyError(err), httpjson.ErrTooLarge) {
			httpjson.WriteError(w, http.StatusRequestEntityTooLarge, "body_too_large", "thumbnail exceeds 128 KiB")
			return
		}
		h.fail(w, r, domain.ErrInvalid)
		return
	}
	if err := h.store.SaveVenusThumbnail(r.Context(), user.ID, r.PathValue("projectID"), r.PathValue("fileID"), image); err != nil {
		h.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *handler) venusThumbnail(w http.ResponseWriter, r *http.Request, user accounts.User) {
	image, err := h.store.VenusThumbnail(r.Context(), user.ID, r.PathValue("projectID"), r.PathValue("fileID"))
	if err != nil {
		h.fail(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_, _ = w.Write(image)
}
