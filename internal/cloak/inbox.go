package cloak

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"runtime/debug"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/zhongwater123/A-NAS/internal/atomicfile"
)

// inFlight are the states in which a letter may still get a reply.
var inFlight = []string{StateSubmitted, StateVerificationPending, StateAwaitingProcessing, StateHumanTask, StateBlocked}

// settled reports whether a case has its last word: the broker deleted the
// data or had none, or turned down the appeal too. Its inbox is no longer
// read for it.
func settled(c *Case) bool {
	return c.Outcome == "deleted" || c.Outcome == "no_data" || (c.Outcome == "rejected" && c.Appealed)
}

// privacyWords are what a broker's answer to a privacy request talks about.
// A message that cites none of our letters is taken only when it says one
// of these and its kind is known (looksLikeAnAnswer).
var privacyWords = regexp.MustCompile(`(?i)privacy (request|rights|inquiry)|personal (information|data)|(deletion|removal|delete|opt[- ]?out|do not sell|data subject|consumer)( your)? (request|rights)|your request|\b(ccpa|cpra)\b`)

// looksLikeAnAnswer reports whether a message that cites none of our
// letters reads like an answer to a privacy request: a newsletter or a bill
// from a broker the member is a customer of does not.
func looksLikeAnAnswer(p parsedReply, kind string) bool {
	return kind != ReplyUnknown && privacyWords.MatchString(p.subject+"\n"+authored(p.text))
}

// maxHeaderText bounds a header kept in the ledger: a sender's subject of
// any length must not make a line the ledger cannot read.
const maxHeaderText = 300

func clip(s string) string {
	if utf8.RuneCountInString(s) <= maxHeaderText {
		return s
	}
	return string([]rune(s)[:maxHeaderText]) + "…"
}

