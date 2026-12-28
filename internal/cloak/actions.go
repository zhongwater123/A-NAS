package cloak

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"
)

// The tools that change something wait for the person's confirmation card
// (ADR 0024 decision 4): the card is made from the call's arguments when
// Hermes asks for approval, the person's confirmation records a one-time
// grant bound to the account, the tool and the arguments' digest, and the
// tool's own call then carries out exactly what the card showed, once.
const (
	ToolSendLetters     = "cloak_send_letters"
	ToolRecordDrop      = "cloak_record_drop"
	ToolReviewReply     = "cloak_review_reply"
	ToolWithdrawConsent = "cloak_withdraw_consent"
	ToolSendAppeal      = "cloak_send_appeal"
)

// Tools lists the tools that need a card.
var Tools = []string{ToolSendLetters, ToolRecordDrop, ToolReviewReply, ToolWithdrawConsent, ToolSendAppeal}

// grantLife bounds how long a card waits for the person, the same as the
// approval's own timeout.
const grantLife = 24 * time.Hour

// approvedLife bounds how long a confirmed card waits for its tool. Hermes
// calls the tool as soon as the approval comes back, and the product service
// voids the grant when the turn ends; a grant left over must not let a
// later turn act without a card.
const approvedLife = 10 * time.Minute

// keepDecided is how long a decided card stays readable.
const keepDecided = 48 * time.Hour

// maxLetters bounds the letters on one card: the person reads them all.
const maxLetters = 12

// maxScreenshot bounds a DROP screenshot.
const maxScreenshot = 10 << 20

// Card statuses.
const (
	CardAwaiting = "awaiting"
	CardApproved = "approved"
	CardApplied  = "applied"
	CardFailed   = "failed"
	CardRejected = "rejected"
	CardExpired  = "expired"
)

// Card is what the person sees and decides.
type Card struct {
	ID     string     `json:"id"`
	Status string     `json:"status"`
	Tool   string     `json:"tool"`
	Title  string     `json:"title"`
	Items  []CardItem `json:"items"`
	Notes  []string   `json:"notes,omitempty"`
	Result string     `json:"result,omitempty"`
}

// CardItem is one labelled block of a card; Text is shown as written.
type CardItem struct {
	Label string `json:"label"`
	Text  string `json:"text"`
}

// Decisions on a card.
const (
	Approve = "approve"
	Reject  = "reject"
	Expire  = "expire"
)

type action struct {
	card    Card
	account string
	tool    string
	digest  string
	created time.Time
	decided time.Time
	used    bool
	run     func(ctx context.Context, attachment []byte) (string, error)
	// told is what the assistant is told of the run, when the card's result
	// holds words that stay with the member (privateError).
	told string
}

// Arguments of the tools. Parsing into these and marshalling again is the
// canonical form the grant's digest is taken over: the product service sees
// the call as Hermes reports it starting, the MCP tool as the model wrote it.
type sendLettersArgs struct {
	Profile string   `json:"profile"`
	Brokers []string `json:"brokers"`
}

type recordDropArgs struct {
	Profile    string `json:"profile"`
	Stage      string `json:"stage"`
	Screenshot string `json:"screenshot,omitempty"`
	Note       string `json:"note,omitempty"`
}

type reviewReplyArgs struct {
	Profile string `json:"profile"`
	Reply   string `json:"reply"`
	Verdict string `json:"verdict"`
	Note    string `json:"note,omitempty"`
}

type withdrawArgs struct {
	Profile string `json:"profile"`
}

type sendAppealArgs struct {
	Profile string `json:"profile"`
	Broker  string `json:"broker"`
}

// toolArgs is the type of a tool's arguments, empty.
func toolArgs(tool string) (into any, ok bool) {
	switch tool {
	case ToolSendLetters:
		return &sendLettersArgs{}, true
	case ToolRecordDrop:
		return &recordDropArgs{}, true
	case ToolReviewReply:
		return &reviewReplyArgs{}, true
	case ToolWithdrawConsent:
		return &withdrawArgs{}, true
	case ToolSendAppeal:
		return &sendAppealArgs{}, true
	}
	return nil, false
}

func invalid(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrInvalid, fmt.Sprintf(format, args...))
}

// canonical parses a tool's arguments into its own type and returns the
// digest of their canonical form.
func canonical(tool string, raw []byte, into any) (string, error) {
	if len(raw) > 1<<20 {
		return "", invalid("参数太长")
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	if err := decoder.Decode(into); err != nil {
		return "", invalid("参数不是有效的 JSON 对象：%v", err)
	}
	normal, err := json.Marshal(into)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(append([]byte(tool+"\n"), normal...))
	return hex.EncodeToString(sum[:]), nil
}

func newID(prefix string) string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	return prefix + hex.EncodeToString(b[:])
}

