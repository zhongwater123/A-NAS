package cloak

import (
	"bytes"
	"io"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/emersion/go-message"
	_ "github.com/emersion/go-message/charset" // replies in other charsets
	"github.com/emersion/go-message/mail"
	"github.com/emersion/go-msgauth/authres"
	"golang.org/x/net/html"
	"golang.org/x/net/publicsuffix"
)

// Reply is a message that came back about a letter.
type Reply struct {
	ID        string `json:"id"`
	MessageID string `json:"message_id,omitempty"`
	From      string `json:"from"`
	Subject   string `json:"subject"`
	Date      string `json:"date,omitempty"`
	Kind      string `json:"kind"`
	// Verified says the reply was shown to come from the broker, or to
	// answer our letter, and Why says how, or why not.
	Verified bool   `json:"verified"`
	Why      string `json:"why"`
	// Reasons are why the person is asked to look, as fixed codes: Why
	// quotes the message's own headers, which its sender can write, so
	// only these reach the assistant's model (ReasonWords).
	Reasons []string `json:"reasons,omitempty"`
	Snippet string   `json:"snippet,omitempty"`
	// NeedsReview leaves the case as it was until the person judges the reply.
	NeedsReview bool `json:"needs_review,omitempty"`
}

// Reply kinds, by what a broker says.
const (
	ReplyDeleted      = "deleted"
	ReplyNoData       = "no_data"
	ReplyVerification = "verification"
	ReplyNeedsInfo    = "needs_info"
	ReplyRejected     = "rejected"
	ReplyBounced      = "bounced"
	ReplyReceived     = "received"
	ReplyUnknown      = "unknown"
	// ReplyNotBroker is only a person's verdict: the message is not about
	// the letter at all.
	ReplyNotBroker = "not_broker"
)

// replyEffect is what a reply of each kind does to its case. A receipt
// leaves the state as it is (the reply table in docs/architecture/cloak.md):
// a broker that acknowledges first may still ask for verification.
var replyEffect = map[string]struct{ state, outcome string }{
	ReplyDeleted:      {StateAwaitingProcessing, "deleted"},
	ReplyNoData:       {StateAwaitingProcessing, "no_data"},
	ReplyVerification: {StateVerificationPending, "verify_link"},
	ReplyNeedsInfo:    {StateHumanTask, "needs_info"},
	ReplyRejected:     {StateHumanTask, "rejected"},
	ReplyBounced:      {StateBlocked, "bounced"},
	ReplyReceived:     {"", "received"},
}

// parsedReply is what the inbox reader takes from a message.
type parsedReply struct {
	header     mail.Header
	from       string
	fromDomain string
	subject    string
	messageID  string
	refs       []string
	text       string
	// quoted is the letter a bounce returns: its headers name it, its words
	// are ours.
	quoted string
	// failed are the recipients a bounce's delivery report says failed.
	failed []string
}

func parseReply(raw []byte) (parsedReply, error) {
	r, err := mail.CreateReader(bytes.NewReader(raw))
	if err != nil && !message.IsUnknownCharset(err) && !message.IsUnknownEncoding(err) {
		return parsedReply{}, err
	}
	p := fromHeader(r.Header)
	var plain, rich, status, quoted string
	for {
		part, err := r.NextPart()
		if err != nil {
			break
		}
		// A part sent as an attachment, such as a PDF, comes with an
		// AttachmentHeader, and so do a bounce's report and returned letter;
		// of the attachments only those are read.
		var contentType string
		attachment := false
		switch h := part.Header.(type) {
		case *mail.InlineHeader:
			contentType, _, _ = h.ContentType()
		case *mail.AttachmentHeader:
			contentType, _, _ = h.ContentType()
			attachment = true
		}
		bounced := contentType == "message/rfc822" || contentType == "text/rfc822-headers" || contentType == "message/delivery-status"
		if attachment && !bounced {
			continue
		}
		content, _ := io.ReadAll(io.LimitReader(part.Body, 1<<20))
		switch {
		case contentType == "message/rfc822" || contentType == "text/rfc822-headers":
			// A bounce returns our letter, or its headers: they name its
			// Message-ID, but its words are not the answer's.
			quoted += "\n" + string(content)
		case contentType == "message/delivery-status":
			status += "\n" + string(content)
		case contentType == "text/plain" && plain == "":
			plain = string(content)
		case contentType == "text/html" && rich == "":
			rich = htmlText(content)
		}
	}
	p.text = plain
	if strings.TrimSpace(plain) == "" {
		p.text = rich
	}
	p.text, p.quoted = strings.ToValidUTF8(p.text+status, "�"), strings.ToValidUTF8(quoted, "�")
	p.failed = failedRecipients(status)
	return p, nil
}

