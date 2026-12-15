// The law packs and the letter wording are remove-your-data's: the packs and
// templates under lawpacks/ are copied as they are, with its LICENSE and
// NOTICE, and Select, Render and RenderAppeal port select_pack,
// render_request and render_appeal of its scripts/ryd_laws.py (commit
// 81241b45, 2026-12-10).
//
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Nick Newsom (@k7cfo) — https://github.com/k7cfo/remove-your-data
// Ported to Go for A-NAS; not legal advice.

package cloak

import (
	"embed"
	"encoding/json"
	"fmt"
	"os"
	"path"
	"regexp"
	"sort"
	"strings"
	"time"
)

//go:embed lawpacks/packs/*.json lawpacks/templates/*.txt
var lawFiles embed.FS

// universalPack is the voluntary request for any state, with no statute.
const universalPack = "us-universal"

// universalOnBehalf is the voluntary wording for a parent: the same
// placeholders, about "the person named below".
const universalOnBehalf = "us-universal-request-on-behalf-v1"

// rights are the two the letters ask for (DEFAULT_RIGHTS).
var rights = []string{"delete", "opt_out"}

// Pack is one law pack as remove-your-data writes it (laws/schema.json);
// only the fields A-NAS reads.
type Pack struct {
	ID           string  `json:"pack_id"`
	Version      string  `json:"pack_version"`
	Status       string  `json:"status"`
	SupersededBy *string `json:"superseded_by"`
	Jurisdiction struct {
		Region string `json:"region"`
		Name   string `json:"name"`
	} `json:"jurisdiction"`
	Law *struct {
		Name          string `json:"name"`
		Citation      string `json:"citation"`
		EffectiveDate string `json:"effective_date"`
	} `json:"law"`
	VerifiedOn string `json:"verified_on"`
	ReviewBy   string `json:"review_by"`
	Reviewer   struct {
		Handle      string `json:"handle"`
		LegalReview bool   `json:"legal_review"`
	} `json:"reviewer"`
	Sources []struct {
		ID        string `json:"id"`
		Title     string `json:"title"`
		URL       string `json:"url"`
		CheckedOn string `json:"checked_on"`
		SHA256    string `json:"sha256"`
	} `json:"sources"`
	Applicability struct {
		Summary string `json:"summary"`
		Narrow  bool   `json:"narrow"`
	} `json:"applicability"`
	Route  *string `json:"route"`
	Rights map[string]struct {
		Available       bool  `json:"available"`
		AuthorizedAgent *bool `json:"authorized_agent"`
	} `json:"rights"`
	DeletionScope struct {
		Value string `json:"value"`
	} `json:"deletion_scope"`
	Clocks struct {
		Response        *Clock `json:"response"`
		Extension       *Clock `json:"extension"`
		Acknowledgement *Clock `json:"acknowledgement"`
		OptOut          *Clock `json:"opt_out"`
		Appeal          struct {
			Available bool   `json:"available"`
			Response  *Clock `json:"response"`
			Extension *Clock `json:"extension"`
		} `json:"appeal"`
	} `json:"clocks"`
	Templates struct {
		Request string  `json:"request"`
		Appeal  *string `json:"appeal"`
	} `json:"templates"`
}

// Clock is a statutory period in days.
type Clock struct {
	Days                      int    `json:"days"`
	DayType                   string `json:"day_type"`
	Source                    string `json:"source"`
	Cite                      string `json:"cite"`
	NoticeWithinInitialPeriod *bool  `json:"notice_within_initial_period"`
}

// Packs holds the law packs and the letter templates.
type Packs struct {
	byID      map[string]*Pack
	templates map[string]string
}