// Prepare turns one call of a tool into a card awaiting the person.
// ErrInvalid says why it cannot be carried out; the tool then tells the
// assistant instead of a card being shown.
func (s *Service) Prepare(ctx context.Context, account, tool string, args []byte) (Card, error) {
	a, err := s.prepare(account, tool, args)
	if err != nil {
		return Card{}, err
	}
	a.card.ID, a.card.Tool, a.card.Status = newID(""), tool, CardAwaiting
	s.actionsMu.Lock()
	defer s.actionsMu.Unlock()
	s.prune()
	s.actions[a.card.ID] = a
	return a.card, nil
}

// check reports why a call could not be prepared, if it could not.
func (s *Service) check(account, tool string, args []byte) error {
	_, err := s.prepare(account, tool, args)
	return err
}

func (s *Service) prepare(account, tool string, args []byte) (*action, error) {
	if !accountPattern.MatchString(account) {
		return nil, ErrNotFound
	}
	a := &action{account: account, tool: tool, created: s.now()}
	var err error
	switch tool {
	case ToolSendLetters:
		err = s.prepareSendLetters(a, args)
	case ToolRecordDrop:
		err = s.prepareRecordDrop(a, args)
	case ToolReviewReply:
		err = s.prepareReview(a, args)
	case ToolWithdrawConsent:
		err = s.prepareWithdraw(a, args)
	case ToolSendAppeal:
		err = s.prepareSendAppeal(a, args)
	default:
		return nil, invalid("没有工具 %s", tool)
	}
	if err != nil {
		return nil, err
	}
	return a, nil
}

func (s *Service) prune() {
	now := s.now()
	for id, a := range s.actions {
		if a.card.Status == CardAwaiting && now.Sub(a.created) > grantLife {
			a.card.Status, a.decided = CardExpired, now
		}
		if a.card.Status == CardApproved && !a.used && now.Sub(a.decided) > approvedLife {
			a.card.Status = CardExpired
		}
		if !a.decided.IsZero() && now.Sub(a.decided) > keepDecided {
			delete(s.actions, id)
		}
	}
}

// Decide records the person's answer to a card, from their own signed-in
// session: approve grants the one call it shows; reject and expire end it.
func (s *Service) Decide(account, id, decision string) (Card, error) {
	s.actionsMu.Lock()
	defer s.actionsMu.Unlock()
	s.prune()
	a, ok := s.actions[id]
	if !ok || a.account != account {
		return Card{}, ErrNotFound
	}
	if decision == Expire && a.card.Status == CardApproved && !a.used {
		a.card.Status, a.decided = CardExpired, s.now()
		return a.card, nil
	}
	if a.card.Status != CardAwaiting {
		return a.card, ErrDecided
	}
	switch decision {
	case Approve:
		a.card.Status = CardApproved
	case Reject:
		a.card.Status = CardRejected
	case Expire:
		a.card.Status = CardExpired
	default:
		return Card{}, invalid("decision is approve, reject or expire")
	}
	a.decided = s.now()
	return a.card, nil
}

// CardOf returns a card as it is now.
func (s *Service) CardOf(account, id string) (Card, error) {
	s.actionsMu.Lock()
	defer s.actionsMu.Unlock()
	s.prune()
	a, ok := s.actions[id]
	if !ok || a.account != account {
		return Card{}, ErrNotFound
	}
	return a.card, nil
}

// Apply is the tool's own call: it carries out the card the person
// approved for exactly these arguments, once. attachment is the screenshot
// the MCP server read for cloak_record_drop. The answer is for the assistant.
func (s *Service) Apply(ctx context.Context, account, tool string, args, attachment []byte) string {
	into, ok := toolArgs(tool)
	if !ok {
		return "没有这个工具。"
	}
	digest, err := canonical(tool, args, into)
	if err != nil {
		return "没有执行：" + reason(err)
	}
	s.actionsMu.Lock()
	s.prune()
	var granted *action
	for _, a := range s.actions {
		if a.account == account && a.tool == tool && a.digest == digest && a.card.Status == CardApproved && !a.used {
			granted = a
			break
		}
	}
	if granted != nil {
		granted.used = true
	}
	s.actionsMu.Unlock()
	if granted == nil {
		// A call refused before any card was shown gets its reason.
		if err := s.check(account, tool, args); err != nil {
			return "没有执行：" + s.told(account, tool, err)
		}
		return "没有执行：本人没有在确认卡片上同意这一次操作，或者同意已经用过、过期了。"
	}
	// The card is made again from the state as it is now: what happens must
	// still be what the person saw, and a call the state no longer allows,
	// such as a letter another card sent meanwhile, is refused. The card's
	// own run then carries out what was shown, with its own checks of the
	// mailbox and the consent.
	fresh, err := s.prepare(account, tool, args)
	if err == nil && !sameCard(fresh.card, granted.card) {
		err = invalid("确认之后情况变了，现在要做的和卡片上的不一样：请重新确认")
	}
	if err != nil {
		s.actionsMu.Lock()
		granted.card.Status, granted.card.Result = CardFailed, reason(err)
		s.actionsMu.Unlock()
		return "没有执行：" + s.told(account, tool, err)
	}
	result, err := granted.run(ctx, attachment)
	s.actionsMu.Lock()
	defer s.actionsMu.Unlock()
	if err != nil {
		granted.card.Status, granted.card.Result = CardFailed, reason(err)
		return "没有做完：" + s.told(account, tool, err)
	}
	granted.card.Status, granted.card.Result = CardApplied, result
	if granted.told != "" {
		return granted.told
	}
	return result
}

