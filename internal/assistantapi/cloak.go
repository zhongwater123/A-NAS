package assistantapi

import (
	"errors"
	"net/http"

	"github.com/zhongwater123/A-NAS/internal/accountid"
	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
)

// Cloak is what the assistant API needs of the cloak
// (docs/architecture/cloak.md, internal/cloakapi): its tools that change
// something wait for the member's card like 提交更改, and its tools' calls
// come on the companion socket.
type Cloak interface {
	// ChangeStore prepares, decides and reads the cloak's cards; Submission.Tool
	// names the tool.
	ChangeStore
	// Confirmed reports whether a tool, as Hermes names it, waits for a card.
	Confirmed(tool string) bool
	// ServeAssistant answers a call of account's assistant under /cloak/.
	ServeAssistant(w http.ResponseWriter, r *http.Request, account string)
}

// kindCloak is a call of one of the cloak's tools that change something: a
// profile, letters to brokers, a DROP record, a reply's verdict, a consent
// withdrawn. The cloak keeps the grant and its tool carries it out.
const kindCloak = "cloak"

// confirmable is the kind of card a tool's approval becomes, or "".
func (h *Handler) confirmable(tool string) string {
	switch {
	case tool == submitTool:
		return kindChange
	case h.options.Cloak != nil && h.options.Cloak.Confirmed(tool):
		return kindCloak
	}
	return ""
}

// store is the executor of a card's kind.
func (h *Handler) store(kind string) ChangeStore {
	if kind == kindCloak && h.options.Cloak != nil {
		return h.options.Cloak
	}
	return h.options.Changes
}

// executed reports whether a card's kind has an executor's grant behind it.
func executed(kind string) bool { return kind == kindChange || kind == kindCloak }

// setRaw puts the executor's view of a card where the window reads it.
func (c *card) setRaw(change Change) {
	if c.Kind == kindCloak {
		c.Cloak = change.Raw
	} else {
		c.Change = change.Raw
	}
}

// cloakHTTP takes the calls of the cloak's tools on the companion socket,
// from the member the caller's UID names, under the same bound as the
// window tools' calls.
func (h *Handler) cloakHTTP(w http.ResponseWriter, r *http.Request) {
	uid, ok := r.Context().Value(peerUIDKey{}).(int)
	if !ok || uid <= 0 || h.options.Accounts == nil || h.options.Cloak == nil {
		h.logger.ErrorContext(r.Context(), "companion socket peer is not a member", "uid", uid, "credentials", ok)
		httpjson.WriteError(w, http.StatusServiceUnavailable, "assistant_unavailable", "the cloak is not available on this device")
		return
	}
	if !h.companionCallBegins(uid) {
		httpjson.Write(w, http.StatusOK, map[string]any{"error": "斗篷正忙，请稍后再试"})
		return
	}
	defer h.companionCallEnds(uid)
	user, err := h.options.Accounts.ResolveAccountUID(r.Context(), uid)
	switch {
	case errors.Is(err, accounts.ErrUserNotFound):
		httpjson.WriteError(w, http.StatusUnauthorized, "authentication_required", "authentication is required")
		return
	case err != nil:
		h.logger.ErrorContext(r.Context(), "account lookup failed", "error", err)
		httpjson.WriteError(w, http.StatusServiceUnavailable, "assistant_unavailable", "the cloak is not available on this device")
		return
	case !accountid.ValidAssistantAccount(user.Username):
		httpjson.WriteError(w, http.StatusForbidden, "assistant_unavailable", "this account has no assistant")
		return
	}
	h.options.Cloak.ServeAssistant(w, r, user.Username)
}