var (
	reportBlock    = regexp.MustCompile(`\r?\n[ \t]*\r?\n`)
	finalRecipient = regexp.MustCompile(`(?im)^final-recipient:\s*rfc822\s*;\s*<?([^\s<>]+@[^\s<>]+)>?`)
	reportAction   = regexp.MustCompile(`(?im)^action:\s*(\S+)`)
)

// failedRecipients are the addresses a delivery report (RFC 3464) says
// failed: each recipient has its own block, and one that was only delayed
// or relayed is not a failure.
func failedRecipients(status string) []string {
	var out []string
	for _, block := range reportBlock.Split(status, -1) {
		m := finalRecipient.FindStringSubmatch(block)
		if m == nil {
			continue
		}
		if a := reportAction.FindStringSubmatch(block); a != nil && !strings.EqualFold(a[1], "failed") {
			continue
		}
		out = append(out, strings.ToLower(m[1]))
	}
	return out
}

// copyBounced says whether a bounce of a letter with a copy came back from
// the copy alone, so the letter itself reached the broker, or whether it
// cannot be told which address failed. The delivery report decides; a
// bounce without one is read for the two addresses.
func copyBounced(p parsedReply, letter *Letter) (copyOnly, unclear bool) {
	if letter == nil || letter.CC == "" {
		return false, false
	}
	to, cc := strings.ToLower(letter.To), strings.ToLower(letter.CC)
	failed := p.failed
	if len(failed) == 0 {
		text := strings.ToLower(p.text)
		for _, address := range []string{to, cc} {
			if strings.Contains(text, address) {
				failed = append(failed, address)
			}
		}
	}
	toFailed, ccFailed := slices.Contains(failed, to), slices.Contains(failed, cc)
	return ccFailed && !toFailed, !ccFailed && !toFailed
}

// fromHeader takes what a reply is matched by from its header.
func fromHeader(h mail.Header) parsedReply {
	p := parsedReply{header: h}
	if from, err := h.AddressList("From"); err == nil && len(from) > 0 {
		p.from = strings.ToLower(from[0].Address)
		_, p.fromDomain, _ = strings.Cut(p.from, "@")
	}
	p.subject, _ = h.Subject()
	p.messageID, _ = h.MessageID()
	for _, key := range []string{"In-Reply-To", "References"} {
		ids, _ := h.MsgIDList(key)
		p.refs = append(p.refs, ids...)
	}
	return p
}

// htmlText is the text of an HTML part, without markup.
func htmlText(content []byte) string {
	tokens := html.NewTokenizer(bytes.NewReader(content))
	var b strings.Builder
	skip := 0
	for {
		switch tokens.Next() {
		case html.ErrorToken:
			return b.String()
		case html.StartTagToken:
			name, _ := tokens.TagName()
			if string(name) == "script" || string(name) == "style" {
				skip++
			}
		case html.EndTagToken:
			name, _ := tokens.TagName()
			if (string(name) == "script" || string(name) == "style") && skip > 0 {
				skip--
			}
			b.WriteByte(' ')
		case html.TextToken:
			if skip == 0 {
				b.Write(tokens.Text())
			}
		}
	}
}

// verify decides whether a reply is real, after delistd's rule (its code is
// not used): the receiving server's topmost Authentication-Results shows
// DMARC passing, or DKIM passing for a domain aligned with From; or the
// reply quotes the Message-ID of a letter we sent. trusted, when set, is
// the only authserv-id believed.
func verify(p parsedReply, sent map[string]bool, trusted string) (bool, string, string) {
	verdict, why, reason := serverVerdict(p, trusted)
	threaded := false
	// A Message-ID is random and only the broker saw it, so a message that
	// names one answers our letter, in its headers or quoted in its text as
	// a bounce does.
	for _, ref := range append(p.refs, quotedIDs(p.text+"\n"+p.quoted, sent)...) {
		if sent[ref] {
			threaded = true
			break
		}
	}
	switch {
	case verdict == authPass:
		return true, why, ""
	case verdict == authFail && threaded:
		// The provider says the sender is not who it claims; a forged
		// "deleted" would have the family believe it is gone, so the
		// person looks first even when the letter is quoted.
		return false, why + "；它虽然引用了原信的 Message-ID，也要你看一眼", reason
	case verdict == authFail:
		return false, why, reason
	case threaded:
		// Without the provider's DMARC verdict the quoted Message-ID is
		// what shows it answers our letter.
		return true, "回信引用了原信的 Message-ID", ""
	}
	return false, why, reason
}