// told is toldReason, with the error as it is in the log when the sentence
// leaves its words out.
func (s *Service) told(account, tool string, err error) string {
	words := toldReason(err)
	if words != reason(err) {
		s.logger.Warn("cloak call not carried out", "account", account, "tool", tool, "error", err)
	}
	return words
}

// sameCard says whether two cards show the same thing to be done.
func sameCard(a, b Card) bool {
	return a.Title == b.Title && slices.Equal(a.Items, b.Items)
}

func reason(err error) string {
	return strings.TrimPrefix(strings.TrimPrefix(err.Error(), ErrInvalid.Error()+": "), ErrNotFound.Error()+": ")
}

// privateError is an error whose words name the member's mailbox or quote
// its server: the member reads them on the card, and the assistant, whose
// model is in the cloud, is told a fixed sentence instead.
type privateError struct {
	err  error
	told string
}

func (e privateError) Error() string { return e.err.Error() }
func (e privateError) Unwrap() error { return e.err }

// toldReason is why a call was not carried out, for the assistant. Only a
// refusal of the cloak's own is told as it stands; any other error may hold
// a server's words or a path of the device.
func toldReason(err error) string {
	if private, ok := errors.AsType[privateError](err); ok {
		return private.told
	}
	if sending, ok := errors.AsType[sendError](err); ok {
		return troubleWords(mailTrouble(sending.err))
	}
	switch {
	case errors.Is(err, ErrInvalid), errors.Is(err, ErrNotFound):
		return reason(err)
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return "这次调用中断了"
	}
	return "斗篷出了问题，请稍后再试"
}

func (s *Service) prepareSendLetters(a *action, raw []byte) error {
	var args sendLettersArgs
	digest, err := canonical(a.tool, raw, &args)
	if err != nil {
		return err
	}
	a.digest = digest
	p, err := s.profileFor(a.account, args.Profile)
	if err != nil {
		return invalid("没有你能用的档案 %q", args.Profile)
	}
	switch {
	case !p.Active():
		return invalid("%s 的同意已经撤回，不能再发信", p.Name)
	case strings.EqualFold(p.State, "CA"):
		return invalid("%s 住在加州：这些经纪商都在加州登记册里，DROP 一次提交就覆盖它们。先走 DROP（cloak_guide）", p.Name)
	case len(args.Brokers) == 0:
		return invalid("brokers 至少要一家（cloak_brokers 列出名单）")
	case len(args.Brokers) > maxLetters:
		return invalid("一张卡最多 %d 封信", maxLetters)
	}
	m, err := s.mailbox(a.account)
	if err != nil {
		return invalid("还没有填发信用的邮箱：请在 A-NAS 的斗篷设置里填你自己的邮箱和应用专用密码")
	}
	_, sel, err := s.channel(p.State)
	if err != nil {
		return invalid("%v", err)
	}
	cases, err := s.cases(p.ID)
	if err != nil {
		return err
	}
	disclosed := []string{"name", "state_of_residence", "reply_address"}
	if m.DisplayName != "" {
		disclosed = append(disclosed, "sender_display_name")
	}
	var letters []Letter
	var notes, noEmail []string
	seen := map[string]bool{}
	for _, id := range args.Brokers {
		b := s.broker(id)
		if b == nil {
			return invalid("名单里没有 %q（cloak_brokers 列出名单）", id)
		}
		if seen[id] {
			continue
		}
		seen[id] = true
		if b.Channel != ChannelEmail {
			noEmail = append(noEmail, b.Name+"（"+BrokerTask{Channel: b.Channel, URL: b.RequestURL}.words()+"）")
			continue
		}
		if b.Note != "" {
			notes = append(notes, b.Name+"："+b.Note)
		}
		if c := cases[id]; c != nil && c.State != StateNew {
			if err := s.resendable(p.ID, c, b); err != nil {
				return err
			}
		}
		rendered, err := s.packs.Render(sel, b.Name, p.Name, p.Sender(), m.Address)
		if err != nil {
			return invalid("%v", err)
		}
		letters = append(letters, Letter{Broker: b.ID, BrokerName: b.Name, To: b.Email, CC: b.CC, From: m.Address, Subject: rendered.Subject,
			Body: rendered.Body, Pack: sel.Pack.ID, PackVer: sel.Pack.Version, Template: rendered.Template, Universal: sel.Universal,
			Disclosed: disclosed})
	}
	if len(noEmail) > 0 {
		return invalid("这几家不收邮件，要本人去它们的网页提交，斗篷不替人填表：%s。把它们从 brokers 里去掉再试", strings.Join(noEmail, "；"))
	}
	who := p.Name
	if p.Minor {
		who += "（以监护人的名义）"
	}
	a.card.Title = fmt.Sprintf("从 %s 发 %d 封删除信：%s", m.Address, len(letters), who)
	for _, l := range letters {
		a.card.Items = append(a.card.Items, letterItem(l))
	}
	channel, _, _ := s.channel(p.State)
	told := "信里只告诉经纪商：姓名、回信地址，引用州法时还有所在州。"
	if p.Minor {
		told = "信里只告诉经纪商：孩子的姓名、回信地址，写信的是监护人，引用州法时还有所在州。"
	}
	if m.DisplayName != "" {
		told += "发件人显示为“" + m.DisplayName + "”。"
	}
	a.card.Notes = append([]string{channel.Note, told,
		"收件地址 2026-12-14 按各家的隐私政策核对过，多数靠搜索摘要，还没在美国用浏览器复核。",
		"每封信的原文和发送记录都会存进账本。"}, notes...)
	a.run = func(ctx context.Context, _ []byte) (string, error) {
		return s.sendLetters(ctx, a, p, letters, m.Address, m.DisplayName)
	}
	return nil
}

