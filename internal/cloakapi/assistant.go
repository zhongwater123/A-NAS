package cloakapi

import "github.com/zhongwater123/A-NAS/internal/cloak"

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
	Drop     *cloak.CaseView    `json:"drop,omitempty"`
	DropNote string             `json:"drop_note,omitempty"`
	Cases    []cloak.CaseView   `json:"cases"`
	Counts   []string           `json:"counts,omitempty"`
	Unsent   []string           `json:"unsent_brokers,omitempty"`
	Tasks    []cloak.BrokerTask `json:"tasks,omitempty"`
	// LedgerNote says lines of the ledger were set aside, never what they held.
	LedgerNote string `json:"ledger_note,omitempty"`
}

func viewForAssistant(status cloak.Status) assistantStatus {
	out := assistantStatus{Profiles: []assistantProfile{}, MailboxSet: status.Mailbox != "", Note: status.Note}
	for _, p := range status.Profiles {
		out.Profiles = append(out.Profiles, assistantProfile{ID: p.ID, Name: p.Name, State: p.State, Minor: p.Minor, Mine: p.Mine,
			Active: p.Active, Channel: p.Channel, Drop: p.Drop, DropNote: p.DropNote, Cases: p.Cases, Counts: p.Counts, Unsent: p.Unsent,
			Tasks: p.Tasks, LedgerNote: p.LedgerNote})
	}
	return out
}