// Why a reply waits for the person, in words of A-NAS's own, the same for
// every message: what reaches the assistant's model.
const (
	ReasonNoAuth           = "no_auth"
	ReasonNotProvider      = "not_provider"
	ReasonUnbelievedResult = "unbelieved_result"
	ReasonDMARCFail        = "dmarc_fail"
	ReasonCopyUnclear      = "copy_unclear"
	ReasonUnknownKind      = "unknown_kind"
	ReasonAmbiguous        = "ambiguous"
	ReasonState            = "state"
	ReasonUnkept           = "unkept"
)

var reasonWords = map[string]string{
	ReasonNoAuth:           "收件服务器没有给出能确认发件人的验证结果",
	ReasonNotProvider:      "最上面那条发件验证不是本人的邮箱服务商写的",
	ReasonUnbelievedResult: "发件验证写着通过，但邮箱设置里没填信任的验证服务器，分不出真假",
	ReasonDMARCFail:        "本人的邮箱服务商判定发件人验证没有通过，可能是冒充的",
	ReasonCopyUnclear:      "这是一封退信，分不出退回的是收件地址还是抄送地址",
	ReasonUnknownKind:      "看不出是哪一种回复",
	ReasonAmbiguous:        "同一家有几封信在途，分不出它回的是哪一封",
	ReasonState:            "照它说的记，和账本里这家现在的状态接不上",
	ReasonUnkept:           "回信太大或存的邮件已满，只记了信头，原信在本人的邮箱里",
}

// ReasonWords says why a reply waits, for the assistant: fixed sentences,
// never a word of the message. A reply recorded before the reasons were
// kept says only that the person should look.
func ReasonWords(reasons []string) string {
	var out []string
	for _, r := range reasons {
		if words, ok := reasonWords[r]; ok {
			out = append(out, words)
		}
	}
	if len(out) == 0 {
		return "要本人看过原信再判断"
	}
	return strings.Join(out, "；")
}

// What the member's provider found of a reply's sender.
const (
	authNone = iota // no DMARC verdict: no header, none, temperror, permerror …
	authPass        // DMARC passed, or DKIM passed for the sender's domain
	authFail        // DMARC failed
)

// serverVerdict reads the Authentication-Results the receiving server put on
// top; lower ones may be the sender's own words. Without the name the
// member's provider writes there, the top header may as well be the
// sender's: its pass is not believed, while its fail still has the person
// look.
func serverVerdict(p parsedReply, trusted string) (int, string, string) {
	fields := p.header.FieldsByKey("Authentication-Results")
	if !fields.Next() {
		return authNone, "没有收件服务器的发件验证（Authentication-Results）", ReasonNoAuth
	}
	value, err := fields.Text()
	if err != nil {
		return authNone, "收件服务器的发件验证看不懂", ReasonNoAuth
	}
	id, results, err := authres.Parse(value)
	if err != nil {
		return authNone, "收件服务器的发件验证看不懂", ReasonNoAuth
	}
	if trusted != "" && !strings.EqualFold(id, trusted) {
		return authNone, "最上面的发件验证不是你的邮箱服务商写的（" + id + "）", ReasonNotProvider
	}
	// A DMARC failure decides, whatever else passed: it is the provider's own
	// verdict on the sender, and DKIM alone is read only where there is none.
	failed, passed := false, ""
	for _, result := range results {
		switch r := result.(type) {
		case *authres.DMARCResult:
			switch r.Value {
			case authres.ResultPass:
				passed = "DMARC 通过（" + id + "）"
			case authres.ResultFail:
				failed = true
			}
		case *authres.DKIMResult:
			if passed == "" && r.Value == authres.ResultPass && aligned(r.Domain, p.fromDomain) {
				passed = "DKIM 通过且签名域 " + r.Domain + " 与发件域对齐（" + id + "）"
			}
		}
	}
	switch {
	case failed:
		return authFail, "你的邮箱服务商判定 DMARC 没有通过，可能是冒充的（" + id + "）", ReasonDMARCFail
	case passed != "" && trusted == "":
		return authNone, untrustedPass(id), ReasonUnbelievedResult
	case passed != "":
		return authPass, passed, ""
	}
	return authNone, "发件验证没有通过（" + id + "）", ReasonNoAuth
}

func untrustedPass(id string) string {
	return "最上面的发件验证写着通过（" + id + "），但邮箱设置里没有填信任的验证服务器，分不出是不是服务商写的"
}

// aligned reports DMARC's relaxed alignment (RFC 7489, section 3.1): both
// domains belong to the same organizational domain.
func aligned(signer, from string) bool {
	org := orgDomain(signer)
	return org != "" && org == orgDomain(from)
}