// letterItem is a letter on its card: who it goes to and is copied to, and
// its full text.
func letterItem(l Letter) CardItem {
	label, head := l.BrokerName+" <"+l.To+">", "发件："+l.From
	if l.CC != "" {
		label += "，抄送 <" + l.CC + ">"
		head += "\n抄送：" + l.CC
	}
	return CardItem{Label: label, Text: head + "\n主题：" + l.Subject + "\n\n" + l.Body}
}

func (s *Service) sendLetters(ctx context.Context, a *action, p *Profile, letters []Letter, address, displayName string) (string, error) {
	m, err := s.mailbox(a.account)
	if err != nil {
		return "", invalid("发信用的邮箱已经删掉了")
	}
	if err := sameSender(m, address, displayName); err != nil {
		return "", err
	}
	current, err := s.profileFor(a.account, p.ID)
	if err != nil || !current.Active() {
		return "", invalid("%s 的同意已经撤回", p.Name)
	}
	defer s.lockLetters(a.account, p.ID)()
	var done, unanswered, maybe []string
	// failed are the letters not sent and why, told what the assistant hears
	// of them.
	var failed, told []string
	fail := func(letter Letter, why, toldWhy string) {
		failed = append(failed, letter.BrokerName+"（"+why+"）")
		told = append(told, letter.BrokerName+"（"+toldWhy+"）")
	}
	for i, letter := range letters {
		if err := s.throttle(ctx, a.account); err != nil {
			fail(letter, reason(err), toldReason(err))
			continue
		}
		// Consent withdrawn while the batch waited, for the lock or between
		// two letters, stops the letters not sent yet.
		if current, err := s.profileFor(a.account, p.ID); err != nil || !current.Active() {
			for _, rest := range letters[i:] {
				fail(rest, p.Name+" 的同意已经撤回", p.Name+" 的同意已经撤回")
			}
			break
		}
		cases, err := s.cases(p.ID)
		if err != nil {
			return "", err
		}
		if c := cases[letter.Broker]; c != nil && c.State != StateNew {
			if err := s.resendable(p.ID, c, s.broker(letter.Broker)); err != nil {
				fail(letter, "已经发过", "已经发过")
				continue
			}
		}
		err = s.deliver(ctx, a, p, m, letter, ResponseDue)
		var sendErr sendError
		switch {
		case err == nil:
			done = append(done, letter.BrokerName)
			continue
		case isUnanswered(err):
			// The rest may go the same way, and none of them could be sent
			// again: they stay as never sent.
			unanswered = append(unanswered, letter.BrokerName)
			for _, rest := range letters[i+1:] {
				fail(rest, "前一封没等到答复，没有寄", "前一封没等到答复，没有寄")
			}
		case errors.As(err, &sendErr):
			fail(letter, sendErr.err.Error(), toldReason(sendErr))
			if !errors.Is(sendErr.err, ErrMailAuth) {
				continue
			}
			// The password is as wrong for the rest.
			for _, rest := range letters[i+1:] {
				fail(rest, "邮箱不接受登录，没有寄", "邮箱不接受登录，没有寄")
			}
		default:
			// The ledger cannot be written: the rest of the batch would
			// fail the same way, so it waits.
			s.logger.Error("cloak letter not recorded", "profile", p.ID, "broker", letter.Broker, "error", err)
			rest := letters[i:]
			if _, ok := errors.AsType[unrecordedError](err); ok {
				maybe, rest = append(maybe, letter.BrokerName), letters[i+1:]
			}
			for _, r := range rest {
				fail(r, "账本写不进去，没有寄", "账本写不进去，没有寄")
			}
		}
		break
	}
	var result string
	if len(done) > 0 {
		result = fmt.Sprintf("已发出 %d 封：%s。", len(done), strings.Join(done, "、"))
	}
	if len(unanswered) > 0 {
		result += fmt.Sprintf(" 可能已发出 %d 封：%s（信交给了邮件服务器，没等到它的答复；账本里记作“可能已寄出”，不会再寄）。",
			len(unanswered), strings.Join(unanswered, "、"))
	}
	if len(maybe) > 0 {
		result += fmt.Sprintf(" 可能已发出 %d 封：%s（邮件服务器收下了，但没能记进账本；账本里记作“可能已寄出”，不会再寄）。",
			len(maybe), strings.Join(maybe, "、"))
	}
	forModel := result
	if len(failed) > 0 {
		unsent := " 没发出 %d 封：%s。"
		result += fmt.Sprintf(unsent, len(failed), strings.Join(failed, "；"))
		forModel += fmt.Sprintf(unsent, len(told), strings.Join(told, "；"))
	}
	result, forModel = strings.TrimSpace(result), strings.TrimSpace(forModel)
	if len(done)+len(unanswered)+len(maybe) == 0 {
		return "", privateError{errors.New(result), forModel}
	}
	a.told = forModel + " 回信会自动收进账本。"
	return result + " 回信会自动收进账本。", nil
}

