package cloakapi

import (
	"net/http"
	"time"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/cloak"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
)

// StatusPath is the cloak as the member's settings page shows it: their own
// profile and their minors', where each broker stands, and what waits for
// them. Changes go through VNAS, on its cards; the page only reads.
const StatusPath = "/api/v1/cloak/status"

// MailboxCheckPath tries the member's kept mailbox without sending anything.
const MailboxCheckPath = "/api/v1/cloak/mailbox/check"

// statusView is cloak.Status for the web. It leaves out what the profile
// holds beyond the name and state (former names, addresses, phones, emails):
// the page does not need them, and VNAS shows them on its cards.
type statusView struct {
	Mailbox   string        `json:"mailbox,omitempty"`
	Note      string        `json:"note"`
	ChildNote string        `json:"childNote,omitempty"`
	Profiles  []profileView `json:"profiles"`
	Todo      []todoView    `json:"todo"`
}

type profileView struct {
	ID            string      `json:"id"`
	Name          string      `json:"name"`
	State         string      `json:"state"`
	StateName     string      `json:"stateName"`
	Minor         bool        `json:"minor"`
	Mine          bool        `json:"mine"`
	Active        bool        `json:"active"`
	Channel       channelView `json:"channel"`
	Drop          *caseView   `json:"drop,omitempty"`
	DropNote      string      `json:"dropNote,omitempty"`
	LedgerNote    string      `json:"ledgerNote,omitempty"`
	Cases         []caseView  `json:"cases"`
	UnsentBrokers int         `json:"unsentBrokers"`
	Tasks         []taskView  `json:"tasks"`
}

type taskView struct {
	Broker     string `json:"broker"`
	BrokerName string `json:"brokerName"`
	Channel    string `json:"channel"`
	URL        string `json:"url,omitempty"`
	Note       string `json:"note,omitempty"`
}

type channelView struct {
	Law         string `json:"law,omitempty"`
	Universal   bool   `json:"universal"`
	DropFirst   bool   `json:"dropFirst"`
	LegalReview bool   `json:"legalReview"`
	ReviewBy    string `json:"reviewBy"`
	Note        string `json:"note"`
}

type caseView struct {
	Broker     string     `json:"broker"`
	BrokerName string     `json:"brokerName"`
	Label      string     `json:"label"`
	Outcome    string     `json:"outcome,omitempty"`
	SentAt     *time.Time `json:"sentAt,omitempty"`
	Due        *time.Time `json:"due,omitempty"`
	NextCheck  *time.Time `json:"nextCheck,omitempty"`
	Overdue    bool       `json:"overdue"`
	Reviews    int        `json:"reviews"`
	Updated    time.Time  `json:"updated"`
}

type todoView struct {
	Profile string     `json:"profile,omitempty"`
	Name    string     `json:"name,omitempty"`
	Broker  string     `json:"broker,omitempty"`
	What    string     `json:"what"`
	URL     string     `json:"url,omitempty"`
	Since   *time.Time `json:"since,omitempty"`
}

func moment(t time.Time) *time.Time {
	if t.IsZero() {
		return nil
	}
	return &t
}

func viewCase(c cloak.CaseView) caseView {
	return caseView{Broker: c.Broker, BrokerName: c.BrokerName, Label: c.Label, Outcome: c.Outcome, SentAt: moment(c.SentAt),
		Due: moment(c.Due), NextCheck: moment(c.NextCheck), Overdue: c.Overdue, Reviews: len(c.Review), Updated: c.Updated}
}

func viewStatus(status cloak.Status, todo []cloak.TodoItem) statusView {
	out := statusView{Mailbox: status.Mailbox, Note: status.Note, ChildNote: status.ChildNote, Profiles: []profileView{}, Todo: []todoView{}}
	for _, p := range status.Profiles {
		v := profileView{ID: p.ID, Name: p.Name, State: p.State, StateName: cloak.StateName(p.State), Minor: p.Minor, Mine: p.Mine,
			Active: p.Active, DropNote: p.DropNote, LedgerNote: p.LedgerNote, Cases: []caseView{}, UnsentBrokers: len(p.Unsent), Tasks: []taskView{},
			Channel: channelView{Law: p.Channel.Law, Universal: p.Channel.Universal, DropFirst: p.Channel.DropFirst,
				LegalReview: p.Channel.LegalReview, ReviewBy: p.Channel.ReviewBy, Note: p.Channel.Note}}
		if p.Drop != nil {
			drop := viewCase(*p.Drop)
			v.Drop = &drop
		}
		for _, c := range p.Cases {
			v.Cases = append(v.Cases, viewCase(c))
		}
		for _, task := range p.Tasks {
			v.Tasks = append(v.Tasks, taskView{Broker: task.Broker, BrokerName: task.BrokerName, Channel: task.Channel, URL: task.URL, Note: task.Note})
		}
		out.Profiles = append(out.Profiles, v)
	}
	for _, item := range todo {
		out.Todo = append(out.Todo, todoView{Profile: item.Profile, Name: item.Name, Broker: item.Broker, What: item.Member, URL: item.URL, Since: moment(item.Since)})
	}
	return out
}

func (a *API) status(w http.ResponseWriter, r *http.Request, session accounts.Session) {
	account := session.User.Username
	status, err := a.service.Status(account, "")
	if err != nil {
		a.failed(w, r, "cloak status failed", err)
		return
	}
	todo, err := a.service.Todo(account)
	if err != nil {
		a.failed(w, r, "cloak status failed", err)
		return
	}
	httpjson.Write(w, http.StatusOK, viewStatus(status, todo))
}

func (a *API) checkMailbox(w http.ResponseWriter, r *http.Request, session accounts.Session) {
	check, err := a.service.CheckMailbox(r.Context(), session.User.Username)
	if err != nil {
		a.writeError(w, err)
		return
	}
	a.logger.InfoContext(r.Context(), "cloak mailbox checked", "account", session.User.Username, "smtp", check.SMTP.OK, "imap", check.IMAP.OK)
	httpjson.Write(w, http.StatusOK, check)
}

func (a *API) failed(w http.ResponseWriter, r *http.Request, what string, err error) {
	a.logger.ErrorContext(r.Context(), what, "error", err)
	httpjson.WriteError(w, http.StatusInternalServerError, "cloak_failed", "the cloak could not answer")
}
