package cloak

import (
	"strings"
)

// NoChildProfiles is why no new profile of a minor is made in the first
// trial: a profile has no birthday, so a child who turns 18 would stay
// with the parent, and a Californian child's profile leads nowhere yet.
const NoChildProfiles = "这次试用先不新建孩子的档案：档案还没有生日，孩子满 18 岁以后仍归家长管；加州的孩子建了档也还走不了 DROP。已经建好的孩子档案照旧能看、能改，账本都留着。"

// ProfileForm is a profile as the member fills it in on the settings page
// (docs/architecture/cloak.md#档案在设置页填). It never passes through the
// assistant: what is said to VNAS goes to its cloud model.
type ProfileForm struct {
	// Profile is the profile to change; empty makes one.
	Profile string `json:"profile,omitempty"`
	// Who is self, the member, or child, a minor they look after.
	Who         string    `json:"who,omitempty"`
	Name        string    `json:"name"`
	FormerNames []string  `json:"former_names,omitempty"`
	Addresses   []Address `json:"addresses,omitempty"`
	Phones      []string  `json:"phones,omitempty"`
	Emails      []string  `json:"emails,omitempty"`
	State       string    `json:"state"`
}

// buildProfile checks a form against who may change what: an adult's
// profile only in their own account, a minor's by its guardian (profileFor
// finds no other); a member has one profile of their own.
func (s *Service) buildProfile(account string, form ProfileForm) (p, existing *Profile, err error) {
	if !accountPattern.MatchString(account) {
		return nil, nil, ErrNotFound
	}
	if form.Profile != "" {
		if existing, err = s.profileFor(account, form.Profile); err != nil {
			return nil, nil, invalid("没有你能改的档案 %s", form.Profile)
		}
	}
	child := form.Who == "child"
	switch {
	case form.Who != "" && form.Who != "self" && form.Who != "child":
		return nil, nil, invalid("who 只能是 self（本人）或 child（你代管的未成年孩子）")
	case existing != nil && existing.Minor != child && form.Who != "":
		return nil, nil, invalid("这份档案是%s的，who 不对", map[bool]string{true: "孩子", false: "成年人本人"}[existing.Minor])
	}
	if existing != nil {
		child = existing.Minor
	}
	if existing == nil && child && !s.childProfiles {
		return nil, nil, invalid("%s", NoChildProfiles)
	}
	if existing == nil && !child {
		// A member has one profile of their own.
		if own, err := s.profileFor(account, "self"); err == nil {
			existing = own
		}
	}
	p = &Profile{Name: strings.TrimSpace(form.Name), FormerNames: form.FormerNames, Addresses: form.Addresses, Phones: form.Phones,
		Emails: form.Emails, State: strings.ToUpper(strings.TrimSpace(form.State)), Minor: child}
	for i := range p.Addresses {
		p.Addresses[i].State = strings.ToUpper(strings.TrimSpace(p.Addresses[i].State))
	}
	if problems := p.check(); len(problems) > 0 {
		return nil, nil, invalid("%s", strings.Join(problems, "；"))
	}
	if existing != nil {
		p.ID, p.Account, p.Guardians, p.Created = existing.ID, existing.Account, existing.Guardians, existing.Created
	} else {
		p.ID = newID("p-")
		if child {
			p.Guardians = []string{account}
		} else {
			p.Account = account
		}
	}
	return p, existing, nil
}

// ConsentFor is the consent the member agrees to by saving form: the page
// shows it, and SaveProfile takes the form only with this text.
func (s *Service) ConsentFor(account string, form ProfileForm) (string, error) {
	p, _, err := s.buildProfile(account, form)
	if err != nil {
		return "", err
	}
	return consentText(p, account), nil
}

// SaveProfile keeps a profile the member filled in, with the consent they
// read and ticked: consent must be the text ConsentFor gives for the same
// form, or nothing is kept. The ledger records both.
func (s *Service) SaveProfile(account string, form ProfileForm, consent string) (*Profile, error) {
	p, _, err := s.buildProfile(account, form)
	if err != nil {
		return nil, err
	}
	text := consentText(p, account)
	if consent != text {
		return nil, invalid("同意书的内容跟着姓名或州变了：请重新读一遍再勾选")
	}
	now := s.now().UTC()
	if p.Created.IsZero() {
		p.Created = now
	}
	p.Updated = now
	p.Consent = &Consent{By: account, As: p.Sender(), Text: text, At: now}
	s.mu.Lock()
	err = s.saveProfile(p)
	s.mu.Unlock()
	if err != nil {
		return nil, err
	}
	if _, _, err := s.record(p.ID, Event{Kind: EventProfileSaved, By: account, Note: "设置页"}); err != nil {
		return nil, err
	}
	if _, _, err := s.record(p.ID, Event{Kind: EventConsent, By: account, Note: text}); err != nil {
		return nil, err
	}
	return p, nil
}

// ProfileOf is one profile in full, for the member who may change it to edit
// on the settings page: their own, or a minor's they look after.
func (s *Service) ProfileOf(account, id string) (*Profile, error) {
	return s.profileFor(account, id)
}