// resendable allows a letter to a broker that already had one only when
// that letter bounced and the broker's address on the list has changed
// since: the same address would bounce again.
func (s *Service) resendable(profile string, c *Case, b *Broker) error {
	view := s.view(c, s.now())
	if c.State != StateBlocked || c.Outcome != "bounced" || c.Appealed || b == nil {
		return invalid("%s 已经发过（%s），不重发", view.BrokerName, view.Label)
	}
	events, err := s.events(profile)
	if err != nil {
		return err
	}
	if last := sentLetter(events, c.MessageID); last != nil && strings.EqualFold(last.To, b.Email) && strings.EqualFold(last.CC, b.CC) {
		return invalid("%s 的地址退信了，名单上还是同一个地址（%s），寄了也会退；名单换了地址才能重寄", b.Name, b.Email)
	}
	return nil
}

// sameSender refuses to send when the mailbox changed after the card showed
// it: the address and the name the member approved are the ones on the card.
func sameSender(m *Mailbox, address, displayName string) error {
	if !strings.EqualFold(m.Address, address) || m.DisplayName != displayName {
		return privateError{invalid("发信邮箱在卡片生成之后改过了（卡片上是 %s），没有发信；请重新生成卡片", address),
			"发信邮箱在卡片生成之后改过了，没有发信；请重新生成卡片"}
	}
	return nil
}

// sendError is a letter the mail server did not take: it did not go out,
// and the ledger takes its sending back.
type sendError struct{ err error }

func (e sendError) Error() string { return e.err.Error() }
func (e sendError) Unwrap() error { return e.err }

// unrecordedError is a letter the mail server took whose acceptance could
// not be recorded: the ledger keeps it as sending, which reads "可能已寄出".
type unrecordedError struct{ err error }

func (e unrecordedError) Error() string { return e.err.Error() }
func (e unrecordedError) Unwrap() error { return e.err }

// isUnanswered reports a letter that went to the mail server and got no
// answer: the ledger keeps it as sending too.
func isUnanswered(err error) bool {
	_, ok := errors.AsType[unansweredError](err)
	return ok
}

// deliver sends one letter from m with the due date due gives. It records
// the letter, its Message-ID and the message as evidence before the mail
// server sees it, so a letter that went out is never unrecorded, not even
// when anas-api stops in the middle; then it records the server's answer.
// Only a letter that surely did not go out is taken back: one whose answer
// never came stays as sending (unansweredError). Any error but that one and
// unrecordedError means nothing was sent. The caller holds lockLetters
// and has throttled.
func (s *Service) deliver(ctx context.Context, a *action, p *Profile, m *Mailbox, letter Letter, due func(*Pack, time.Time) time.Time) error {
	now := s.now().UTC()
	letter.MessageID = newMessageID(letter.From)
	message, err := compose(letter, m.DisplayName, now, letter.MessageID)
	if err != nil {
		return err
	}
	evidence, err := s.keepEvidence(p.ID, message, "eml", "letter")
	if err != nil {
		return err
	}
	// Until this returns the letter is on its way, not one that may have been
	// lost: nobody is asked to look for it.
	s.setOutgoing(letter.MessageID, true)
	defer s.setOutgoing(letter.MessageID, false)
	sending, _, err := s.record(p.ID, Event{Kind: EventLetterSending, By: a.account, Card: a.card.ID, Broker: letter.Broker,
		To: StateSubmitted, Letter: &letter, Evidence: evidence, Due: due(s.packs.Pack(letter.Pack), now), At: now})
	if err != nil {
		return err
	}
	err = s.transport.Send(ctx, m, letter.To, letter.CC, message)
	if isUnanswered(err) {
		s.countSent(a.account, now)
		s.logger.Warn("cloak letter unanswered by the mail server", "profile", p.ID, "broker", letter.Broker, "error", err)
		return err
	}
	if err != nil {
		if _, _, recordErr := s.record(p.ID, Event{Kind: EventLetterRefused, By: a.account, Card: a.card.ID, Broker: letter.Broker,
			Undoes: sending.Seq, Note: err.Error()}); recordErr != nil {
			s.logger.Error("cloak letter refusal not recorded", "profile", p.ID, "broker", letter.Broker, "error", recordErr)
		}
		return sendError{err}
	}
	s.countSent(a.account, now)
	if _, _, err := s.record(p.ID, Event{Kind: EventLetterAccepted, By: a.account, Card: a.card.ID, Broker: letter.Broker}); err != nil {
		return unrecordedError{err}
	}
	return nil
}

