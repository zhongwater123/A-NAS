package protocol

import (
	"net/http"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
)

// reportVenusEvents keeps a batch of the film page's events (#877). The page
// sends at most 60 KiB at once (web/src/videocut/app/track.ts); a body is
// taken up to the usual limit.
func (h *handler) reportVenusEvents(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var request struct {
		RequestKey string           `json:"requestKey"`
		Events     []app.VenusEvent `json:"events"`
	}
	if !httpjson.Read(w, r, httpjson.Limit, &request) {
		return
	}
	if err := h.store.ReportVenusEvents(r.Context(), user.ID, r.PathValue("projectID"), request.RequestKey, request.Events); err != nil {
		h.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
