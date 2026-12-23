package cloak

import (
	"strings"
	"time"
	"unicode/utf8"
)

// What a member did themselves about a case the cloak cannot carry out:
// a link only they can click, a form only they can fill in, more papers
// only they can send. They say so on the settings page, in their own
// signed-in session, and the case moves on.
const (
	// DoneLink: they clicked the broker's confirmation link.
	DoneLink = "clicked_link"
	// DoneForm: they filed the request on a broker's form or portal.
	DoneForm = "submitted_form"
	// DoneInfo: they answered a broker's request for more information.
	DoneInfo = "sent_info"
	// DoneSkip: they decided not to; the case leaves the to-do list.
	DoneSkip = "not_doing"
)

// EventDone records what the member said they did.
const EventDone = "member_done"

// maxDoneNote bounds the member's note.
const maxDoneNote = 500

// Done is what the member says they did about one broker.
type Done struct {
	Broker string `json:"broker"`
	What   string `json:"what"`
	Note   string `json:"note,omitempty"`
}

// doneOutcome is the outcome each answer leaves.
var doneOutcome = map[string]string{
	DoneLink: "link_clicked",
	DoneForm: "form_submitted",
	DoneInfo: "info_sent",
	DoneSkip: "not_doing",
}

// MarkDone records what the member did about a broker's case of a profile
// they may act for, and returns the case as it is now.
func (s *Service) MarkDone(account, profileRef string, d Done) (CaseView, error) {
	p, err := s.profileFor(account, profileRef)
	if err != nil {
		return CaseView{}, err
	}
	b := s.broker(d.Broker)
	if b == nil {
		return CaseView{}, invalid("名单里没有 %q", d.Broker)
	}
	d.Note = strings.TrimSpace(d.Note)
	if utf8.RuneCountInString(d.Note) > maxDoneNote {
		return CaseView{}, invalid("说明最多 %d 个字", maxDoneNote)
	}
	cases, err := s.cases(p.ID)
	if err != nil {
		return CaseView{}, err
	}
	c := cases[b.ID]
	open := c == nil || c.State == StateNew
	e := Event{Kind: EventDone, By: account, Broker: b.ID, Outcome: doneOutcome[d.What], Note: d.What}
	if d.Note != "" {
		e.Note += "：" + d.Note
	}
	switch d.What {
	case DoneLink:
		if c == nil || c.State != StateVerificationPending {
			return CaseView{}, invalid("%s 没有在等你点确认链接", b.Name)
		}
		e.To = StateAwaitingProcessing
		if e.Due, err = s.dueAgain(p, c); err != nil {
			return CaseView{}, err
		}
	case DoneForm:
		switch {
		case b.Channel == ChannelEmail:
			return CaseView{}, invalid("%s 收邮件，删除信由斗篷寄", b.Name)
		case strings.EqualFold(p.State, "CA"):
			return CaseView{}, invalid("加州居民走 DROP，一次提交就覆盖 %s", b.Name)
		case !open && c.Outcome != doneOutcome[DoneSkip]:
			return CaseView{}, invalid("%s 已经记过了（%s）", b.Name, s.view(c, s.now()).Label)
		}
		_, sel, err := s.channel(p.State)
		if err != nil {
			return CaseView{}, err
		}
		e.To, e.Due = StateSubmitted, ResponseDue(s.packs.Pack(sel.Pack.ID), s.now().UTC())
		if m, err := s.mailbox(account); err == nil {
			e.Mailbox = m.Address
		}
	case DoneInfo:
		if c == nil || c.Outcome != "needs_info" {
			return CaseView{}, invalid("%s 没有要你补材料", b.Name)
		}
		e.To = StateSubmitted
		if e.Due, err = s.dueAgain(p, c); err != nil {
			return CaseView{}, err
		}
	case DoneSkip:
		switch {
		case c != nil && c.Outcome == doneOutcome[DoneSkip]:
			return CaseView{}, invalid("%s 已经记过不办了", b.Name)
		case open && b.Channel != ChannelEmail, c != nil && skippable[c.Outcome]:
		default:
			return CaseView{}, invalid("%s 现在没有要你办的事", b.Name)
		}
		if d.Note == "" {
			return CaseView{}, invalid("不办的话，写一句为什么，以后翻账本看得懂")
		}
	default:
		return CaseView{}, invalid("what 是 %s、%s、%s 或 %s", DoneLink, DoneForm, DoneInfo, DoneSkip)
	}
	_, after, err := s.record(p.ID, e)
	if err != nil {
		return CaseView{}, err
	}
	return s.view(after, s.now()), nil
}

// dueAgain is the broker's time to answer anew once the member did what it
// asked for: the letter's own deadline may have passed while it waited for
// them.
func (s *Service) dueAgain(p *Profile, c *Case) (time.Time, error) {
	pack, now := s.packs.Pack(c.Pack), s.now().UTC()
	if c.Appealed {
		return AppealDue(pack, now), nil
	}
	if pack == nil {
		// A form the member filed cites no pack: their state's clock counts.
		_, sel, err := s.channel(p.State)
		if err != nil {
			return time.Time{}, err
		}
		pack = s.packs.Pack(sel.Pack.ID)
	}
	return ResponseDue(pack, now), nil
}

// skippable are the outcomes that leave something for the member to do.
var skippable = map[string]bool{"verify_link": true, "needs_info": true, "rejected": true, "bounced": true}
