// Package cloakapi serves the cloak (docs/architecture/cloak.md) to the
// member's assistant and to the web.
//
// The assistant's tools reach it on the Product Service's companion socket,
// which knows the member by the caller's UID: the read-only ones answer at
// once, and those that change something run only what the member approved on
// a confirmation card, which the assistant API raises through this package
// (assistantapi.Cloak). The web sets and checks the member's own mailbox
// and fills in profiles here: neither the password nor what a profile holds
// passes through the assistant, whose model is in the cloud. It also shows
// where the member's cloak stands.
package cloakapi

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strings"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/apiroute"
	"github.com/zhongwater123/A-NAS/internal/assistantapi"
	"github.com/zhongwater123/A-NAS/internal/cloak"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
)

// MailboxPath is the member's own mailbox for the cloak's letters.
const MailboxPath = "/api/v1/cloak/mailbox"

// toolPrefix is how Hermes names the tools of the A-NAS MCP server.
const toolPrefix = "mcp__anas__"

// API serves service; a nil service answers cloak_unavailable on the web and
// is never given to the assistant API.
type API struct {
	service *cloak.Service
	logger  *slog.Logger
}

func New(service *cloak.Service, logger *slog.Logger) *API {
	if logger == nil {
		logger = slog.Default()
	}
	return &API{service: service, logger: logger}
}

// Routes are the web's.
func (a *API) Routes() []apiroute.Route {
	return []apiroute.Route{
		{Method: http.MethodGet, Pattern: MailboxPath, Posture: apiroute.Session, Handler: a.ready(a.mailbox)},
		{Method: http.MethodPut, Pattern: MailboxPath, Posture: apiroute.Mutation, Handler: a.ready(a.setMailbox)},
		{Method: http.MethodDelete, Pattern: MailboxPath, Posture: apiroute.Mutation, Handler: a.ready(a.deleteMailbox)},
		{Method: http.MethodPost, Pattern: MailboxCheckPath, Posture: apiroute.Mutation, Handler: a.ready(a.checkMailbox)},
		{Method: http.MethodGet, Pattern: StatusPath, Posture: apiroute.Session, Handler: a.ready(a.status)},
		{Method: http.MethodGet, Pattern: NoticesPath, Posture: apiroute.Session, Handler: a.ready(a.notices)},
		{Method: http.MethodPost, Pattern: NoticesSeenPath, Posture: apiroute.Mutation, Handler: a.ready(a.markNoticesSeen)},
		{Method: http.MethodPut, Pattern: ProfilePath, Posture: apiroute.Mutation, Handler: a.ready(a.saveProfile)},
		{Method: http.MethodPost, Pattern: ProfileConsentPath, Posture: apiroute.Mutation, Handler: a.ready(a.profileConsent)},
		{Method: http.MethodGet, Pattern: ProfileItemPath, Posture: apiroute.Session, Handler: a.ready(a.profile)},
		{Method: http.MethodPost, Pattern: DonePath, Posture: apiroute.Mutation, Handler: a.ready(a.markDone)},
		{Method: http.MethodGet, Pattern: MailPath, Posture: apiroute.Session, Handler: a.ready(a.mail)},
		{Method: http.MethodGet, Pattern: MailItemPath, Posture: apiroute.Session, Handler: a.ready(a.mailItem)},
		{Method: http.MethodGet, Pattern: ExportPath, Posture: apiroute.Session, Handler: a.ready(a.export)},
	}
}

func (a *API) ready(next apiroute.Handler) apiroute.Handler {
	return func(w http.ResponseWriter, r *http.Request, session accounts.Session) {
		if a.service == nil {
			httpjson.WriteError(w, http.StatusServiceUnavailable, "cloak_unavailable", "the cloak is not turned on")
			return
		}
		next(w, r, session)
	}
}

