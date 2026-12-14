package photosapi

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"github.com/zhongwater123/A-NAS/internal/httpjson"
	"github.com/zhongwater123/A-NAS/internal/photos"
)

// SelectSpanPath picks a memory out of photos the caller names. The family
// service asks it with the reader's session for a baby's memory of a month
// of life (R7): it names the channel's photos, the photo service answers by
// its Policy for that reader. Like LookupPath it lies outside PathPrefix, so
// browsers never reach it.
const SelectSpanPath = "/internal/photos/memories/select"

// SelectSpanResponse is the memory picked, null when there is none.
type SelectSpanResponse struct {
	Memory *photos.SpanPicks `json:"memory"`
}

func (h *handler) selectSpan(w http.ResponseWriter, r *http.Request) {
	principal, _ := principalFrom(r)
	var request photos.SpanRequest
	if !decodeJSON(w, r, &request) {
		return
	}
	picked, err := h.service.SelectSpan(r.Context(), principal, request)
	if errors.Is(err, photos.ErrTooManyIDs) || errors.Is(err, photos.ErrInvalidSpan) {
		httpjson.WriteError(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, SelectSpanResponse{Memory: picked})
}

// DecodeSelectSpan reads a SelectSpanPath response.
func DecodeSelectSpan(body io.Reader) (*photos.SpanPicks, error) {
	var document SelectSpanResponse
	if err := json.NewDecoder(io.LimitReader(body, 1<<20)).Decode(&document); err != nil {
		return nil, err
	}
	return document.Memory, nil
}
