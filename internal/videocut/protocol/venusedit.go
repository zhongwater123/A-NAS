package protocol

import (
	"errors"
	"net/http"
	"strconv"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// Editing a Venus film on the cut page (#884): the slots' candidates, the
// project's videos, the edits, undo and redo. The sample's candidates and
// videos are the ones installed with it (#852 G7), and its edits
// sample_read_only (403).

// venusCandidates is listVideoCutCandidates.
func (h *handler) venusCandidates(w http.ResponseWriter, r *http.Request, user accounts.User) {
	id := r.PathValue("projectID")
	slot, err := strconv.Atoi(r.PathValue("slot"))
	if err != nil || slot < 1 {
		httpjson.WriteError(w, http.StatusNotFound, "not_found", "resource not found")
		return
	}
	query := r.URL.Query()
	var candidates domain.VenusCandidatesAnswer
	if tag := query.Get("tag"); tag != "" {
		candidates, err = h.store.VenusTagCandidates(r.Context(), user.ID, id, slot, tag)
	} else {
		candidates, err = h.store.VenusCandidates(r.Context(), user.ID, id, slot, query.Get("distinctAssets") == "true")
	}
	if err != nil {
		h.failEdit(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, candidates)
}

// venusTags is listVideoCutTags.
func (h *handler) venusTags(w http.ResponseWriter, r *http.Request, user accounts.User) {
	tags, err := h.store.VenusTags(r.Context(), user.ID, r.PathValue("projectID"))
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, tags)
}

type venusAssets struct {
	Items []domain.VenusAsset `json:"items"`
}

// venusProjectAssets is listVideoCutProjectAssets.
func (h *handler) venusProjectAssets(w http.ResponseWriter, r *http.Request, user accounts.User) {
	items, err := h.store.VenusProjectAssets(r.Context(), user.ID, r.PathValue("projectID"))
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, venusAssets{Items: items})
}

// editVenusTimeline is editVideoCutTimeline.
func (h *handler) editVenusTimeline(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var request struct {
		BaseRevision int               `json:"baseRevision"`
		Edit         *domain.VenusEdit `json:"edit"`
	}
	if !httpjson.Read(w, r, maxVenusBytes, &request) {
		return
	}
	if request.Edit == nil {
		h.fail(w, r, domain.ErrInvalid)
		return
	}
	timeline, err := h.store.EditVenusTimeline(r.Context(), user.ID, r.PathValue("projectID"), request.BaseRevision, *request.Edit)
	h.answerStep(w, r, timeline, err)
}

// undoVenusTimeline is undoVideoCutTimeline.
func (h *handler) undoVenusTimeline(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var request struct {
		BaseRevision int `json:"baseRevision"`
	}
	if !httpjson.Read(w, r, maxVenusBytes, &request) {
		return
	}
	timeline, err := h.store.UndoVenusTimeline(r.Context(), user.ID, r.PathValue("projectID"), request.BaseRevision)
	h.answerStep(w, r, timeline, err)
}

// redoVenusTimeline is redoVideoCutTimeline.
func (h *handler) redoVenusTimeline(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var request struct {
		BaseRevision int `json:"baseRevision"`
	}
	if !httpjson.Read(w, r, maxVenusBytes, &request) {
		return
	}
	timeline, err := h.store.RedoVenusTimeline(r.Context(), user.ID, r.PathValue("projectID"), request.BaseRevision)
	h.answerStep(w, r, timeline, err)
}

func (h *handler) answerStep(w http.ResponseWriter, r *http.Request, timeline domain.VenusTimelineAnswer, err error) {
	if err != nil {
		h.failEdit(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, timeline)
}

// failEdit answers the errors of editing, and the others as fail does.
func (h *handler) failEdit(w http.ResponseWriter, r *http.Request, err error) {
	var refusal *domain.VenusRefusal
	switch {
	case errors.As(err, &refusal):
		httpjson.WriteError(w, http.StatusUnprocessableEntity, "edit_refused", refusal.Reason)
	case errors.Is(err, domain.ErrTimelineConflict):
		httpjson.WriteError(w, http.StatusConflict, "timeline_conflict", "the timeline changed since: read it again")
	case errors.Is(err, domain.ErrNothingToUndo):
		httpjson.WriteError(w, http.StatusConflict, "nothing_to_undo", "there is no edit to undo")
	case errors.Is(err, domain.ErrNothingToRedo):
		httpjson.WriteError(w, http.StatusConflict, "nothing_to_redo", "there is no undone edit to redo")
	default:
		h.fail(w, r, err)
	}
}