func (a *API) mailbox(w http.ResponseWriter, _ *http.Request, session accounts.Session) {
	view, err := a.service.MailboxOf(session.User.Username)
	if err != nil {
		a.writeError(w, err)
		return
	}
	httpjson.Write(w, http.StatusOK, view)
}

// mailboxFields is what the member writes; an empty password keeps the one
// kept already.
type mailboxFields struct {
	Address           string `json:"address"`
	DisplayName       string `json:"displayName"`
	Username          string `json:"username"`
	Password          string `json:"password"`
	SMTPHost          string `json:"smtpHost"`
	SMTPPort          int    `json:"smtpPort"`
	SMTPSecurity      string `json:"smtpSecurity"`
	IMAPHost          string `json:"imapHost"`
	IMAPPort          int    `json:"imapPort"`
	TrustedAuthServID string `json:"trustedAuthServId"`
}

func (a *API) setMailbox(w http.ResponseWriter, r *http.Request, session accounts.Session) {
	var fields mailboxFields
	if !httpjson.Read(w, r, 8<<10, &fields) {
		return
	}
	view, err := a.service.SetMailbox(session.User.Username, cloak.Mailbox{Address: strings.TrimSpace(fields.Address),
		DisplayName: strings.TrimSpace(fields.DisplayName), Username: strings.TrimSpace(fields.Username), Password: fields.Password,
		SMTPHost: strings.TrimSpace(fields.SMTPHost), SMTPPort: fields.SMTPPort, SMTPSecurity: fields.SMTPSecurity,
		IMAPHost: strings.TrimSpace(fields.IMAPHost), IMAPPort: fields.IMAPPort, TrustedAuthServID: strings.TrimSpace(fields.TrustedAuthServID)})
	if err != nil {
		a.writeError(w, err)
		return
	}
	a.logger.InfoContext(r.Context(), "cloak mailbox set", "account", session.User.Username)
	httpjson.Write(w, http.StatusOK, view)
}

func (a *API) deleteMailbox(w http.ResponseWriter, r *http.Request, session accounts.Session) {
	if err := a.service.DeleteMailbox(session.User.Username); err != nil {
		a.writeError(w, err)
		return
	}
	a.logger.InfoContext(r.Context(), "cloak mailbox deleted", "account", session.User.Username)
	w.WriteHeader(http.StatusNoContent)
}

func (a *API) writeError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, cloak.ErrNotFound):
		httpjson.WriteError(w, http.StatusNotFound, "cloak_mailbox_not_found", "no mailbox is set for the cloak")
	case errors.Is(err, cloak.ErrInvalid):
		httpjson.WriteError(w, http.StatusUnprocessableEntity, "invalid_mailbox", strings.TrimPrefix(err.Error(), cloak.ErrInvalid.Error()+": "))
	default:
		a.logger.Error("cloak mailbox failed", "error", err)
		httpjson.WriteError(w, http.StatusInternalServerError, "cloak_failed", "the cloak could not keep the mailbox")
	}
}

// Confirmed reports whether a tool, as Hermes names it, waits for a card.
func (a *API) Confirmed(tool string) bool {
	name, ok := strings.CutPrefix(tool, toolPrefix)
	return ok && slices.Contains(cloak.Tools, name)
}

// Prepare makes the card of one call of a cloak tool (assistantapi.ChangeStore).
func (a *API) Prepare(ctx context.Context, account string, submission assistantapi.Submission) (assistantapi.Change, error) {
	card, err := a.service.Prepare(ctx, account, strings.TrimPrefix(submission.Tool, toolPrefix), submission.Args)
	if err != nil {
		if errors.Is(err, cloak.ErrInvalid) || errors.Is(err, cloak.ErrNotFound) {
			return assistantapi.Change{}, fmt.Errorf("%w: %v", assistantapi.ErrInvalidSubmission, err)
		}
		return assistantapi.Change{}, err
	}
	return change(card)
}