func (s *Service) prepareSendAppeal(a *action, raw []byte) error {
	var args sendAppealArgs
	digest, err := canonical(a.tool, raw, &args)
	if err != nil {
		return err
	}
	a.digest = digest
	p, err := s.profileFor(a.account, args.Profile)
	if err != nil {
		return invalid("没有你能用的档案 %q", args.Profile)
	}
	if !p.Active() {
		return invalid("%s 的同意已经撤回，不能再发信", p.Name)
	}
	b := s.broker(args.Broker)
	if b == nil {
		return invalid("名单里没有 %q（cloak_brokers 列出名单）", args.Broker)
	}
	cases, err := s.cases(p.ID)
	if err != nil {
		return err
	}
	c := cases[b.ID]
	switch {
	case c == nil || c.SentAt.IsZero():
		return invalid("还没有给 %s 寄过删除信", b.Name)
	case c.Appealed:
		return invalid("已经给 %s 寄过上诉信了，一家只上诉一次", b.Name)
	case c.Outcome != "rejected":
		return invalid("%s 没有拒绝（现在是：%s），不用上诉", b.Name, s.view(c, s.now()).Label)
	case !s.appealable(c):
		return invalid("给 %s 的信是自愿请求，或者所在州的法律没有上诉，不能按州法上诉", b.Name)
	}
	m, err := s.mailbox(a.account)
	if err != nil {
		return invalid("还没有填发信用的邮箱：请在 A-NAS 的斗篷设置里填你自己的邮箱和应用专用密码")
	}
	pack := s.packs.Pack(c.Pack)
	rendered, err := s.packs.RenderAppeal(pack, b.Name, p.Name, p.Sender(), m.Address, c.SentAt.UTC().Format(time.DateOnly))
	if err != nil {
		return invalid("%v", err)
	}
	disclosed := []string{"name", "state_of_residence", "reply_address"}
	if m.DisplayName != "" {
		disclosed = append(disclosed, "sender_display_name")
	}
	letter := Letter{Broker: b.ID, BrokerName: b.Name, To: b.Email, CC: b.CC, From: m.Address, Subject: rendered.Subject, Body: rendered.Body,
		Pack: pack.ID, PackVer: pack.Version, Template: rendered.Template, Disclosed: disclosed, Kind: LetterAppeal, InReplyTo: c.MessageID}
	who := p.Name
	if p.Minor {
		who += "（以监护人的名义）"
	}
	a.card.Title = fmt.Sprintf("从 %s 给 %s 寄上诉信：%s", m.Address, b.Name, who)
	a.card.Items = []CardItem{letterItem(letter)}
	r := pack.Clocks.Appeal.Response
	a.card.Notes = []string{
		fmt.Sprintf("按%s上诉：经纪商应在收到后 %d 天内书面答复。一家只上诉一次。", pack.Law.Name, r.Days),
		"上诉信接在原来那封信的邮件线程里，内容和原信一样只有姓名、所在州和回信地址。",
		"通道表来自 remove-your-data，未经律师审阅。上诉信的原文和发送记录都会存进账本。"}
	a.run = func(ctx context.Context, _ []byte) (string, error) {
		return s.sendAppeal(ctx, a, p, letter, m.Address, m.DisplayName)
	}
	return nil
}

func (s *Service) sendAppeal(ctx context.Context, a *action, p *Profile, letter Letter, address, displayName string) (string, error) {
	m, err := s.mailbox(a.account)
	if err != nil {
		return "", invalid("发信用的邮箱已经删掉了")
	}
	if err := sameSender(m, address, displayName); err != nil {
		return "", err
	}
	current, err := s.profileFor(a.account, p.ID)
	if err != nil || !current.Active() {
		return "", invalid("%s 的同意已经撤回", p.Name)
	}
	defer s.lockLetters(a.account, p.ID)()
	cases, err := s.cases(p.ID)
	if err != nil {
		return "", err
	}
	if c := cases[letter.Broker]; c == nil || !s.appealable(c) {
		return "", invalid("%s 的情况已经变了，没有寄上诉信", letter.BrokerName)
	}
	if err := s.throttle(ctx, a.account); err != nil {
		return "", err
	}
	if current, err := s.profileFor(a.account, p.ID); err != nil || !current.Active() {
		return "", invalid("%s 的同意已经撤回", p.Name)
	}
	if err := s.deliver(ctx, a, p, m, letter, AppealDue); err != nil {
		if isUnanswered(err) {
			return fmt.Sprintf("给 %s 的上诉信可能已寄出：信交给了邮件服务器，没等到它的答复；账本里记作“可能已寄出”，不会再寄。", letter.BrokerName), nil
		}
		if _, ok := errors.AsType[unrecordedError](err); ok {
			return fmt.Sprintf("给 %s 的上诉信可能已寄出：邮件服务器收下了，但没能记进账本；账本里记作“可能已寄出”，不会再寄。", letter.BrokerName), nil
		}
		return "", err
	}
	return fmt.Sprintf("已给 %s 寄出上诉信，回信会自动收进账本。", letter.BrokerName), nil
}