// LoadPacks reads the embedded packs and templates.
func LoadPacks() (*Packs, error) {
	p := &Packs{byID: map[string]*Pack{}, templates: map[string]string{}}
	packFiles, err := lawFiles.ReadDir("lawpacks/packs")
	if err != nil {
		return nil, err
	}
	for _, f := range packFiles {
		data, err := lawFiles.ReadFile("lawpacks/packs/" + f.Name())
		if err != nil {
			return nil, err
		}
		var pack Pack
		if err := json.Unmarshal(data, &pack); err != nil {
			return nil, fmt.Errorf("law pack %s: %w", f.Name(), err)
		}
		if pack.ID+".json" != f.Name() {
			return nil, fmt.Errorf("law pack %s names itself %q", f.Name(), pack.ID)
		}
		p.byID[pack.ID] = &pack
	}
	templateFiles, err := lawFiles.ReadDir("lawpacks/templates")
	if err != nil {
		return nil, err
	}
	for _, f := range templateFiles {
		data, err := lawFiles.ReadFile("lawpacks/templates/" + f.Name())
		if err != nil {
			return nil, err
		}
		p.templates[strings.TrimSuffix(f.Name(), path.Ext(f.Name()))] = string(data)
	}
	if p.byID[universalPack] == nil {
		return nil, fmt.Errorf("law pack %s is missing", universalPack)
	}
	return p, nil
}

