package protocol

import (
	"net/http"
	"strings"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/apiroute"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// The film page's assistant (#887, docs/architecture/venus-assistant.md).
// The page's three operations are the contract's; the rounds' two are
// anas-api's alone (决策 2), on VideoCut's own socket under InternalPrefix,
// which the Product Service never forwards: they are not among Endpoints.

// InternalPrefix is where the operations only anas-api calls live.
const InternalPrefix = "/internal/v1/videocut"

// AssistantUnavailable is the code of a sentence the assistant's model cannot
// answer now (503): the contract's ProductError code, no enum of its own.
const AssistantUnavailable = "assistant_unavailable"

// maxAssistantRequest bounds a sentence's request: 500 characters of text.
const maxAssistantRequest = 16 << 10

// internalRoutes are the rounds' operations, under InternalPrefix.
func (h *handler) internalRoutes() map[string]route {
	return map[string]route{
		"POST /assistant/rounds":       h.registerRound,
		"POST /assistant/rounds/end":   h.endRound,
		"POST /assistant/rounds/reply": h.roundReply,
		// The film page's openings' conversations (决策 9).
		"POST /assistant/conversations":        h.keepConversation,
		"POST /assistant/conversations/list":   h.listConversations,
		"POST /assistant/conversations/forget": h.forgetConversation,
		"POST /assistant/conversations/left":   h.leftConversation,
	}
}

// leftConversation is anas-api's note that the page left an opening whose
// conversation it could not remove then (ForgetConversationRequest's form).
func (h *handler) leftConversation(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var request ForgetConversationRequest
	if !httpjson.Read(w, r, maxAssistantRequest, &request) {
		return
	}
	if err := h.store.LeaveAssistantConversation(r.Context(), user.ID, request.StoredSessionID); err != nil {
		h.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// KeepConversationRequest is anas-api's note of an opening's conversation:
// begun, or used again.
type KeepConversationRequest struct {
	ProjectID       string `json:"projectId"`
	ConversationID  string `json:"conversationId"`
	StoredSessionID string `json:"storedSessionId"`
}

func (h *handler) keepConversation(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var request KeepConversationRequest
	if !httpjson.Read(w, r, maxAssistantRequest, &request) {
		return
	}
	if err := h.store.KeepAssistantConversation(r.Context(), user.ID, request.ProjectID, request.ConversationID, request.StoredSessionID); err != nil {
		h.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// ConversationList is the member's openings' conversations, the least
// recently used first.
type ConversationList struct {
	Items []app.AssistantConversation `json:"items"`
}

func (h *handler) listConversations(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var request struct{}
	if !httpjson.Read(w, r, maxAssistantRequest, &request) {
		return
	}
	items, err := h.store.AssistantConversations(r.Context(), user.ID)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, ConversationList{Items: items})
}

// ForgetConversationRequest is anas-api's note that it removed an opening's
// conversation from the instance.
type ForgetConversationRequest struct {
	StoredSessionID string `json:"storedSessionId"`
}

func (h *handler) forgetConversation(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var request ForgetConversationRequest
	if !httpjson.Read(w, r, maxAssistantRequest, &request) {
		return
	}
	if err := h.store.ForgetAssistantConversation(r.Context(), user.ID, request.StoredSessionID); err != nil {
		h.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *handler) assistantStatus(w http.ResponseWriter, r *http.Request, _ accounts.User) {
	httpjson.Write(w, http.StatusOK, h.store.AssistantStatus(r.Context()))
}

// askRequest is the page's sentence; Conversation names the opening of the
// film page it was said in, which anas-api keeps a conversation for
// (AskAssistant), VideoCut none.
type askRequest struct {
	Text           string `json:"text"`
	Slot           *int   `json:"slot,omitempty"`
	Conversation   string `json:"conversationId,omitempty"`
	DistinctAssets bool   `json:"distinctAssets,omitempty"`
}

func (h *handler) askAssistant(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var request askRequest
	if !httpjson.Read(w, r, maxAssistantRequest, &request) {
		return
	}
	answer := h.store.AskAssistant
	if request.DistinctAssets {
		answer = h.store.SearchVenusCandidates
	}
	reply, err := answer(r.Context(), user.ID, r.PathValue("projectID"), request.Text, request.Slot)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, reply)
}

func (h *handler) rateAssistantReply(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var rating domain.AssistantRating
	if !httpjson.Read(w, r, maxAssistantRequest, &rating) {
		return
	}
	if err := h.store.RateAssistantReply(r.Context(), user.ID, r.PathValue("projectID"), r.PathValue("messageID"), rating); err != nil {
		h.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// leaveAssistant is the page leaving the film page: VideoCut holds no
// conversation of the assistant's (anas-api does, LeaveAssistant), so there
// is nothing to do once the name is checked. A project that is gone answers
// the same: the conversation was the member's, not the project's.
func (h *handler) leaveAssistant(w http.ResponseWriter, r *http.Request, _ accounts.User) {
	if !conversationPattern.MatchString(r.PathValue("conversationID")) {
		httpjson.WriteError(w, http.StatusBadRequest, "validation_failed", "the request is not valid")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// warmAssistant is the film page being shown, once a minute, or about to ask:
// anas-api connects to the member's model (WarmAssistant), and VideoCut keeps
// the page's search ready. Answered at once and, as leaveAssistant, for a
// project that is gone too.
func (h *handler) warmAssistant(w http.ResponseWriter, r *http.Request, user accounts.User) {
	if !conversationPattern.MatchString(r.PathValue("conversationID")) {
		httpjson.WriteError(w, http.StatusBadRequest, "validation_failed", "the request is not valid")
		return
	}
	h.store.KeepSearchWarm(r.Context(), user.ID, r.PathValue("projectID"))
	w.WriteHeader(http.StatusNoContent)
}

// RegisterRoundRequest is anas-api's request to register a round
// (domain/testdata/assistant/register-round.json): the page's project, text
// and slot, and the versions it runs the model with.
type RegisterRoundRequest struct {
	ProjectID string            `json:"projectId"`
	Text      string            `json:"text"`
	Slot      *int              `json:"slot,omitempty"`
	Versions  map[string]string `json:"versions,omitempty"`
}

func (h *handler) registerRound(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var request RegisterRoundRequest
	if !httpjson.Read(w, r, maxAssistantRequest, &request) {
		return
	}
	round, err := h.store.RegisterRound(r.Context(), user.ID, request.ProjectID, request.Text, request.Slot, request.Versions)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusCreated, round)
}

// EndRoundRequest is anas-api's request to end a round
// (domain/testdata/assistant/end-round.json): finished once the model ended
// its turn, or unavailable with the reason it could not be used; with when
// it reached the member's instance and handed it the prompt (T1, T2).
type EndRoundRequest struct {
	Token   string                   `json:"token"`
	Outcome string                   `json:"outcome"`
	Reason  string                   `json:"reason,omitempty"`
	Timings app.AssistantClientTimes `json:"timings,omitzero"`
}

// RoundReplyRequest is anas-api's request for a round as it stands
// (domain/testdata/assistant/round-reply.json), after each tool call.
type RoundReplyRequest struct {
	Token string `json:"token"`
}

func (h *handler) roundReply(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var request RoundReplyRequest
	if !httpjson.Read(w, r, maxAssistantRequest, &request) {
		return
	}
	state, err := h.store.AssistantRoundReply(r.Context(), user.ID, request.Token)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, state)
}

func (h *handler) endRound(w http.ResponseWriter, r *http.Request, user accounts.User) {
	var request EndRoundRequest
	if !httpjson.Read(w, r, maxAssistantRequest, &request) {
		return
	}
	if request.Outcome != "finished" && request.Outcome != "unavailable" {
		httpjson.WriteError(w, http.StatusBadRequest, "validation_failed", "the request is not valid")
		return
	}
	ended, err := h.store.EndAssistantRound(r.Context(), user.ID, request.Token, request.Outcome == "finished", request.Reason, request.Timings)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, ended)
}

// serveInternal registers the internal operations on mux's own ServeMux,
// where they are no operation of Endpoints.
func (h *handler) serveInternal(mux *apiroute.Mux) {
	for pattern, serve := range h.internalRoutes() {
		method, path, _ := strings.Cut(pattern, " ")
		mux.ServeMux.HandleFunc(method+" "+InternalPrefix+path, h.withUser(serve))
	}
	mux.ServeMux.HandleFunc(InternalPrefix+"/", func(w http.ResponseWriter, _ *http.Request) {
		httpjson.WriteError(w, http.StatusNotFound, "not_found", "resource not found")
	})
}