func (s *Service) setOutgoing(messageID string, is bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !is {
		delete(s.outgoing, messageID)
		return
	}
	s.outgoing[messageID] = true
}

// throttle waits out the gap since the mailbox's last letter and refuses
// past its daily limit. The caller holds
// lockLetters.
func (s *Service) throttle(ctx context.Context, account string) error {
	now := s.now()
	s.mu.Lock()
	recent := slices.DeleteFunc(s.sent[account], func(t time.Time) bool { return now.Sub(t) > 24*time.Hour })
	s.sent[account] = recent
	s.mu.Unlock()
	if len(recent) >= s.dailyLimit {
		return invalid("这个邮箱 24 小时内已经发了 %d 封，明天再发", len(recent))
	}
	if len(recent) > 0 {
		if wait := s.sendGap - now.Sub(recent[len(recent)-1]); wait > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(wait):
			}
		}
	}
	return nil
}

func (s *Service) countSent(account string, at time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sent[account] = append(s.sent[account], at)
}

func (s *Service) prepareRecordDrop(a *action, raw []byte) error {
	var args recordDropArgs
	digest, err := canonical(a.tool, raw, &args)
	if err != nil {
		return err
	}
	a.digest = digest
	p, err := s.profileFor(a.account, args.Profile)
	if err != nil {
		return invalid("没有你能用的档案 %q", args.Profile)
	}
	target, ok := dropStageState[args.Stage]
	switch {
	case !p.Active():
		return invalid("%s 的同意已经撤回", p.Name)
	case p.Minor:
		return invalid("未成年人能不能用 DROP 还没核实，本期不引导")
	case !strings.EqualFold(p.State, "CA"):
		return invalid("DROP 只给加州居民，%s 住在 %s", p.Name, StateName(p.State))
	case p.Account != a.account:
		return invalid("DROP 只能本人记")
	case !ok:
		return invalid("stage 是 started、submitted 或 status")
	case args.Stage != DropStarted && args.Screenshot == "":
		return invalid("提交和看状态都要一张截图（screenshot：个人空间里的图片路径）")
	case len(args.Note) > 2000:
		return invalid("说明太长")
	}
	cases, err := s.cases(p.ID)
	if err != nil {
		return err
	}
	from := StateNew
	if c := cases[dropCase]; c != nil {
		from = c.State
	}
	if !CanTransition(from, target) {
		return invalid("账本里 DROP 现在是 %s，不能直接记成 %s", from, args.Stage)
	}
	stageWords := map[string]string{DropStarted: "开始了（等身份核实）", DropSubmitted: "已提交", DropStatus: "看过状态"}
	a.card.Title = "记一笔加州 DROP：" + p.Name + " " + stageWords[args.Stage]
	a.card.Items = []CardItem{{"阶段", stageWords[args.Stage]}}
	if args.Screenshot != "" {
		a.card.Items = append(a.card.Items, CardItem{"截图", args.Screenshot})
	}
	if args.Note != "" {
		a.card.Items = append(a.card.Items, CardItem{"说明", args.Note})
	}
	if next := nextDropCheck(args.Stage, s.now()); !next.IsZero() {
		a.card.Notes = append(a.card.Notes, "下次提醒："+next.Format(time.DateOnly))
	}
	a.card.Notes = append(a.card.Notes, "截图存进这台 NAS 的账本，记 SHA-256；NAS 不登录 DROP，也不替你提交。")
	a.run = func(_ context.Context, attachment []byte) (string, error) {
		var evidence *Evidence
		if args.Screenshot != "" {
			ext, ok := imageType(attachment)
			if !ok {
				return "", invalid("截图要是 PNG、JPEG、WebP 或 PDF，不超过 10 MiB")
			}
			if evidence, err = s.keepEvidence(p.ID, attachment, ext, "drop_screenshot"); err != nil {
				return "", err
			}
		}
		now := s.now().UTC()
		_, c, err := s.record(p.ID, Event{Kind: EventDrop, By: a.account, Card: a.card.ID, Broker: dropCase, To: target, Note: args.Stage,
			Evidence: evidence, Due: nextDropCheck(args.Stage, now), At: now})
		if err != nil {
			return "", err
		}
		result := "已记进账本：DROP " + stageWords[args.Stage] + "。"
		if evidence != nil {
			result += " 截图 SHA-256 " + evidence.SHA256[:16] + "…。"
		}
		if !c.Due.IsZero() {
			result += " 下次提醒 " + c.Due.Format(time.DateOnly) + "。"
		}
		return result, nil
	}
	return nil
}