// IDs lists the packs, sorted.
func (p *Packs) IDs() []string {
	ids := make([]string, 0, len(p.byID))
	for id := range p.byID {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

// Pack returns a pack by its id.
func (p *Packs) Pack(id string) *Pack { return p.byID[id] }

// Selection is the pack a request uses: the state's, or the universal
// voluntary request with the reason (select_pack's Selection).
type Selection struct {
	Region    string   `json:"region"`
	Pack      *Pack    `json:"-"`
	PackID    string   `json:"pack"`
	Universal bool     `json:"universal"`
	Reason    string   `json:"reason"`
	Warnings  []string `json:"warnings,omitempty"`
}

// Select picks the state pack for a resident of region, or falls back to
// the universal wording (select_pack). The person's own statement of the
// state they live in, made when they consented, is the residency attestation.
func (p *Packs) Select(region string, on, today time.Time) (Selection, error) {
	region = strings.ToUpper(strings.TrimSpace(region))
	if _, ok := usRegions[region]; !ok {
		return Selection{}, fmt.Errorf("%q is not a US state or DC", region)
	}
	universal := p.byID[universalPack]
	fallback := func(reason string, warnings ...string) Selection {
		return Selection{Region: region, Pack: universal, PackID: universal.ID, Universal: true, Reason: reason, Warnings: warnings}
	}
	pack := p.byID["us-"+strings.ToLower(region)]
	for hops := 0; pack != nil && pack.Status == "superseded" && hops < 5; hops++ {
		if pack.SupersededBy == nil || p.byID[*pack.SupersededBy] == nil {
			return fallback("superseded", fmt.Sprintf("%s@%s is superseded and its replacement is missing", pack.ID, pack.Version)), nil
		}
		pack = p.byID[*pack.SupersededBy]
	}
	switch {
	case pack == nil:
		return fallback("no_pack", fmt.Sprintf("No law pack for %s; using voluntary wording.", usRegions[region])), nil
	case pack.Status != "current":
		return fallback(pack.Status, pack.ID+" is not marked current."), nil
	case pack.Law == nil:
		return fallback("invalid_pack", pack.ID+" names no law."), nil
	case pack.ReviewBy == "" || day(today).After(mustDate(pack.ReviewBy)):
		return fallback("stale", fmt.Sprintf("%s review date %s has passed; re-verify before citing it.", pack.ID, pack.ReviewBy)), nil
	case day(on).Before(mustDate(pack.Law.EffectiveDate)):
		return fallback("not_yet_effective", fmt.Sprintf("%s is not in effect until %s.", pack.Law.Name, pack.Law.EffectiveDate)), nil
	case pack.Applicability.Narrow:
		// A-NAS never asserts that a controller is covered.
		return fallback("narrow_law", pack.Applicability.Summary), nil
	}
	sel := Selection{Region: region, Pack: pack, PackID: pack.ID, Reason: "state_pack"}
	if pack.Route != nil && *pack.Route == "drop_first" {
		sel.Warnings = append(sel.Warnings, "California resident: file CA DROP first. Use letters for businesses DROP does not reach.")
	}
	return sel, nil
}

// Sender is who sends a request: the person themself, or the parent or
// guardian of a minor.
type Sender string

const (
	SenderSelf   Sender = "self"
	SenderParent Sender = "parent"
)

func (s Sender) onBehalf() bool { return s == SenderParent }

var rightLines = map[string]string{
	"delete":  "- Delete the personal data you hold about me.",
	"opt_out": "- Opt me out of the sale of my personal data, targeted advertising, and profiling.",
}

var rightLinesOnBehalf = map[string]string{
	"delete":  "- Delete the personal data you hold about {who}.",
	"opt_out": "- Opt {who} out of the sale of {whose} personal data, targeted advertising, and profiling.",
}

var rightLabels = map[string]string{"delete": "deletion", "opt_out": "opt-out"}

type words struct{ who, whose string }

var (
	consumerWords = words{who: "the consumer named below", whose: "the consumer's"}
	personWords   = words{who: "the person named below", whose: "the person's"}
)

func rightBlock(sender Sender, w words) string {
	lines := make([]string, 0, len(rights))
	for _, r := range rights {
		if sender.onBehalf() {
			lines = append(lines, strings.NewReplacer("{who}", w.who, "{whose}", w.whose).Replace(rightLinesOnBehalf[r]))
		} else {
			lines = append(lines, rightLines[r])
		}
	}
	return strings.Join(lines, "\n")
}

func senderBlock(sender Sender) string {
	if sender == SenderParent {
		return "I am the parent or legal guardian of the minor named below and am sending this on their behalf."
	}
	return "I am sending this request myself."
}

func residentLine(sender Sender, state string) string {
	if sender.onBehalf() {
		return "The consumer is a resident of " + state + "."
	}
	return "I am a resident of " + state + "."
}

func scopeBlock(pack *Pack, sender Sender) string {
	provided, collected, about, their := "I provided to you", "you collected from me", "me", "my"
	if sender.onBehalf() {
		provided, collected, about, their = "the consumer provided to you", "you collected from the consumer", "the consumer", "the consumer's"
	}
	switch scope := pack.DeletionScope.Value; scope {
	case "provided_by_consumer", "collected_from_consumer":
		what := collected
		if scope == "provided_by_consumer" {
			what = provided
		}
		return fmt.Sprintf("\nThe deletion right in that law may cover only personal data %s. I also ask you, voluntarily, to delete "+
			"personal data about %s that you obtained from other sources, and to opt %s out of any sale or sharing of it.\n", what, about, about)
	}
	if pack.Jurisdiction.Region == "OR" {
		return fmt.Sprintf("\nIf you obtained %s data from another source and keep a minimal record instead of deleting it, please also opt %s "+
			"out of any processing of it beyond that record.\n", their, about)
	}
	return ""
}

func unit(dayType string) string {
	if dayType == "business" {
		return "business days"
	}
	return "days"
}

func timingBlock(pack *Pack, sender Sender) string {
	c := pack.Clocks
	if c.Response == nil || c.Extension == nil {
		return ""
	}
	told := "me"
	if sender.onBehalf() {
		told = "the consumer"
	}
	notice := ""
	if c.Extension.NoticeWithinInitialPeriod == nil || *c.Extension.NoticeWithinInitialPeriod {
		notice = fmt.Sprintf(", if it tells %s within the first %d %s", told, c.Response.Days, unit(c.Response.DayType))
	}
	lines := []string{fmt.Sprintf("\nAs I read that law, a controller responds within %d %s of receiving a request and may extend that once "+
		"by up to %d more %s when reasonably necessary%s.", c.Response.Days, unit(c.Response.DayType), c.Extension.Days, unit(c.Extension.DayType), notice)}
	// Delete is one of ACK_RIGHTS.
	if a := c.Acknowledgement; a != nil {
		lines = append(lines, fmt.Sprintf("It also confirms receipt within %d %s days.", a.Days, a.DayType))
	}
	if o := c.OptOut; o != nil {
		lines = append(lines, fmt.Sprintf("Opt-out requests are acted on within %d %s days.", o.Days, o.DayType))
	}
	return strings.Join(lines, " ") + "\n"
}

func appealBlock(pack *Pack) string {
	if pack.Clocks.Appeal.Available {
		return "\nIf you decline to act on any part of this request, please tell me why and how to appeal.\n"
	}
	return ""
}

var blankLines = regexp.MustCompile(`\n{3,}`)

func tidy(text string) string {
	return strings.TrimSpace(blankLines.ReplaceAllString(text, "\n\n")) + "\n"
}

// Rendered is a request letter in remove-your-data's wording.
type Rendered struct {
	Template string
	Subject  string
	Body     string
}

// Render writes the request of name, sent by sender, to controller
// (render_request with the rights delete and opt_out).
func (p *Packs) Render(sel Selection, controller, name string, sender Sender, replyTo string) (Rendered, error) {
	pack := sel.Pack
	id := pack.Templates.Request
	values := map[string]string{"controller": controller, "name": name, "reply_to": replyTo}
	if sel.Universal {
		w := personWords
		if sender.onBehalf() {
			id = universalOnBehalf
		}
		values["rights_block"] = "Specifically:\n" + rightBlock(sender, w)
		values["sender_block"] = senderBlock(sender)
	} else {
		for _, r := range rights {
			if !pack.Rights[r].Available {
				return Rendered{}, fmt.Errorf("%s does not give a right to %s", pack.Law.Name, r)
			}
		}
		state := usRegions[sel.Region]
		labels := make([]string, 0, len(rights))
		for _, r := range rights {
			labels = append(labels, rightLabels[r])
		}
		values["state"] = state
		values["law_name"] = pack.Law.Name
		values["citation"] = pack.Law.Citation
		values["resident_line"] = residentLine(sender, state)
		values["rights_label"] = strings.Join(labels, ", ")
		values["rights_block"] = rightBlock(sender, consumerWords)
		values["scope_block"] = scopeBlock(pack, sender)
		values["timing_block"] = timingBlock(pack, sender)
		values["appeal_block"] = appealBlock(pack)
		values["sender_block"] = senderBlock(sender)
	}
	return p.expand(id, values)
}

// expand fills template id with values and splits off its subject line.
func (p *Packs) expand(id string, values map[string]string) (Rendered, error) {
	template, ok := p.templates[id]
	if !ok {
		return Rendered{}, fmt.Errorf("letter template %s is missing", id)
	}
	var missing []string
	text := os.Expand(template, func(key string) string {
		value, ok := values[key]
		if !ok {
			missing = append(missing, key)
		}
		return value
	})
	if len(missing) > 0 {
		return Rendered{}, fmt.Errorf("letter template %s needs %s", id, strings.Join(missing, ", "))
	}
	text = tidy(text)
	first, rest, _ := strings.Cut(text, "\n")
	subject, ok := strings.CutPrefix(first, "Subject: ")
	if !ok {
		return Rendered{}, fmt.Errorf("letter template %s has no subject line", id)
	}
	return Rendered{Template: id, Subject: subject, Body: strings.TrimLeft(rest, "\n")}, nil
}

// RenderAppeal writes the appeal of name, sent by sender, against
// controller's decision not to act on the request it received on receivedOn
// (YYYY-MM-DD) under pack (render_appeal). Only a state pack with a
// statutory appeal has one.
func (p *Packs) RenderAppeal(pack *Pack, controller, name string, sender Sender, replyTo, receivedOn string) (Rendered, error) {
	appeal := pack.Clocks.Appeal
	if !appeal.Available || appeal.Response == nil || pack.Templates.Appeal == nil || pack.Law == nil {
		return Rendered{}, fmt.Errorf("%s has no statutory appeal", pack.ID)
	}
	told, subject, body, verb := "me", "my consumer privacy request", "my request", "I appeal"
	if sender.onBehalf() {
		told, subject, body, verb = "the consumer", "the consumer's privacy request", "the consumer's request", "I appeal on the consumer's behalf"
	}
	r := appeal.Response
	timing := fmt.Sprintf("As I read that law, a controller tells %s in writing what it did in response to an appeal within %d %s of receiving it",
		told, r.Days, unit(r.DayType))
	if e := appeal.Extension; e != nil {
		timing += fmt.Sprintf(", and may extend that by up to %d more %s when reasonably necessary", e.Days, unit(e.DayType))
	}
	state := usRegions[strings.ToUpper(pack.Jurisdiction.Region)]
	return p.expand(*pack.Templates.Appeal, map[string]string{
		"controller": controller, "state": state, "law_name": pack.Law.Name, "citation": pack.Law.Citation,
		"resident_line": residentLine(sender, state), "subject_request": subject, "body_request": body, "appeal_verb": verb,
		"received_on": receivedOn, "timing_block": timing + ".\n", "sender_block": senderBlock(sender), "name": name, "reply_to": replyTo,
	})
}

// AppealDue is when the controller's answer to an appeal sent on sent is due.
func AppealDue(pack *Pack, sent time.Time) time.Time {
	if pack == nil || pack.Clocks.Appeal.Response == nil {
		return day(sent).AddDate(0, 0, fallbackResponseDays)
	}
	r := pack.Clocks.Appeal.Response
	return addDays(day(sent), r.Days, r.DayType)
}

// ResponseDue is when a controller's answer is due under the pack, counted
// from sent (the receipt date is not known; the day the letter was sent
// stands for it). Business days skip weekends only. The universal request
// sets no deadline: fallbackDays stands for one.
func ResponseDue(pack *Pack, sent time.Time) time.Time {
	if pack == nil || pack.Clocks.Response == nil {
		return day(sent).AddDate(0, 0, fallbackResponseDays)
	}
	return addDays(day(sent), pack.Clocks.Response.Days, pack.Clocks.Response.DayType)
}

// fallbackResponseDays is when a voluntary request counts as unanswered: the
// most common statutory period.
const fallbackResponseDays = 45

func addDays(start time.Time, days int, dayType string) time.Time {
	if dayType != "business" {
		return start.AddDate(0, 0, days)
	}
	d := start
	for days > 0 {
		d = d.AddDate(0, 0, 1)
		if d.Weekday() != time.Saturday && d.Weekday() != time.Sunday {
			days--
		}
	}
	return d
}

func day(t time.Time) time.Time {
	y, m, d := t.UTC().Date()
	return time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
}

// mustDate parses a pack's YYYY-MM-DD; LoadPacks' test checks every one.
func mustDate(s string) time.Time {
	t, err := time.Parse(time.DateOnly, s)
	if err != nil {
		return time.Date(9999, 1, 1, 0, 0, 0, 0, time.UTC)
	}
	return t
}

// usRegions names the states and DC (US_REGIONS).
var usRegions = map[string]string{
	"AL": "Alabama", "AK": "Alaska", "AZ": "Arizona", "AR": "Arkansas", "CA": "California", "CO": "Colorado",
	"CT": "Connecticut", "DE": "Delaware", "DC": "District of Columbia", "FL": "Florida", "GA": "Georgia", "HI": "Hawaii",
	"ID": "Idaho", "IL": "Illinois", "IN": "Indiana", "IA": "Iowa", "KS": "Kansas", "KY": "Kentucky", "LA": "Louisiana",
	"ME": "Maine", "MD": "Maryland", "MA": "Massachusetts", "MI": "Michigan", "MN": "Minnesota", "MS": "Mississippi",
	"MO": "Missouri", "MT": "Montana", "NE": "Nebraska", "NV": "Nevada", "NH": "New Hampshire", "NJ": "New Jersey",
	"NM": "New Mexico", "NY": "New York", "NC": "North Carolina", "ND": "North Dakota", "OH": "Ohio", "OK": "Oklahoma",
	"OR": "Oregon", "PA": "Pennsylvania", "RI": "Rhode Island", "SC": "South Carolina", "SD": "South Dakota",
	"TN": "Tennessee", "TX": "Texas", "UT": "Utah", "VT": "Vermont", "VA": "Virginia", "WA": "Washington",
	"WV": "West Virginia", "WI": "Wisconsin", "WY": "Wyoming",
}

// StateName names a two-letter state code, or returns "" for an unknown one.
func StateName(code string) string { return usRegions[strings.ToUpper(code)] }
