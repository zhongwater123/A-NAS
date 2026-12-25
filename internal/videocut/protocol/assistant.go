package protocol

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

// VideoCut's assistant socket (docs/architecture/videocut-planning-session.md):
// bound only into each member's planning instance, where the VideoCut MCP
// server reaches it, and reached outside the sandboxes by root's planner,
// which claims and reports the rounds. The VideoCut service knows the member
// from the peer's UID, or the account root names, and puts them in the
// request's context (accounts.WithUser); every call answers only for that
// member's jobs.

// AssistantPrefix is where the assistant socket's API lives.
const AssistantPrefix = "/v1"

// Limits on the assistant socket: the member's terminal in the sandbox runs
// as the same UID, so the socket bounds what it may send.
const (
	maxAssistantBytes = 80 << 10
	assistantRate     = 5
	assistantBurst    = 20
)

type assistantHandler struct {
	store  *app.Store
	logger *slog.Logger
	mux    *http.ServeMux
	limits *ownerLimits
}

// Assistant returns the assistant socket's API.
func Assistant(store *app.Store, logger *slog.Logger) http.Handler {
	if logger == nil {
		logger = slog.Default()
	}
	h := &assistantHandler{store: store, logger: logger, mux: http.NewServeMux(), limits: newOwnerLimits(assistantRate, assistantBurst)}
	routes := map[string]func(http.ResponseWriter, *http.Request, string){
		"POST /rounds/claim":             h.claim,
		"POST /rounds/{roundID}/started": h.started,
		"POST /rounds/{roundID}/abandon": h.abandon,
		"POST /rounds/{roundID}/end":     h.end,
		"POST /tools/brief":              h.tool(app.StepOutline, false),
		"POST /tools/outline":            h.tool(app.StepOutline, true),
		"POST /tools/shots-brief":        h.tool(app.StepShots, false),
		"POST /tools/shots":              h.tool(app.StepShots, true),
		// Picking a Venus film's shots by their pictures
		// (docs/specs/venus-pick-by-pictures.md): root's planner asks what to
		// put to the model, takes the sheets and hands the answers back.
		"POST /pictures/next":   h.nextPictures,
		"POST /pictures/sheet":  h.pictureSheet,
		"POST /pictures/answer": h.answerPictures,
		// The film itself, which the member's VNAS picks and hands back by
		// the tool videocut_submit_film.
		"POST /tools/film": h.film,
		// The film page's assistant (#887 12e, docs/architecture/venus-assistant.md
		// 决策 2): the table of its tools, and a call of one of them, which
		// carries the round's token.
		"GET /cut-tools":         h.cutTools,
		"POST /cut-tools/{name}": h.cutTool,
	}
	for pattern, serve := range routes {
		h.mux.HandleFunc(prefixed(pattern), h.withMember(serve))
	}
	h.mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		httpjson.WriteError(w, http.StatusNotFound, "not_found", "resource not found")
	})
	return h
}

// prefixed puts a "METHOD /path" pattern under AssistantPrefix.
func prefixed(pattern string) string {
	for i := range len(pattern) {
		if pattern[i] == ' ' {
			return pattern[:i+1] + AssistantPrefix + pattern[i+1:]
		}
	}
	return AssistantPrefix + pattern
}

func (h *assistantHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) { h.mux.ServeHTTP(w, r) }

func (h *assistantHandler) withMember(next func(http.ResponseWriter, *http.Request, string)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		user, ok := accounts.UserFrom(r.Context())
		if !ok || user.ID == "" {
			httpjson.WriteError(w, http.StatusUnauthorized, "authentication_required", "authentication is required")
			return
		}
		if !h.limits.allow(user.ID) {
			httpjson.WriteError(w, http.StatusTooManyRequests, "rate_limited", "too many requests")
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, maxAssistantBytes)
		next(w, r, user.ID)
	}
}