// imageType names a screenshot's type by its bytes.
func imageType(data []byte) (string, bool) {
	if len(data) == 0 || len(data) > maxScreenshot {
		return "", false
	}
	switch http.DetectContentType(data) {
	case "image/png":
		return "png", true
	case "image/jpeg":
		return "jpg", true
	case "image/webp":
		return "webp", true
	case "application/pdf":
		return "pdf", true
	}
	return "", false
}

func (s *Service) prepareReview(a *action, raw []byte) error {
	var args reviewReplyArgs
	digest, err := canonical(a.tool, raw, &args)
	if err != nil {
		return err
	}
	a.digest = digest
	p, err := s.profileFor(a.account, args.Profile)
	if err != nil {
		return invalid("没有你能用的档案 %q", args.Profile)
	}
	effect, known := replyEffect[args.Verdict]
	if !known && args.Verdict != ReplyNotBroker {
		return invalid("verdict 是 deleted、no_data、verification、needs_info、rejected、bounced、received 或 not_broker")
	}
	s.mu.Lock()
	events, err := s.ledger(p.ID).read()
	snap, snapErr := s.ledger(p.ID).cases()
	s.mu.Unlock()
	if err = errors.Join(err, snapErr); err != nil {
		return err
	}
	var reply *Reply
	var broker string
	for _, e := range events {
		if e.Kind == EventReply && e.Reply != nil && e.Reply.ID == args.Reply {
			reply, broker = e.Reply, e.Broker
		}
	}
	c := snap.Cases[broker]
	if reply == nil || c == nil || !slices.Contains(c.Review, args.Reply) {
		return invalid("没有待复核的回信 %q", args.Reply)
	}
	if known && effect.state != "" && !CanTransition(c.State, effect.state) {
		return invalid("账本里这家现在是 %s，不能记成 %s", c.State, args.Verdict)
	}
	verdictWords := map[string]string{ReplyDeleted: "已删", ReplyNoData: "没有我的资料", ReplyVerification: "要点确认链接",
		ReplyNeedsInfo: "要补材料", ReplyRejected: "拒绝", ReplyBounced: "退信", ReplyReceived: "只是收到回执", ReplyNotBroker: "不是这家经纪商的回信，不算数"}
	name := broker
	if b := s.broker(broker); b != nil {
		name = b.Name
	}
	a.card.Title = "复核一封回信：" + name
	a.card.Items = []CardItem{{"发件人", reply.From}, {"主题", reply.Subject}, {"摘要", reply.Snippet}, {"为什么要你看", reply.Why},
		{"记成", verdictWords[args.Verdict]}}
	if args.Note != "" {
		a.card.Items = append(a.card.Items, CardItem{"说明", args.Note})
	}
	a.run = func(context.Context, []byte) (string, error) {
		e := Event{Kind: EventReview, By: a.account, Card: a.card.ID, Broker: broker, Reply: reply, Note: args.Note}
		if known {
			e.To, e.Outcome = effect.state, effect.outcome
			if effect.state == "" && c.Outcome != "" {
				// A receipt does not hide what the broker said before.
				e.Outcome = ""
			}
		}
		if _, _, err := s.record(p.ID, e); err != nil {
			return "", err
		}
		return "已记下你的判断：" + verdictWords[args.Verdict] + "。", nil
	}
	return nil
}

func (s *Service) prepareWithdraw(a *action, raw []byte) error {
	var args withdrawArgs
	digest, err := canonical(a.tool, raw, &args)
	if err != nil {
		return err
	}
	a.digest = digest
	p, err := s.profileFor(a.account, args.Profile)
	if err != nil {
		return invalid("没有你能用的档案 %q", args.Profile)
	}
	if !p.Active() {
		return invalid("%s 的同意已经撤回了", p.Name)
	}
	a.card.Title = "撤回同意：" + p.Name
	a.card.Items = []CardItem{{"撤回后", "不再以 " + p.Name + " 的名义发任何信，也不再提醒。档案和账本留着，可以再次同意。"}}
	a.run = func(context.Context, []byte) (string, error) {
		s.mu.Lock()
		current, err := s.loadProfile(p.ID)
		if err == nil {
			now := s.now().UTC()
			current.Consent.Withdrawn = &now
			current.Updated = now
			err = s.saveProfile(current)
		}
		s.mu.Unlock()
		if err != nil {
			return "", err
		}
		if _, _, err := s.record(p.ID, Event{Kind: EventConsentWithdrawn, By: a.account, Card: a.card.ID}); err != nil {
			return "", err
		}
		return "已撤回 " + p.Name + " 的同意。", nil
	}
	return nil
}
