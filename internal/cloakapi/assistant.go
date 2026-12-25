package cloakapi

import (
	"time"

	"github.com/zhongwater123/A-NAS/internal/cloak"
)

// assistantStatus is cloak.Status for the assistant, whose model is in the
// cloud: what it needs to help, and nothing of the profile beyond the name,
// state and whether the person is a minor (docs/architecture/cloak.md
// lists what reaches the model). Not even the mailbox's address.
type assistantStatus struct {
	Profiles   []assistantProfile `json:"profiles"`
	MailboxSet bool               `json:"mailbox_set"`
	Note       string             `json:"note"`
}

type assistantProfile struct {
	ID       string             `json:"id"`
	Name     string             `json:"name"`
	State    string             `json:"state"`
	Minor    bool               `json:"minor,omitempty"`
	Mine     bool               `json:"mine"`
	Active   bool               `json:"active"`
	Channel  cloak.Channel      `json:"channel"`
	Drop     *assistantCase     `json:"drop,omitempty"`
	DropNote string             `json:"drop_note,omitempty"`
	Cases    []assistantCase    `json:"cases"`
	Counts   []string           `json:"counts,omitempty"`
	Unsent   []string           `json:"unsent_brokers,omitempty"`
	Tasks    []cloak.BrokerTask `json:"tasks,omitempty"`
	// LedgerNote says lines of the ledger were set aside, never what they held.
	LedgerNote string `json:"ledger_note,omitempty"`
}

// assistantCase is cloak.CaseView without the words of the replies that
// wait: their sender, subject, text and the headers Why quotes are all the
// sender's to write, so the model gets which reply, its date and why in
// A-NAS's own fixed words, and the member reads the reply on the settings
// page (docs/architecture/cloak.md#哪些资料会到云端的模型).
type assistantCase struct {
	Broker     string             `json:"broker"`
	BrokerName string             `json:"broker_name"`
	State      string             `json:"state"`
	Label      string             `json:"label"`
	Outcome    string             `json:"outcome,omitempty"`
	SentAt     time.Time          `json:"sent_at,omitzero"`
	Due        time.Time          `json:"due,omitzero"`
	Overdue    bool               `json:"overdue,omitempty"`
	Pending    []assistantPending `json:"pending,omitempty"`
	Updated    time.Time          `json:"updated"`
	NextCheck  time.Time          `json:"next_check,omitzero"`
	DropStage  string             `json:"drop_stage,omitempty"`
}

type assistantPending struct {
	ID   string `json:"id"`
	Date string `json:"date,omitempty"`
	Why  string `json:"why"`
}

func caseForAssistant(v cloak.CaseView) assistantCase {
	out := assistantCase{Broker: v.Broker, BrokerName: v.BrokerName, State: v.State, Label: v.Label, Outcome: v.Outcome, SentAt: v.SentAt,
		Due: v.Due, Overdue: v.Overdue, Updated: v.Updated, NextCheck: v.NextCheck, DropStage: v.DropStage}
	for _, r := range v.Pending {
		out.Pending = append(out.Pending, assistantPending{ID: r.ID, Date: r.Date, Why: cloak.ReasonWords(r.Reasons)})
	}
	return out
}

func viewForAssistant(status cloak.Status) assistantStatus {
	out := assistantStatus{Profiles: []assistantProfile{}, MailboxSet: status.Mailbox != "", Note: status.Note}
	for _, p := range status.Profiles {
		ap := assistantProfile{ID: p.ID, Name: p.Name, State: p.State, Minor: p.Minor, Mine: p.Mine,
			Active: p.Active, Channel: p.Channel, DropNote: p.DropNote, Cases: []assistantCase{}, Counts: p.Counts, Unsent: p.Unsent,
			Tasks: p.Tasks, LedgerNote: p.LedgerNote}
		if p.Drop != nil {
			drop := caseForAssistant(*p.Drop)
			ap.Drop = &drop
		}
		for _, v := range p.Cases {
			ap.Cases = append(ap.Cases, caseForAssistant(v))
		}
		out.Profiles = append(out.Profiles, ap)
	}
	return out
}