// skew is how far a message's Date may be before the letter it answers,
// for clocks that disagree.
const skew = time.Minute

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
	defer s.reading.lock(account)()
	m, err := s.mailbox(account)
	if err != nil {
		return err
	}
	profiles, err := s.profiles(account)
	if err != nil {
		return err
	}
	byID := map[string]letterCase{}
	// closed are the letters of settled cases: a message citing one is left
	// alone, not taken for another letter to the same broker.
	closed := map[string]bool{}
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
			if settled(c) {
				closed[c.MessageID] = true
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
	s.mu.Lock()
	state := s.readState(account)
	s.mu.Unlock()
	fromBroker := func(domain string) []letterCase {
		var match []letterCase
		for _, lc := range out {
			if b := s.broker(lc.c.Broker); b != nil && slices.ContainsFunc(b.Domains, func(d string) bool { return within(domain, d) }) {
				match = append(match, lc)
			}
		}
		return match
	}
	// refresh brings the cases up to what the ledger says now: the message
	// before this one, or the member, may have changed them during the read.
	refresh := func() error {
		read := map[string]map[string]*Case{}
		for id, lc := range byID {
			cases, ok := read[lc.profile.ID]
			if !ok {
				var err error
				if cases, err = s.cases(lc.profile.ID); err != nil {
					return err
				}
				read[lc.profile.ID] = cases
			}
			if now := cases[lc.c.Broker]; now != nil {
				*lc.c = *now
			}
			if settled(lc.c) {
				closed[id] = true
				delete(byID, id)
				out = slices.DeleteFunc(out, func(other letterCase) bool { return other.c == lc.c })
			}
		}
		return nil
	}
	wanted := func(header []byte) (want bool) {
		defer s.skipPanic(account)
		h := headerOnly(header)
		p := parsedReply{header: h}
		for _, key := range []string{"In-Reply-To", "References"} {
			ids, _ := h.MsgIDList(key)
			p.refs = append(p.refs, ids...)
		}
		if slices.ContainsFunc(p.refs, func(id string) bool { return closed[id] }) {
			return false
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
		if visitErr = refresh(); visitErr != nil {
			return false
		}
		visitErr = func() error {
			defer s.skipPanic(account)
			return s.takeReply(m, f, sent, closed, byID, fromBroker)
		}()
		return visitErr == nil
	}
	next, err := s.transport.Read(ctx, m, state, since.AddDate(0, 0, -1), s.replyLimit, wanted, visit)
	switch {
	case err == nil:
		next.Failures, next.FailedSince, next.Problem, next.Trouble = 0, time.Time{}, "", ""
	case ctx.Err() == nil:
		// The mailbox could not be read: the member is told once it is not
		// a passing failure, so that replies are not missed unnoticed.
		next.Failures++
		if next.FailedSince.IsZero() {
			next.FailedSince = s.now().UTC()
		}
		next.Problem, next.Trouble = clip(checkResult(err, m.IMAPHost, m.IMAPPort).Problem), mailTrouble(err)
	}
	if data, marshalErr := json.Marshal(next); marshalErr == nil {
		s.mu.Lock()
		// The member may have changed or deleted the mailbox meanwhile: how
		// far this one was read is then nobody's.
		if now, err := s.mailbox(account); err == nil && sameInbox(now, m) {
			if mkErr := os.MkdirAll(filepath.Dir(statePath), 0o700); mkErr == nil {
				_ = atomicfile.Write(statePath, data, 0o600)
			}
		}
		s.mu.Unlock()
	}
	return errors.Join(err, visitErr)
}

// skipPanic, deferred around the reading of one message, leaves out one that
// makes a mail library panic: it comes from outside, and it would otherwise
// end the product service, and again after every start. The log says where,
// never what the message said.
func (s *Service) skipPanic(account string) {
	v := recover()
	if v == nil {
		return
	}
	what := fmt.Sprintf("%T", v)
	if err, ok := v.(runtime.Error); ok {
		what = err.Error()
	}
	s.logger.Error("cloak: a message could not be read and was skipped", "account", account, "panic", what, "stack", string(debug.Stack()))
}

// takeReply records one message that may answer a letter. A message that
// belongs to no letter is left alone: it is not kept, not even as evidence.
// One that cites a letter of ours belongs to it; one that cites none
// belongs to the latest letter to the broker it comes from only when it
// was written after that letter and reads like an answer to it.
func (s *Service) takeReply(m *Mailbox, f fetched, sent, closed map[string]bool, byID map[string]letterCase,
	fromBroker func(string) []letterCase) error {
	raw := f.Raw
	var p parsedReply
	if raw == nil {
		p = fromHeader(headerOnly(f.Header))
	} else {
		var err error
		if p, err = s.parse(raw); err != nil {
			return nil
		}
	}
	cited := append(slices.Clone(p.refs), quotedIDs(p.text+"\n"+p.quoted, sent)...)
	if slices.ContainsFunc(append(cited, quotedIDs(p.text+"\n"+p.quoted, closed)...), func(id string) bool { return closed[id] }) {
		return nil
	}
	var lc *letterCase
	for _, ref := range cited {
		if found, ok := byID[ref]; ok {
			lc = &found
			break
		}
	}
	ambiguous := false
	if lc == nil {
		date, err := p.header.Date()
		if err != nil || !looksLikeAnAnswer(p, classify(p)) {
			return nil
		}
		match := slices.DeleteFunc(fromBroker(p.fromDomain), func(lc letterCase) bool { return date.Before(lc.c.SentAt.Add(-skew)) })
		if len(match) == 0 {
			return nil
		}
		// The latest letter to that broker, as delistd does; a reply that
		// could be about another person still needs the person to look.
		slices.SortFunc(match, func(a, b letterCase) int { return b.c.SentAt.Compare(a.c.SentAt) })
		lc, ambiguous = &match[0], len(match) > 1
	}
	if unkept := s.unkeptReason(lc.profile.ID, f); unkept != "" {
		return s.recordUnkept(lc, p, unkept)
	}
	verified, why, reason := verify(p, sent, m.TrustedAuthServID)
	kind, unsure := readReply(p)
	evidence, err := s.keepEvidence(lc.profile.ID, raw, "eml", "reply")
	if err != nil {
		return err
	}
	// The same message read again (after a UIDVALIDITY change) is kept once.
	events, err := s.events(lc.profile.ID)
	if err == nil && slices.ContainsFunc(events, func(e Event) bool { return e.Evidence != nil && e.Evidence.SHA256 == evidence.SHA256 }) {
		return nil
	}
	reply := &Reply{ID: "r-" + evidence.SHA256[:10], MessageID: clip(p.messageID), From: clip(p.from), Subject: clip(p.subject), Kind: kind,
		Verified: verified, Why: why, Snippet: snippet(p.text)}
	if date, err := p.header.Date(); err == nil {
		reply.Date = date.UTC().Format(time.RFC3339)
	}
	e := Event{Kind: EventReply, By: "inbox", Broker: lc.c.Broker, Reply: reply, Evidence: evidence}
	effect, known := replyEffect[kind]
	var copyOnly, unclear bool
	if letter := sentLetter(events, lc.c.MessageID); kind == ReplyBounced && letter != nil {
		copyOnly, unclear = copyBounced(p, letter)
		if copyOnly {
			reply.Why += "；退回的只是抄送地址 " + letter.CC + "，信已经送到 " + letter.To
		}
	}
	look := func(code, words string) {
		reply.NeedsReview, reply.Why, reply.Reasons = true, reply.Why+words, append(reply.Reasons, code)
	}
	switch {
	case !verified:
		look(reason, "")
	case copyOnly:
		// The broker has the letter: the case stays where it is.
	case unclear:
		look(ReasonCopyUnclear, "；这封信有抄送，分不出退回的是哪个地址")
	case !known:
		look(ReasonUnknownKind, "；分不出是什么回复")
	case unsure:
		look(ReasonUnsure, "；像是说了结果，又像只是回执或者一般的说明，分不清")
	case ambiguous:
		look(ReasonAmbiguous, "；同一家有几封信在途，分不出是回哪一封")
	case effect.state == "":
		// A receipt shows only until the broker says something more.
		if lc.c.Outcome == "" {
			e.Outcome = effect.outcome
		}
	case !CanTransition(lc.c.State, effect.state):
		look(ReasonState, "；账本的状态机不允许从 "+lc.c.State+" 到 "+effect.state)
	default:
		e.To, e.Outcome = effect.state, effect.outcome
	}
	_, _, err = s.record(lc.profile.ID, e)
	return err
}

// sentLetter is the letter with messageID among a profile's events.
func sentLetter(events []Event, messageID string) *Letter {
	for _, e := range events {
		if e.Letter != nil && messageID != "" && e.Letter.MessageID == messageID {
			return e.Letter
		}
	}
	return nil
}

// unkeptReason says why a reply is not downloaded or kept, or nothing: a
// message past the size limit, or one past its profile's quota of kept mail.
// Anyone writing as a broker can then not fill the NAS.
func (s *Service) unkeptReason(profile string, f fetched) string {
	if f.Raw == nil {
		return fmt.Sprintf("回信有 %.1f MB，超过 %d MB，没有下载；请在你自己的邮箱里看原信", float64(f.Size)/(1<<20), s.replyLimit>>20)
	}
	if s.evidenceUsage(profile)+int64(len(f.Raw)) > s.evidenceQuota {
		return fmt.Sprintf("这份档案存下的邮件和截图已经到了 %d MB，这一封没有存原件；请在你自己的邮箱里看原信", s.evidenceQuota>>20)
	}
	return ""
}

// evidenceUsage is how many bytes of mail and screenshots a profile keeps.
func (s *Service) evidenceUsage(profile string) int64 {
	var total int64
	entries, _ := os.ReadDir(filepath.Join(s.dir, "evidence", profile))
	for _, entry := range entries {
		if info, err := entry.Info(); err == nil {
			total += info.Size()
		}
	}
	return total
}

// recordUnkept records a reply as its header says, for the person to judge
// from their own mailbox; read again, it is recorded once.
func (s *Service) recordUnkept(lc *letterCase, p parsedReply, why string) error {
	sum := sha256.Sum256([]byte(p.messageID + "\x00" + p.from + "\x00" + p.subject))
	id := "r-" + hex.EncodeToString(sum[:])[:10]
	events, err := s.events(lc.profile.ID)
	if err == nil && slices.ContainsFunc(events, func(e Event) bool { return e.Reply != nil && e.Reply.ID == id }) {
		return nil
	}
	reply := &Reply{ID: id, MessageID: clip(p.messageID), From: clip(p.from), Subject: clip(p.subject), Kind: ReplyUnknown, Why: why,
		Reasons: []string{ReasonUnkept}, Snippet: snippet(p.text), NeedsReview: true}
	if date, err := p.header.Date(); err == nil {
		reply.Date = date.UTC().Format(time.RFC3339)
	}
	_, _, err = s.record(lc.profile.ID, Event{Kind: EventReply, By: "inbox", Broker: lc.c.Broker, Reply: reply})
	return err
}
