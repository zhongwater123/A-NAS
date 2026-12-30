package cloakapi

import (
	"errors"
	"net/http"
	"strings"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/cloak"
	"github.com/zhongwater123/A-NAS/internal/httpjson"
)

// The member fills in their profile, or a minor's, on the settings page
// (docs/architecture/cloak.md#档案在设置页填): nothing of it passes through
// the assistant, whose model is in the cloud.
const (
	// ProfilePath saves a profile with the consent the member ticked.
	ProfilePath = "/api/v1/cloak/profile"
	// ProfileConsentPath gives the consent to show for a form.
	ProfileConsentPath = "/api/v1/cloak/profile/consent"
	// ProfileItemPath is one profile in full, for its member to edit.
	ProfileItemPath = "/api/v1/cloak/profiles/{profileID}"
)

// profileFields is a profile as the page writes it.
type profileFields struct {
	Profile     string          `json:"profile"`
	Who         string          `json:"who"`
	Name        string          `json:"name"`
	State       string          `json:"state"`
	FormerNames []string        `json:"formerNames"`
	Addresses   []addressFields `json:"addresses"`
	Phones      []string        `json:"phones"`
	Emails      []string        `json:"emails"`
	Consent     string          `json:"consent"`
}

type addressFields struct {
	Line  string `json:"line"`
	City  string `json:"city"`
	State string `json:"state"`
	Zip   string `json:"zip"`
	From  string `json:"from"`
	To    string `json:"to"`
}

func (f profileFields) form() cloak.ProfileForm {
	form := cloak.ProfileForm{Profile: f.Profile, Who: f.Who, Name: f.Name, State: f.State, FormerNames: trimmed(f.FormerNames),
		Phones: trimmed(f.Phones), Emails: trimmed(f.Emails)}
	for _, a := range f.Addresses {
		form.Addresses = append(form.Addresses, cloak.Address{Line: strings.TrimSpace(a.Line), City: strings.TrimSpace(a.City),
			State: a.State, Zip: strings.TrimSpace(a.Zip), From: strings.TrimSpace(a.From), To: strings.TrimSpace(a.To)})
	}
	return form
}

// trimmed drops the blank entries a form leaves.
func trimmed(values []string) []string {
	var out []string
	for _, v := range values {
		if v = strings.TrimSpace(v); v != "" {
			out = append(out, v)
		}
	}
	return out
}

func (a *API) profileConsent(w http.ResponseWriter, r *http.Request, session accounts.Session) {
	var fields profileFields
	if !httpjson.Read(w, r, 64<<10, &fields) {
		return
	}
	text, err := a.service.ConsentFor(session.User.Username, fields.form())
	if err != nil {
		a.profileError(w, err)
		return
	}
	httpjson.Write(w, http.StatusOK, map[string]string{"text": text})
}

func (a *API) saveProfile(w http.ResponseWriter, r *http.Request, session accounts.Session) {
	var fields profileFields
	if !httpjson.Read(w, r, 64<<10, &fields) {
		return
	}
	p, err := a.service.SaveProfile(session.User.Username, fields.form(), fields.Consent)
	if err != nil {
		a.profileError(w, err)
		return
	}
	a.logger.InfoContext(r.Context(), "cloak profile saved", "account", session.User.Username, "profile", p.ID)
	httpjson.Write(w, http.StatusOK, viewProfile(p))
}

func (a *API) profile(w http.ResponseWriter, r *http.Request, session accounts.Session) {
	p, err := a.service.ProfileOf(session.User.Username, r.PathValue("profileID"))
	if err != nil {
		a.profileError(w, err)
		return
	}
	httpjson.Write(w, http.StatusOK, viewProfile(p))
}

// profileEdit is a profile in full, for its member's form.
type profileEdit struct {
	ID          string          `json:"id"`
	Minor       bool            `json:"minor"`
	Name        string          `json:"name"`
	State       string          `json:"state"`
	FormerNames []string        `json:"formerNames"`
	Addresses   []addressFields `json:"addresses"`
	Phones      []string        `json:"phones"`
	Emails      []string        `json:"emails"`
	Consent     string          `json:"consent,omitempty"`
}

func viewProfile(p *cloak.Profile) profileEdit {
	out := profileEdit{ID: p.ID, Minor: p.Minor, Name: p.Name, State: p.State, FormerNames: nonNil(p.FormerNames),
		Addresses: []addressFields{}, Phones: nonNil(p.Phones), Emails: nonNil(p.Emails)}
	for _, a := range p.Addresses {
		out.Addresses = append(out.Addresses, addressFields(a))
	}
	if p.Consent != nil {
		out.Consent = p.Consent.Text
	}
	return out
}

func nonNil(values []string) []string {
	if values == nil {
		return []string{}
	}
	return values
}

func (a *API) profileError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, cloak.ErrNotFound):
		httpjson.WriteError(w, http.StatusNotFound, "cloak_profile_not_found", "no such profile of yours")
	case errors.Is(err, cloak.ErrInvalid):
		httpjson.WriteError(w, http.StatusUnprocessableEntity, "invalid_profile", strings.TrimPrefix(err.Error(), cloak.ErrInvalid.Error()+": "))
	default:
		a.logger.Error("cloak profile failed", "error", err)
		httpjson.WriteError(w, http.StatusInternalServerError, "cloak_failed", "the cloak could not keep the profile")
	}
}