// Decide records the member's answer to a card.
func (a *API) Decide(_ context.Context, account, id string, decision assistantapi.Decision) (assistantapi.Change, error) {
	card, err := a.service.Decide(account, id, string(decision))
	switch {
	case errors.Is(err, cloak.ErrNotFound):
		return assistantapi.Change{}, assistantapi.ErrChangeNotFound
	case errors.Is(err, cloak.ErrDecided):
		return assistantapi.Change{}, assistantapi.ErrChangeDecided
	case err != nil:
		return assistantapi.Change{}, err
	}
	return change(card)
}

// Get returns a card as it is now, such as after its tool ran.
func (a *API) Get(_ context.Context, account, id string) (assistantapi.Change, error) {
	card, err := a.service.CardOf(account, id)
	if err != nil {
		return assistantapi.Change{}, assistantapi.ErrChangeNotFound
	}
	return change(card)
}

func change(card cloak.Card) (assistantapi.Change, error) {
	raw, err := json.Marshal(card)
	if err != nil {
		return assistantapi.Change{}, err
	}
	return assistantapi.Change{ID: card.ID, Status: card.Status, Raw: raw}, nil
}

// Bounds of the assistant's calls: an apply may carry a screenshot, base64.
const (
	maxCall  = 64 << 10
	maxApply = 16 << 20
)

// ServeAssistant answers a call of the member's assistant on the companion
// socket: POST /cloak/{status,todo,guide,brokers,apply}. The answer is JSON
// for the MCP tool, which hands it to the model; refusals come as
// {"error": …} so the assistant can tell the member why.
func (a *API) ServeAssistant(w http.ResponseWriter, r *http.Request, account string) {
	op := strings.TrimPrefix(r.URL.Path, "/cloak/")
	limit := int64(maxCall)
	if op == "apply" {
		limit = maxApply
	}
	var call struct {
		Profile    string          `json:"profile"`
		Topic      string          `json:"topic"`
		State      string          `json:"state"`
		Tool       string          `json:"tool"`
		Args       json.RawMessage `json:"args"`
		Attachment string          `json:"attachment"`
	}
	if r.Method != http.MethodPost {
		httpjson.WriteError(w, http.StatusMethodNotAllowed, "method_not_allowed", "use POST")
		return
	}
	if !httpjson.Read(w, r, limit, &call) {
		return
	}
	var result any
	var err error
	switch op {
	case "status":
		var status cloak.Status
		status, err = a.service.Status(account, call.Profile)
		result = viewForAssistant(status)
	case "todo":
		var items []cloak.TodoItem
		items, err = a.service.Todo(account)
		result = map[string]any{"items": items}
	case "guide":
		result, err = a.service.GuideFor(call.Topic, call.State)
	case "brokers":
		brokers, source := a.service.Brokers()
		result = map[string]any{"brokers": brokers, "source": source}
	case "apply":
		name, _ := strings.CutPrefix(call.Tool, toolPrefix)
		attachment, decodeErr := base64.StdEncoding.DecodeString(call.Attachment)
		if decodeErr != nil {
			result = map[string]any{"error": "截图没有读到"}
			break
		}
		result = map[string]any{"result": a.service.Apply(r.Context(), account, name, call.Args, attachment)}
	default:
		httpjson.WriteError(w, http.StatusNotFound, "not_found", "resource not found")
		return
	}
	switch {
	case errors.Is(err, cloak.ErrNotFound):
		result = map[string]any{"error": "没有找到：只能看你自己和你代管的孩子的档案"}
	case errors.Is(err, cloak.ErrInvalid):
		result = map[string]any{"error": strings.TrimPrefix(err.Error(), cloak.ErrInvalid.Error()+": ")}
	case err != nil:
		a.logger.ErrorContext(r.Context(), "cloak call failed", "account", account, "op", op, "error", err)
		result = map[string]any{"error": "斗篷暂时出了问题，请稍后再试"}
	}
	httpjson.Write(w, http.StatusOK, result)
}