// orgDomain is the organizational domain of a mail domain by the public
// suffix list; empty for a name that has none, such as a public suffix.
func orgDomain(domain string) string {
	org, err := publicsuffix.EffectiveTLDPlusOne(strings.ToLower(strings.TrimSuffix(domain, ".")))
	if err != nil {
		return ""
	}
	return org
}

// within reports whether a sender's domain is domain or under it.
func within(sender, domain string) bool {
	sender, domain = strings.ToLower(strings.TrimSuffix(sender, ".")), strings.ToLower(domain)
	return domain != "" && (sender == domain || strings.HasSuffix(sender, "."+domain))
}

// The rules a reply's subject and text are matched against, first match
// first. They are A-NAS's own, after delistd's approach of plain patterns
// and no model.
var replyRules = []struct {
	kind  string
	match *regexp.Regexp
}{
	{ReplyBounced, regexp.MustCompile(`(?i)undeliverable|delivery status notification|failure notice|returned mail|delivery has failed|mail delivery (failed|subsystem)|address not found|user unknown|no such user`)},
	{ReplyVerification, regexp.MustCompile(`(?i)(verify|confirm) your (email|e-mail|request|identity)|click (on )?(the )?(link|button)( below)? to (verify|confirm)|confirmation link|verification link`)},
	{ReplyNeedsInfo, regexp.MustCompile(`(?i)additional information|please provide|we need more information|unable to (locate|identify|verify) (you|your identity)|(complete|use|submit (your request )?(via|through|using)) (our|the) (web ?form|form|portal)|cannot (process|accept) (requests? )?(sent )?(by|via) email`)},
	{ReplyRejected, regexp.MustCompile(`(?i)(not|unable to) (able to )?(honor|comply with|fulfill) (your|this) request|(request|it) (is|was|has been) (declined|denied)|we (decline|deny)|not subject to|(is|are) exempt`)},
	{ReplyNoData, regexp.MustCompile(`(?i)no (personal )?(information|data|records?) (about|on|for|associated with|matching) you|(did not|could not|unable to|were unable to) (find|locate) any (records?|information|data)|not (in|found in) our (database|records|systems)|no matching records`)},
	{ReplyDeleted, regexp.MustCompile(`(?i)(has|have) been (deleted|removed|suppressed|opted out)|we (have )?(deleted|removed|suppressed)|successfully (deleted|removed|opted out)|(deletion|removal|opt-out) (request )?(is|was|has been) (complete|completed|processed)`)},
	{ReplyReceived, regexp.MustCompile(`(?i)(we have|we've) received your (request|email|message)|this is an? (automatic|automated) (reply|response)|acknowledg|ticket (number|#|id)|request (number|id|#)`)},
}

func classify(p parsedReply) string {
	if strings.HasPrefix(p.from, "mailer-daemon@") || strings.HasPrefix(p.from, "postmaster@") {
		return ReplyBounced
	}
	text := p.subject + "\n" + authored(p.text)
	for _, rule := range replyRules {
		if rule.match.MatchString(text) {
			return rule.kind
		}
	}
	return ReplyUnknown
}

// quoteStart is where a reply's quoted history begins: a line quoted with
// ">", "On … wrote:" (whose date may wrap the line), or Outlook's
// "-----Original Message-----", underscore rule or "From: … Sent:" block.
var quoteStart = regexp.MustCompile(`(?im)^(>|-{2,} *original message *-{2,}|_{10,}\s*$|from:\s.*\n\s*(sent|date):\s|on\s.{1,200}(\n.{0,200})?\swrote:\s*$)`)

// authored is what the sender wrote above the quoted history, so that our
// letter or an older answer in the thread does not decide what this one
// says. A message that starts with the quote is taken whole.
func authored(text string) string {
	if loc := quoteStart.FindStringIndex(text); loc != nil && strings.TrimSpace(text[:loc[0]]) != "" {
		return text[:loc[0]]
	}
	return text
}

func snippet(text string) string {
	text = strings.Join(strings.Fields(text), " ")
	if utf8.RuneCountInString(text) > 300 {
		return string([]rune(text)[:300]) + "…"
	}
	return text
}

// quotedIDs are the Message-IDs of ours a message's text names, as a bounce
// quotes the letter it returns.
func quotedIDs(text string, sent map[string]bool) []string {
	var ids []string
	for id := range sent {
		if strings.Contains(text, id) {
			ids = append(ids, id)
		}
	}
	return ids
}

// headerOnly reads the header fields the inbox reader fetched first.
func headerOnly(raw []byte) mail.Header {
	entity, _ := message.Read(bytes.NewReader(append(bytes.TrimRight(raw, "\r\n"), "\r\n\r\n"...)))
	if entity == nil {
		return mail.Header{}
	}
	return mail.Header{Header: entity.Header}
}