func (h *assistantHandler) fail(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, domain.ErrNotFound):
		httpjson.WriteError(w, http.StatusNotFound, "not_found", "resource not found")
	case errors.Is(err, domain.ErrNoPlanWanted):
		httpjson.WriteError(w, http.StatusConflict, "no_plan_wanted", "no job waits for planning")
	case errors.Is(err, domain.ErrRoundOver):
		httpjson.WriteError(w, http.StatusConflict, "round_over", "this round is over")
	case errors.Is(err, domain.ErrInvalid):
		httpjson.WriteError(w, http.StatusBadRequest, "validation_failed", "the request is not valid")
	case errors.Is(err, domain.ErrAssistantUnavailable):
		httpjson.WriteError(w, http.StatusServiceUnavailable, "assistant_unavailable", "the film page's assistant is not available")
	case errors.Is(err, domain.ErrMediaUnavailable):
		h.logger.WarnContext(r.Context(), "media worker unavailable", "error", err)
		httpjson.WriteError(w, http.StatusServiceUnavailable, "media_unavailable", "the media worker is not available")
	case errors.Is(err, domain.ErrPhotosUnavailable):
		h.logger.WarnContext(r.Context(), "photo library unavailable", "error", err)
		httpjson.WriteError(w, http.StatusServiceUnavailable, "photos_unavailable", "the photo library is not available")
	default:
		httpjson.WriteInternal(w, r, h.logger, err)
	}
}

func (h *assistantHandler) claim(w http.ResponseWriter, r *http.Request, owner string) {
	claim, err := h.store.ClaimRound(r.Context(), owner)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, claim)
}

type startedRequest struct {
	RunRef string `json:"runRef"`
}

