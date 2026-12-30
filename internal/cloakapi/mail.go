package cloakapi

import (
	"mime"
	"net/http"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/cloak"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
)

// The letters and replies of a profile, each one's words, and the whole
// ledger to keep. The member reads them here, never through VNAS: a
// reply is the broker's text, shown as text.
const (
	MailPath     = "/api/v1/cloak/profiles/{profileID}/mail"
	MailItemPath = "/api/v1/cloak/profiles/{profileID}/mail/{mailID}"
	ExportPath   = "/api/v1/cloak/profiles/{profileID}/export"
)

type mailView struct {
	ID         string    `json:"id"`
	Kind       string    `json:"kind"`
	Broker     string    `json:"broker"`
	BrokerName string    `json:"brokerName"`
	At         time.Time `json:"at"`
	From       string    `json:"from"`
	To         string    `json:"to,omitempty"`
	Subject    string    `json:"subject"`
	Kept       bool      `json:"kept"`
	Unverified bool      `json:"unverified,omitempty"`
}

func viewMail(m cloak.Mail) mailView {
	return mailView{ID: m.ID, Kind: m.Kind, Broker: m.Broker, BrokerName: m.BrokerName, At: m.At, From: m.From, To: m.To, Subject: m.Subject, Kept: m.Kept,
		Unverified: m.Unverified}
}

type mailTextView struct {
	mailView
	Text    string `json:"text"`
	Clipped bool   `json:"clipped,omitempty"`
}

func (a *API) mail(w http.ResponseWriter, r *http.Request, session accounts.Session) {
	list, err := a.service.Mails(session.User.Username, r.PathValue("profileID"))
	if err != nil {
		a.profileError(w, err)
		return
	}
	out := make([]mailView, 0, len(list))
	for _, m := range list {
		out = append(out, viewMail(m))
	}
	httpjson.Write(w, http.StatusOK, map[string]any{"mail": out})
}

func (a *API) mailItem(w http.ResponseWriter, r *http.Request, session accounts.Session) {
	m, err := a.service.MailText(session.User.Username, r.PathValue("profileID"), r.PathValue("mailID"))
	if err != nil {
		a.profileError(w, err)
		return
	}
	httpjson.Write(w, http.StatusOK, mailTextView{mailView: viewMail(m.Mail), Text: m.Text, Clipped: m.Clipped})
}

func (a *API) export(w http.ResponseWriter, r *http.Request, session accounts.Session) {
	name, write, err := a.service.Export(session.User.Username, r.PathValue("profileID"))
	if err != nil {
		a.profileError(w, err)
		return
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name}))
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	if err := write(w); err != nil {
		// The archive is cut short, so the browser does not keep it whole.
		a.logger.WarnContext(r.Context(), "cloak export failed", "account", session.User.Username, "error", err)
		panic(http.ErrAbortHandler)
	}
	a.logger.InfoContext(r.Context(), "cloak ledger exported", "account", session.User.Username, "profile", r.PathValue("profileID"))
}
