package photosapi

import (
	"net/http"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/zhongwater123/A-NAS/internal/httpjson"
	"github.com/zhongwater123/A-NAS/internal/photos"
)

// NASVideoRequest identifies a specific entry as listed, never a path. The
// file service authorizes it and checks the revision again on each open.
type NASVideoRequest struct {
	EntryID    string    `json:"entryId"`
	Name       string    `json:"name"`
	Size       int64     `json:"size"`
	ModifiedAt time.Time `json:"modifiedAt"`
}

// DecodeNASVideo is shared with the authenticated file service boundary.
func DecodeNASVideo(r *http.Request) (NASVideoRequest, error) {
	var in NASVideoRequest
	if err := httpjson.Decode(nil, r, 4<<10, &in); err != nil {
		return NASVideoRequest{}, err
	}
	ext := strings.ToLower(filepath.Ext(in.Name))
	if in.EntryID == "" || utf8.RuneCountInString(in.EntryID) > 255 ||
		strings.ContainsAny(in.EntryID+in.Name, "/\\\x00") || utf8.RuneCountInString(in.Name) > 255 ||
		(ext != ".mp4" && ext != ".mov") || in.Size < 1 || in.Size > 4<<30 || in.ModifiedAt.IsZero() {
		return NASVideoRequest{}, httpjson.ErrInvalid
	}
	return in, nil
}

type nasVideoResponse struct {
	AssetID   string  `json:"assetId"`
	Duration  float64 `json:"duration"`
	Width     int     `json:"width"`
	Height    int     `json:"height"`
	Thumbnail []byte  `json:"thumbnail,omitempty"`
}

func (h *handler) referenceNASVideo(w http.ResponseWriter, r *http.Request) {
	p, _ := principalFrom(r)
	in, err := DecodeNASVideo(r)
	if err != nil {
		httpjson.WriteError(w, http.StatusBadRequest, "invalid_request", "invalid NAS video selection")
		return
	}
	asset, err := h.service.ReferenceNAS(r.Context(), p, photos.NASSource{
		OwnerID: p.UserID, EntryID: in.EntryID, Name: in.Name, Size: in.Size, ModifiedMS: in.ModifiedAt.UnixMilli(),
	})
	if err != nil {
		h.fail(w, r, err)
		return
	}
	if asset.Video == nil || asset.Video.Duration <= 0 || asset.Width < 1 || asset.Height < 1 {
		h.fail(w, r, photos.ErrUnsupportedType)
		return
	}
	// A poster is a convenience, never a reason to transfer the original.
	poster, _ := h.service.NASPoster(r.Context(), p, asset.ID)
	httpjson.Write(w, http.StatusOK, nasVideoResponse{AssetID: asset.ID, Duration: asset.Video.Duration, Width: asset.Width, Height: asset.Height, Thumbnail: poster})
}