func (h *assistantHandler) started(w http.ResponseWriter, r *http.Request, owner string) {
	var request startedRequest
	if !httpjson.Read(w, r, maxAssistantBytes, &request) {
		return
	}
	if err := h.store.StartRound(r.Context(), owner, r.PathValue("roundID"), request.RunRef); err != nil {
		h.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// outcomeRequest is how a round stopped: in the planner's words (Outcome),
// whether it never started for something it could not reach or for an error
// (Failure, "unreachable" or "error"), and how a conversation that started
// ended (Result, "complete" or what stopped it).
type outcomeRequest struct {
	Outcome string `json:"outcome"`
	Failure string `json:"failure"`
	Result  string `json:"result"`
}

func (h *assistantHandler) abandon(w http.ResponseWriter, r *http.Request, owner string) {
	var request outcomeRequest
	if !httpjson.Read(w, r, maxAssistantBytes, &request) {
		return
	}
	if err := h.store.AbandonRound(r.Context(), owner, r.PathValue("roundID"), request.Outcome, request.Failure); err != nil {
		h.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *assistantHandler) end(w http.ResponseWriter, r *http.Request, owner string) {
	var request outcomeRequest
	if !httpjson.Read(w, r, maxAssistantBytes, &request) {
		return
	}
	if err := h.store.EndRound(r.Context(), owner, r.PathValue("roundID"), request.Outcome, request.Result); err != nil {
		h.fail(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// cutToolsAnswer is the table of the film page's tools as the MCP server
// lists them.
type cutToolsAnswer struct {
	Version string        `json:"version"`
	Tools   []cutToolList `json:"tools"`
}

type cutToolList struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	InputSchema json.RawMessage `json:"inputSchema"`
	ReadOnly    bool            `json:"readOnly"`
}

func (h *assistantHandler) cutTools(w http.ResponseWriter, r *http.Request, _ string) {
	table, err := h.store.AssistantToolTable()
	if err != nil {
		h.fail(w, r, err)
		return
	}
	answer := cutToolsAnswer{Version: table.Version, Tools: make([]cutToolList, 0, len(table.Tools))}
	for _, tool := range table.Tools {
		answer.Tools = append(answer.Tools, cutToolList{Name: tool.Name, Description: tool.Description, InputSchema: tool.InputSchema, ReadOnly: tool.ReadOnly})
	}
	httpjson.Write(w, http.StatusOK, answer)
}

// cutTool runs a call of the film page's tool name with the arguments the
// model wrote, the request's body. Whatever the model wrote is answered
// with a result (决策 2, 10); an error is VideoCut's own failure.
func (h *assistantHandler) cutTool(w http.ResponseWriter, r *http.Request, owner string) {
	arguments, err := io.ReadAll(r.Body)
	if err != nil {
		httpjson.WriteError(w, http.StatusRequestEntityTooLarge, "too_large", "the request is too large")
		return
	}
	result, err := h.store.CallAssistantTool(r.Context(), owner, r.PathValue("name"), arguments)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, result)
}

type toolRequest struct {
	JobID        string          `json:"jobId"`
	AttemptToken string          `json:"attemptToken"`
	Answer       json.RawMessage `json:"answer,omitempty"`
}

// tool serves a videocut tool: a step's brief, or a submission of it.
func (h *assistantHandler) tool(step string, submit bool) func(http.ResponseWriter, *http.Request, string) {
	return func(w http.ResponseWriter, r *http.Request, owner string) {
		var request toolRequest
		if !httpjson.Read(w, r, maxAssistantBytes, &request) {
			return
		}
		var answer any
		var err error
		if submit {
			answer, err = h.store.Submit(r.Context(), owner, request.JobID, request.AttemptToken, step, request.Answer)
		} else {
			answer, err = h.store.Brief(r.Context(), owner, request.JobID, request.AttemptToken, step)
		}
		if err != nil {
			h.fail(w, r, err)
			return
		}
		httpjson.Write(w, http.StatusOK, answer)
	}
}

// film takes the film the model of a round picked by the pictures.
func (h *assistantHandler) film(w http.ResponseWriter, r *http.Request, owner string) {
	var request toolRequest
	if !httpjson.Read(w, r, maxAssistantBytes, &request) {
		return
	}
	said, err := h.store.SubmitFilm(r.Context(), owner, request.JobID, request.AttemptToken, request.Answer)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, said)
}

// picturesRequest is the planner's call about a round's pictures: the round,
// and what each of the three needs besides.
type picturesRequest struct {
	JobID        string `json:"jobId"`
	AttemptToken string `json:"attemptToken"`
}

func (h *assistantHandler) nextPictures(w http.ResponseWriter, r *http.Request, owner string) {
	var request struct {
		picturesRequest
		Model string `json:"model"`
	}
	if !httpjson.Read(w, r, maxAssistantBytes, &request) {
		return
	}
	next, err := h.store.NextPictures(r.Context(), owner, request.JobID, request.AttemptToken, request.Model)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, next)
}

func (h *assistantHandler) pictureSheet(w http.ResponseWriter, r *http.Request, owner string) {
	var request struct {
		picturesRequest
		Key   string `json:"key"`
		Sheet int    `json:"sheet"`
	}
	if !httpjson.Read(w, r, maxAssistantBytes, &request) {
		return
	}
	sheet, err := h.store.PictureSheet(r.Context(), owner, request.JobID, request.AttemptToken, request.Key, request.Sheet)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "image/jpeg")
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	_, _ = w.Write(sheet)
}

func (h *assistantHandler) answerPictures(w http.ResponseWriter, r *http.Request, owner string) {
	var request struct {
		picturesRequest
		Key    string          `json:"key"`
		Model  string          `json:"model"`
		Answer json.RawMessage `json:"answer"`
	}
	if !httpjson.Read(w, r, maxAssistantBytes, &request) {
		return
	}
	said, err := h.store.AnswerPictures(r.Context(), owner, request.JobID, request.AttemptToken, request.Key, request.Model, request.Answer)
	if err != nil {
		h.fail(w, r, err)
		return
	}
	httpjson.Write(w, http.StatusOK, said)
}
