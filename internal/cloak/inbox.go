package cloak

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/zhongwater123/A-NAS/internal/atomicfile"
)

// inFlight are the states in which a letter may still get a reply.
var inFlight = []string{StateSubmitted, StateVerificationPending, StateAwaitingProcessing, StateHumanTask, StateBlocked}

// letterCase is a case whose letter went out from one mailbox.
type letterCase struct {
	profile *Profile
	c       *Case
}

// PollMail reads the replies in every member's inbox that has letters out.
func (s *Service) PollMail(ctx context.Context) error {
	entries, err := os.ReadDir(filepath.Join(s.dir, "mailboxes"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var errs []error
	for _, entry := range entries {
		account, ok := strings.CutSuffix(entry.Name(), ".json")
		if !ok || !accountPattern.MatchString(account) {
			continue
		}
		if err := s.PollAccount(ctx, account); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// PollAccount reads the replies to the letters sent from account's mailbox.
func (s *Service) PollAccount(ctx context.Context, account string) error {
	m, err := s.mailbox(account)
	if err != nil {
		return err
	}
	profiles, err := s.profiles(account)
	if err != nil {
		return err
	}
	byID := map[string]letterCase{}
	var out []letterCase
	since := time.Time{}
	for _, p := range profiles {
		cases, err := s.cases(p.ID)
		if err != nil {
			return err
		}
		for _, c := range cases {
			if c.MessageID == "" || !strings.EqualFold(c.From, m.Address) || !slices.Contains(inFlight, c.State) {
				continue
			}
			lc := letterCase{profile: p, c: c}
			out = append(out, lc)
			byID[c.MessageID] = lc
			if since.IsZero() || c.SentAt.Before(since) {
				since = c.SentAt
			}
		}
	}
	if len(out) == 0 {
		return nil
	}
	sent := map[string]bool{}
	for id := range byID {
		sent[id] = true
	}
	statePath := s.inboxStatePath(account)
	var state inboxState
	if data, err := os.ReadFile(statePath); err == nil {
		_ = json.Unmarshal(data, &state)
	}
	fromBroker := func(domain string) []letterCase {
		var match []letterCase
		for _, lc := range out {
			if b := s.broker(lc.c.Broker); b != nil && slices.ContainsFunc(b.Domains, func(d string) bool { return aligned(d, domain) }) {
				match = append(match, lc)
			}
		}
		return match
	}
	wanted := func(header []byte) bool {
		h := headerOnly(header)
		p := parsedReply{header: h}
		for _, key := range []string{"In-Reply-To", "References"} {
			ids, _ := h.MsgIDList(key)
			p.refs = append(p.refs, ids...)
		}
		if slices.ContainsFunc(p.refs, func(id string) bool { return sent[id] }) {
			return true
		}
		from, err := h.AddressList("From")
		if err != nil || len(from) == 0 {
			return false
		}
		address := strings.ToLower(from[0].Address)
		local, domain, _ := strings.Cut(address, "@")
		return local == "mailer-daemon" || local == "postmaster" || len(fromBroker(domain)) > 0
	}
	var visitErr error
	visit := func(f fetched) bool {
		if visitErr = s.takeReply(m, f.Raw, sent, byID, fromBroker); visitErr != nil {
			return false
		}
		return true
	}
	next, err := s.transport.Read(ctx, m, state, since.AddDate(0, 0, -1), wanted, visit)
	if data, marshalErr := json.Marshal(next); marshalErr == nil {
		s.mu.Lock()
		if mkErr := os.MkdirAll(filepath.Dir(statePath), 0o700); mkErr == nil {
			_ = atomicfile.Write(statePath, data, 0o600)
		}
		s.mu.Unlock()
	}
	return errors.Join(err, visitErr)
}

// takeReply records one message that may answer a letter. A message that
// belongs to no letter is left alone.
func (s *Service) takeReply(m *Mailbox, raw []byte, sent map[string]bool, byID map[string]letterCase, fromBroker func(string) []letterCase) error {
	p, err := parseReply(raw)
	if err != nil {
		return nil
	}
	var lc *letterCase
	for _, ref := range append(slices.Clone(p.refs), quotedIDs(p.text+"\n"+p.quoted, sent)...) {
		if found, ok := byID[ref]; ok {
			lc = &found
			break
		}
	}
	ambiguous := false
	if lc == nil {
		match := fromBroker(p.fromDomain)
		if len(match) == 0 {
			return nil
		}
		// The latest letter to that broker, as delistd does; a reply that
		// could be about another person still needs the person to look.
		slices.SortFunc(match, func(a, b letterCase) int { return b.c.SentAt.Compare(a.c.SentAt) })
		lc, ambiguous = &match[0], len(match) > 1
	}
	verified, why := verify(p, sent, m.TrustedAuthServID)
	kind := classify(p)
	evidence, err := s.keepEvidence(lc.profile.ID, raw, "eml", "reply")
	if err != nil {
		return err
	}
	// The same message read again (after a UIDVALIDITY change) is kept once.
	s.mu.Lock()
	events, err := s.ledger(lc.profile.ID).read()
	s.mu.Unlock()
	if err == nil && slices.ContainsFunc(events, func(e Event) bool { return e.Evidence != nil && e.Evidence.SHA256 == evidence.SHA256 }) {
		return nil
	}
	reply := &Reply{ID: "r-" + evidence.SHA256[:10], MessageID: p.messageID, From: p.from, Subject: p.subject, Kind: kind,
		Verified: verified, Why: why, Snippet: snippet(p.text)}
	if date, err := p.header.Date(); err == nil {
		reply.Date = date.UTC().Format(time.RFC3339)
	}
	e := Event{Kind: EventReply, By: "inbox", Broker: lc.c.Broker, Reply: reply, Evidence: evidence}
	effect, known := replyEffect[kind]
	switch {
	case !verified:
		reply.NeedsReview = true
	case !known:
		reply.NeedsReview, reply.Why = true, reply.Why+"；分不出是什么回复"
	case ambiguous:
		reply.NeedsReview, reply.Why = true, reply.Why+"；同一家有几封信在途，分不出是回哪一封"
	case effect.state == "":
		// A receipt shows only until the broker says something more.
		if lc.c.Outcome == "" {
			e.Outcome = effect.outcome
		}
	case !CanTransition(lc.c.State, effect.state):
		reply.NeedsReview, reply.Why = true, reply.Why+"；账本的状态机不允许从 "+lc.c.State+" 到 "+effect.state
	default:
		e.To, e.Outcome = effect.state, effect.outcome
	}
	_, _, err = s.record(lc.profile.ID, e)
	return err
}
