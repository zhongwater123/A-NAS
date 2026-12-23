// Package cloak is the first phase of the cloak (隐形斗篷): the household's
// NAS works the legal channels for removing each member from US data
// brokers. A Californian is guided through DROP and their screenshots are
// kept; members of other states send a deletion letter worded after their
// state's law from their own mailbox, and the replies are read back,
// judged and recorded. Every profile change and every letter waits for the
// person's own confirmation card. docs/architecture/cloak.md has the design.
//
// The package knows nothing of HTTP: internal/cloakapi serves it to the
// member's assistant and to the web.
package cloak

import (
	"context"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/zhongwater123/A-NAS/internal/atomicfile"
	"golang.org/x/sync/singleflight"
)

var (
	// ErrNotFound: no such profile, broker, reply, card or mailbox for this member.
	ErrNotFound = errors.New("not found")
	// ErrInvalid: the request cannot be carried out as asked; the message says why.
	ErrInvalid = errors.New("invalid")
	// ErrDecided: the card was decided already.
	ErrDecided = errors.New("already decided")
)

// accountPattern is what an A-NAS account name looks like (a Linux user name).
var accountPattern = regexp.MustCompile(`^[a-z_][a-z0-9_-]{0,31}$`)

//go:embed brokers.json
var brokerFile embed.FS

// Broker is a data broker letters can go to.
type Broker struct {
	ID                     string   `json:"id"`
	RegistryID             string   `json:"registry_id"`
	Name                   string   `json:"name"`
	DBA                    string   `json:"dba,omitempty"`
	Website                string   `json:"website"`
	Email                  string   `json:"email"`
	PrivacyURL             string   `json:"privacy_url"`
	Domains                []string `json:"domains"`
	RequestAddressVerified bool     `json:"request_address_verified"`
	// Channel is how the broker takes deletion requests: only ChannelEmail
	// brokers get letters; the others are a task for the person, at
	// RequestURL.
	Channel    string `json:"channel"`
	RequestURL string `json:"request_url,omitempty"`
	// CC is a second address a letter is copied to.
	CC string `json:"cc,omitempty"`
	// RequestAddressChecked says when and how the address or channel was
	// checked against the broker's own privacy policy.
	RequestAddressChecked string `json:"request_address_checked,omitempty"`
	// Note is what the person should know before writing or going there.
	Note string `json:"note,omitempty"`
}

// How brokers take deletion requests.
const (
	ChannelEmail  = "email"
	ChannelForm   = "form"
	ChannelPortal = "portal"
	ChannelPhone  = "phone"
)

var channelWords = map[string]string{ChannelForm: "网页表单", ChannelPortal: "隐私门户", ChannelPhone: "电话"}

// checkBrokers refuses a list whose channels are not ones the cloak knows:
// email brokers need an address, the others a page over HTTPS.
func checkBrokers(brokers []Broker) error {
	for _, b := range brokers {
		switch {
		case b.Channel == ChannelEmail && !emailPattern.MatchString(b.Email):
			return fmt.Errorf("%s: an email broker needs an address", b.ID)
		case b.CC != "" && !emailPattern.MatchString(b.CC):
			return fmt.Errorf("%s: cc %q is not an address", b.ID, b.CC)
		case b.Channel == ChannelForm || b.Channel == ChannelPortal:
			if !strings.HasPrefix(b.RequestURL, "https://") {
				return fmt.Errorf("%s: a %s broker needs its https request_url", b.ID, b.Channel)
			}
		case b.Channel != ChannelEmail && b.Channel != ChannelPhone:
			return fmt.Errorf("%s: unknown channel %q", b.ID, b.Channel)
		}
	}
	return nil
}

// BrokerSource is where the broker list came from.
type BrokerSource struct {
	Title     string `json:"title"`
	URL       string `json:"url"`
	Retrieved string `json:"retrieved"`
	Checked   string `json:"checked,omitempty"`
	SHA256    string `json:"sha256"`
	Note      string `json:"note"`
}

// Options configures a Service.
type Options struct {
	// Dir holds everything the cloak keeps; it is created 0700.
	Dir string
	// ChildProfiles lets a guardian make a new profile for a minor. The
	// first trial leaves it off (NoChildProfiles says why); profiles made
	// before stay as they are.
	ChildProfiles bool
	// Now is the clock; time.Now when nil.
	Now func() time.Time
	// Transport reaches members' mail servers.
	Transport Transport
	// SendGap is the least time between two letters from one mailbox; 2
	// seconds when zero (delistd's rate_limit_ms).
	SendGap time.Duration
	// DailyLimit bounds one mailbox's letters in a rolling 24 hours; 450
	// when zero (delistd's daily_send_limit).
	DailyLimit int
	// ReplyLimit is the largest reply downloaded and kept, 10 MiB when zero;
	// EvidenceQuota bounds the mail and screenshots one profile keeps,
	// 256 MiB when zero.
	ReplyLimit    int64
	EvidenceQuota int64
	Logger        *slog.Logger
}

// Service is the cloak of one NAS.
type Service struct {
	dir          string
	now          func() time.Time
	packs        *Packs
	brokers      []Broker
	brokerSource BrokerSource
	transport    Transport
	sendGap      time.Duration
	dailyLimit   int
	logger       *slog.Logger
	// replyLimit and evidenceQuota bound what replies take of the disk.
	replyLimit, evidenceQuota int64
	childProfiles             bool
	// parse reads a reply: parseReply, unless a test makes it fail.
	parse func([]byte) (parsedReply, error)

	// mu guards the files under dir, sent, each mailbox's recent letters, and
	// outgoing, the Message-IDs of the letters being sent now.
	mu       sync.Mutex
	sent     map[string][]time.Time
	outgoing map[string]bool
	// actionsMu guards actions, the cards awaiting or decided.
	actionsMu sync.Mutex
	actions   map[string]*action
	// sending holds the letters of one mailbox and of one profile together
	// (lockLetters), reading the reads of one inbox; both are taken before mu.
	sending, reading locks
	// noticesMu makes reading what waits and writing what the desktop was
	// told one step, so an older mark cannot drop a newer one. Taken before mu.
	noticesMu sync.Mutex
	// afterNoticeSnapshot, set only by tests, runs between the two.
	afterNoticeSnapshot func()
	// checks runs one mailbox check per account at a time.
	checks singleflight.Group
}

// New opens the cloak kept in options.Dir.
func New(options Options) (*Service, error) {
	if options.Dir == "" {
		return nil, errors.New("cloak: no directory")
	}
	if err := os.MkdirAll(options.Dir, 0o700); err != nil {
		return nil, err
	}
	packs, err := LoadPacks()
	if err != nil {
		return nil, err
	}
	data, err := brokerFile.ReadFile("brokers.json")
	if err != nil {
		return nil, err
	}
	var list struct {
		Source  BrokerSource `json:"source"`
		Brokers []Broker     `json:"brokers"`
	}
	if err := json.Unmarshal(data, &list); err != nil {
		return nil, fmt.Errorf("brokers.json: %w", err)
	}
	if err := checkBrokers(list.Brokers); err != nil {
		return nil, fmt.Errorf("brokers.json: %w", err)
	}
	s := &Service{dir: options.Dir, now: options.Now, packs: packs, brokers: list.Brokers, brokerSource: list.Source,
		transport: options.Transport, sendGap: options.SendGap, dailyLimit: options.DailyLimit, logger: options.Logger,
		actions: map[string]*action{}, sent: map[string][]time.Time{}, outgoing: map[string]bool{}, replyLimit: options.ReplyLimit, evidenceQuota: options.EvidenceQuota,
		childProfiles: options.ChildProfiles, parse: parseReply}
	if s.now == nil {
		s.now = time.Now
	}
	if s.sendGap == 0 {
		s.sendGap = 2 * time.Second
	}
	if s.replyLimit == 0 {
		s.replyLimit = 10 << 20
	}
	if s.evidenceQuota == 0 {
		s.evidenceQuota = 256 << 20
	}
	if s.dailyLimit == 0 {
		s.dailyLimit = 450
	}
	if s.logger == nil {
		s.logger = slog.Default()
	}
	return s, nil
}

func (s *Service) broker(id string) *Broker {
	for i := range s.brokers {
		if s.brokers[i].ID == id {
			return &s.brokers[i]
		}
	}
	return nil
}

// Brokers lists the brokers letters can go to and where the list came from.
func (s *Service) Brokers() ([]Broker, BrokerSource) { return slices.Clone(s.brokers), s.brokerSource }

func (s *Service) ledger(profile string) ledgerFiles {
	return ledgerFiles{dir: filepath.Join(s.dir, "ledger", profile)}
}

// record appends an event to a person's ledger.
func (s *Service) record(profile string, e Event) (Event, *Case, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if e.At.IsZero() {
		e.At = s.now().UTC()
	}
	return s.ledger(profile).append(e)
}

func (s *Service) cases(profile string) (map[string]*Case, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	snap, err := s.ledger(profile).cases()
	for _, c := range snap.Cases {
		c.Outgoing = c.Unconfirmed && s.outgoing[c.MessageID]
	}
	return snap.Cases, err
}

// Events returns a person's whole ledger, for a member who may see it.
func (s *Service) Events(account, profileRef string) ([]Event, error) {
	p, err := s.profileFor(account, profileRef)
	if err != nil {
		return nil, err
	}
	return s.events(p.ID)
}

func (s *Service) events(profile string) ([]Event, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ledger(profile).read()
}

// keepEvidence stores a file once, named by its SHA-256.
func (s *Service) keepEvidence(profile string, data []byte, ext, kind string) (*Evidence, error) {
	sum := sha256.Sum256(data)
	name := hex.EncodeToString(sum[:]) + "." + ext
	dir := filepath.Join(s.dir, "evidence", profile)
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	target := filepath.Join(dir, name)
	if _, err := os.Stat(target); errors.Is(err, os.ErrNotExist) {
		if err := atomicfile.Write(target, data, 0o600); err != nil {
			return nil, err
		}
	} else if err != nil {
		return nil, err
	}
	return &Evidence{SHA256: hex.EncodeToString(sum[:]), Path: filepath.ToSlash(filepath.Join("evidence", profile, name)), Type: kind, Size: int64(len(data))}, nil
}

// Channel is how a person's requests go, for the status.
type Channel struct {
	Pack        string   `json:"pack"`
	PackVersion string   `json:"pack_version"`
	Law         string   `json:"law,omitempty"`
	Citation    string   `json:"citation,omitempty"`
	Universal   bool     `json:"universal"`
	Reason      string   `json:"reason"`
	DropFirst   bool     `json:"drop_first,omitempty"`
	VerifiedOn  string   `json:"verified_on"`
	ReviewBy    string   `json:"review_by"`
	LegalReview bool     `json:"legal_review"`
	Warnings    []string `json:"warnings,omitempty"`
	Note        string   `json:"note"`
}

func (s *Service) channel(state string) (Channel, Selection, error) {
	sel, err := s.packs.Select(state, s.now(), s.now())
	if err != nil {
		return Channel{}, Selection{}, err
	}
	c := Channel{Pack: sel.Pack.ID, PackVersion: sel.Pack.Version, Universal: sel.Universal, Reason: sel.Reason,
		VerifiedOn: sel.Pack.VerifiedOn, ReviewBy: sel.Pack.ReviewBy, LegalReview: sel.Pack.Reviewer.LegalReview, Warnings: sel.Warnings,
		DropFirst: sel.Pack.Route != nil && *sel.Pack.Route == "drop_first"}
	if sel.Pack.Law != nil {
		c.Law, c.Citation = sel.Pack.Law.Name, sel.Pack.Law.Citation
	}
	switch {
	case sel.Universal:
		c.Note = StateName(state) + "没有可用的州法包，信按自愿请求写，不引用法律，也没有法定期限。"
	default:
		c.Note = "信按" + c.Law + "写。"
	}
	if !c.LegalReview {
		c.Note += "通道表来自 remove-your-data，未经律师审阅。"
	}
	return c, sel, nil
}

// CaseView is one case as the status and the assistant show it.
type CaseView struct {
	Broker     string    `json:"broker"`
	BrokerName string    `json:"broker_name"`
	State      string    `json:"state"`
	Label      string    `json:"label"`
	Outcome    string    `json:"outcome,omitempty"`
	SentAt     time.Time `json:"sent_at,omitzero"`
	Due        time.Time `json:"due,omitzero"`
	Overdue    bool      `json:"overdue,omitempty"`
	Review     []string  `json:"review,omitempty"`
	// Pending are the replies in Review, enough of each to judge it by.
	Pending   []PendingReply `json:"pending,omitempty"`
	Updated   time.Time      `json:"updated"`
	NextCheck time.Time      `json:"next_check,omitzero"`
	DropStage string         `json:"drop_stage,omitempty"`
}

// PendingReply is a reply waiting for the person's judgment, as much of it
// as they need before they give it with cloak_review_reply.
type PendingReply struct {
	ID      string `json:"id"`
	From    string `json:"from"`
	Subject string `json:"subject"`
	Date    string `json:"date,omitempty"`
	Snippet string `json:"snippet,omitempty"`
	Why     string `json:"why"`
	// Reasons are Why as fixed codes, all of it the assistant is told.
	Reasons []string `json:"reasons,omitempty"`
}

// replies maps the replies in a person's ledger by ID.
func (s *Service) replies(profile string) (map[string]*Reply, error) {
	s.mu.Lock()
	events, err := s.ledger(profile).read()
	s.mu.Unlock()
	if err != nil {
		return nil, err
	}
	out := map[string]*Reply{}
	for _, e := range events {
		if e.Reply != nil {
			out[e.Reply.ID] = e.Reply
		}
	}
	return out, nil
}

var outcomeLabels = map[string]string{
	"deleted":     "已删（经纪商回报）",
	"no_data":     "没有你的资料",
	"verify_link": "等你点确认链接",
	"needs_info":  "要补材料",
	"rejected":    "拒绝",
	"bounced":     "地址不通",
	"received":    "对方已收到，等处理",
	// What the member said they did (done.go).
	"link_clicked":   "你点过确认链接，等处理",
	"form_submitted": "你在它的网页提交过，等回信",
	"info_sent":      "你补过材料，等回信",
	"not_doing":      "你决定不办",
}

// awaitsBroker are the outcomes after which the next word is the broker's:
// past its deadline such a case is overdue. Every other outcome is an answer
// or waits for the member.
var awaitsBroker = map[string]bool{"": true, "received": true, "form_submitted": true, "link_clicked": true, "info_sent": true}

var dropLabels = map[string]string{
	DropStarted:   "DROP 开始了，等你完成身份核实并提交",
	DropSubmitted: "DROP 已提交，等经纪商处理",
	DropStatus:    "DROP 看过状态，等下一轮",
}

func (s *Service) view(c *Case, now time.Time) CaseView {
	v := CaseView{Broker: c.Broker, State: c.State, Outcome: c.Outcome, SentAt: c.SentAt, Due: c.Due, Review: c.Review,
		Updated: c.Updated, DropStage: c.DropStage}
	if c.Broker == dropCase {
		v.BrokerName = "加州 DROP（覆盖全部登记的经纪商）"
		v.Label = dropLabels[c.DropStage]
		v.NextCheck, v.Due = c.Due, time.Time{}
		if !c.Due.IsZero() && !now.Before(c.Due) {
			v.Overdue = true
			v.Label += "；该回 DROP 看看了"
		}
		return v
	}
	if b := s.broker(c.Broker); b != nil {
		v.BrokerName = b.Name
	}
	switch {
	case c.Appealed && c.Outcome == "rejected":
		v.Label = "上诉也被拒绝"
	case c.Outcome != "" && outcomeLabels[c.Outcome] != "":
		v.Label = outcomeLabels[c.Outcome]
	case c.Outgoing:
		v.Label = "正在寄"
	case c.Unconfirmed:
		v.Label = "可能已寄出：信交给了邮件服务器，没能确认它收下；不会再寄，去你邮箱的“已发送”里看一眼"
	case c.State == StateSubmitted && c.Appealed:
		v.Label = "已上诉，等回信"
	case c.State == StateSubmitted:
		v.Label = "已发出，等回信"
	default:
		v.Label = c.State
	}
	if !c.SentAt.IsZero() && awaitsBroker[c.Outcome] && !c.Due.IsZero() && now.After(c.Due) {
		v.Overdue = true
		v.Label = fmt.Sprintf("没回（%s 到期）", c.Due.Format(time.DateOnly))
	}
	if len(c.Review) > 0 {
		v.Label += fmt.Sprintf("；%d 封回信待你复核", len(c.Review))
	}
	return v
}

// appealable reports whether a case's refusal may be appealed under the law
// its letter cited: once, and only where that law has an appeal.
func (s *Service) appealable(c *Case) bool {
	pack := s.packs.Pack(c.Pack)
	return c.Outcome == "rejected" && !c.Appealed && c.MessageID != "" && pack != nil && pack.Clocks.Appeal.Available &&
		pack.Clocks.Appeal.Response != nil && pack.Templates.Appeal != nil
}

// ProfileStatus is a person's cloak as it stands. It names the person and
// their state, and holds none of the rest of the profile (former names,
// addresses, phones, emails): what it says may go to the assistant's cloud
// model.
type ProfileStatus struct {
	ID      string     `json:"id"`
	Name    string     `json:"name"`
	State   string     `json:"state"`
	Minor   bool       `json:"minor,omitempty"`
	Mine    bool       `json:"mine"`
	Active  bool       `json:"active"`
	Channel Channel    `json:"channel"`
	Drop    *CaseView  `json:"drop,omitempty"`
	Cases   []CaseView `json:"cases"`
	Counts  []string   `json:"counts,omitempty"`
	Unsent  []string   `json:"unsent_brokers,omitempty"`
	// Tasks are the brokers that take no email, for the person to visit.
	Tasks    []BrokerTask `json:"tasks,omitempty"`
	DropNote string       `json:"drop_note,omitempty"`
	// LedgerNote says when lines of the ledger did not read and were set
	// aside: nothing is dropped without the member being told.
	LedgerNote string `json:"ledger_note,omitempty"`
}

// Status is what a member sees of the cloak: their own profile and those of
// the minors they manage, and their mailbox.
type Status struct {
	Account  string          `json:"account"`
	Profiles []ProfileStatus `json:"profiles"`
	Mailbox  string          `json:"mailbox,omitempty"`
	Note     string          `json:"note"`
	// ChildNote says why no new profile of a minor can be made, while
	// none can.
	ChildNote string `json:"child_note,omitempty"`
}

// Status reports the cloak for account, or one profile of it.
func (s *Service) Status(account, profileRef string) (Status, error) {
	var list []*Profile
	if profileRef != "" {
		p, err := s.profileFor(account, profileRef)
		if err != nil {
			return Status{}, err
		}
		list = []*Profile{p}
	} else {
		var err error
		if list, err = s.profiles(account); err != nil {
			return Status{}, err
		}
	}
	out := Status{Account: account, Profiles: []ProfileStatus{},
		Note: "只列出你自己和你代管的孩子的档案。第一期只有法定通道（DROP 和删除信），不搜查人网站。"}
	if m, err := s.mailbox(account); err == nil {
		out.Mailbox = m.Address
	}
	if !s.childProfiles {
		out.ChildNote = NoChildProfiles
	}
	now := s.now()
	for _, p := range list {
		ps, err := s.profileStatus(account, p, now)
		if err != nil {
			return Status{}, err
		}
		out.Profiles = append(out.Profiles, ps)
	}
	return out, nil
}

func (s *Service) profileStatus(account string, p *Profile, now time.Time) (ProfileStatus, error) {
	channel, _, err := s.channel(p.State)
	if err != nil {
		return ProfileStatus{}, err
	}
	cases, err := s.cases(p.ID)
	if err != nil {
		return ProfileStatus{}, err
	}
	ps := ProfileStatus{ID: p.ID, Name: p.Name, State: p.State, Minor: p.Minor, Mine: p.Account == account, Active: p.Active(), Channel: channel, Cases: []CaseView{}}
	counts := map[string]int{}
	keys := make([]string, 0, len(cases))
	for key := range cases {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	var replies map[string]*Reply
	for _, key := range keys {
		v := s.view(cases[key], now)
		if len(v.Review) > 0 && replies == nil {
			if replies, err = s.replies(p.ID); err != nil {
				return ProfileStatus{}, err
			}
		}
		for _, id := range v.Review {
			if r := replies[id]; r != nil {
				v.Pending = append(v.Pending, PendingReply{ID: r.ID, From: r.From, Subject: r.Subject, Date: r.Date, Snippet: r.Snippet, Why: r.Why,
					Reasons: r.Reasons})
			}
		}
		if key == dropCase {
			ps.Drop = &v
			continue
		}
		ps.Cases = append(ps.Cases, v)
		label, _, _ := strings.Cut(v.Label, "；")
		if v.Overdue {
			label = "没回"
		}
		counts[label]++
	}
	for _, b := range s.brokers {
		if c := cases[b.ID]; (c == nil || c.State == StateNew) && b.Channel == ChannelEmail {
			ps.Unsent = append(ps.Unsent, b.ID)
		}
	}
	ps.Tasks = s.brokerTasks(p, cases)
	labels := make([]string, 0, len(counts))
	for label := range counts {
		labels = append(labels, label)
	}
	sort.Strings(labels)
	for _, label := range labels {
		ps.Counts = append(ps.Counts, fmt.Sprintf("%s %d 家", label, counts[label]))
	}
	s.mu.Lock()
	damaged := s.ledger(p.ID).Damaged()
	s.mu.Unlock()
	if damaged > 0 {
		ps.LedgerNote = fmt.Sprintf("账本里有 %d 行读不出来（可能是磁盘满了时只写了一半），已经原样另存，其余记录照常；"+
			"那几行记的事没有算进这里的状态。", damaged)
	}
	switch {
	case strings.EqualFold(p.State, "CA") && p.Minor:
		ps.DropNote = "未成年人能不能用 DROP 还没核实，本期不引导。"
	case strings.EqualFold(p.State, "CA") && ps.Drop == nil:
		ps.DropNote = "加州居民先走 DROP：一次提交覆盖全部登记的经纪商。cloak_guide 有步骤。"
	}
	return ps, nil
}

// TodoItem is something waiting for the person. What says it for VNAS;
// the desktop words its notice from Kind (docs/architecture/cloak.md#桌面提示).
type TodoItem struct {
	Profile string `json:"profile"`
	Name    string `json:"name"`
	// Mine is the member's own profile or mailbox, not a minor's.
	Mine       bool      `json:"mine"`
	Broker     string    `json:"broker,omitempty"`
	BrokerName string    `json:"broker_name,omitempty"`
	Reply      string    `json:"reply,omitempty"`
	Kind       string    `json:"kind"`
	What       string    `json:"what"`
	Since      time.Time `json:"since,omitzero"`
	// URL is the page to go to, for a broker that takes no email.
	URL string `json:"url,omitempty"`
	// Member is What in the member's own words, for the settings page:
	// What speaks to the assistant, with its tools' names.
	Member string `json:"-"`
}

// What a TodoItem is about, for the desktop's notice.
const (
	TodoMailbox    = "mailbox"
	TodoDropStart  = "drop_start"
	TodoDropSubmit = "drop_submit"
	TodoDropCheck  = "drop_check"
	TodoVerifyLink = "verify_link"
	TodoNeedsInfo  = "needs_info"
	TodoRejected   = "rejected"
	TodoBounced    = "bounced"
	// A broker whose letter bounced has a new address: the letter can go again.
	TodoResend     = "resend"
	TodoOverdue    = "overdue"
	TodoReview     = "review"
	TodoBrokerTask = "broker_task"
	// A letter the mail server may have taken without the ledger knowing.
	TodoUnconfirmed = "unconfirmed"
	// The member's mailbox has failed to read twice in a row.
	TodoMailUnreadable = "mailbox_unreadable"
)

// Todo lists what waits for account: reminders that came due, replies to
// review and steps only the person can take.
func (s *Service) Todo(account string) ([]TodoItem, error) {
	list, err := s.profiles(account)
	if err != nil {
		return nil, err
	}
	now := s.now()
	items := []TodoItem{}
	// With every consent withdrawn no letter goes out and no answer is
	// waited for: the mailbox is then nothing to remind of.
	active := slices.ContainsFunc(list, (*Profile).Active)
	if _, err := s.mailbox(account); active && errors.Is(err, ErrNotFound) {
		items = append(items, TodoItem{Mine: true, Kind: TodoMailbox, What: "还没有填发信用的邮箱：在 A-NAS 的斗篷设置里填你自己的邮箱和应用专用密码（密码不经过对话）。",
			Member: "还没有填发信用的邮箱：在上面的“发信邮箱”里填你自己的邮箱和应用专用密码，删除信才寄得出去。"})
	} else if active && err == nil {
		s.mu.Lock()
		state := s.readState(account)
		s.mu.Unlock()
		if state.Failures >= readFailures {
			since := state.FailedSince.In(time.Local).Format("1月2日 15:04")
			items = append(items, TodoItem{Since: state.FailedSince, Kind: TodoMailUnreadable, Mine: true,
				What: "从 " + since + " 起读不了用户的发信邮箱，经纪商的回信收不进来：" + troubleWords(state.Trouble) + "。" +
					"请用户到 A-NAS 的斗篷设置里检查邮箱；改过邮箱密码的话，应用专用密码多半作废了，要重新生成再填。",
				Member: "从 " + since + " 起读不了你的发信邮箱，经纪商的回信收不进来：" + state.Problem +
					"点上面“发信邮箱”的“检查”看看；改过邮箱密码的话，应用专用密码多半作废了，要重新生成再填。"})
		}
	}
	for _, p := range list {
		if !p.Active() {
			continue
		}
		cases, err := s.cases(p.ID)
		if err != nil {
			return nil, err
		}
		mine := p.Account == account
		if strings.EqualFold(p.State, "CA") && !p.Minor && cases[dropCase] == nil {
			items = append(items, TodoItem{Profile: p.ID, Name: p.Name, Mine: mine, Broker: dropCase, Kind: TodoDropStart, What: "开始加州 DROP：cloak_guide 有一步步的说明。",
				Member: "可以开始加州 DROP 了：一次提交覆盖全部登记的经纪商。在 VNAS 里说“带我走 DROP”，它会一步步带你。"})
		}
		keys := make([]string, 0, len(cases))
		for key := range cases {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		for _, key := range keys {
			c := cases[key]
			v := s.view(c, now)
			item := TodoItem{Profile: p.ID, Name: p.Name, Mine: mine, Broker: key, Since: c.Updated}
			if key != dropCase {
				item.BrokerName = v.BrokerName
			}
			// say gives the sentence for the assistant and, when it differs,
			// the member's own.
			say := func(what string, member ...string) {
				item.What, item.Member = what, what
				if len(member) > 0 {
					item.Member = member[0]
				}
			}
			switch {
			case key == dropCase && v.Overdue && c.DropStage == DropStarted:
				item.Kind = TodoDropSubmit
				say("DROP 开始一周了还没提交：回 "+DropURL+" 完成身份核实并提交，再截图入账。",
					"DROP 开始一周了还没提交：回 "+DropURL+" 完成身份核实并提交，再把截图交给 VNAS 记进账本。")
			case key == dropCase && v.Overdue:
				item.Kind = TodoDropCheck
				say("该回 DROP 看各家经纪商的处理情况了：截一张状态页，用 cloak_record_drop（stage=status）入账。",
					"该回 DROP 看各家经纪商的处理情况了：截一张状态页，交给 VNAS 记进账本。")
			case key == dropCase:
				continue
			case c.Outcome == "verify_link":
				item.Kind = TodoVerifyLink
				say(v.BrokerName+" 要你点邮件里的确认链接：请用户在自己的邮箱里打开它的回信点链接，再到设置 → 隐形斗篷点“我办完了”。",
					v.BrokerName+" 要你点邮件里的确认链接：在你自己的邮箱里打开它的回信点链接，再在这一行点“我办完了”。")
			case c.Outcome == "needs_info":
				item.Kind = TodoNeedsInfo
				say(v.BrokerName+" 要补材料：请用户看它的回信，补了或决定不补，都到设置 → 隐形斗篷点“我办完了”记一笔。",
					v.BrokerName+" 要补材料：看它的回信，补了或决定不补，都在这一行点“我办完了”记一笔。")
			case c.Outcome == "rejected" && c.Appealed:
				item.Kind = TodoRejected
				say(v.BrokerName + " 连上诉也拒绝了：多数州法要它告诉你怎样向州检察长投诉，看它的回信。")
			case c.Outcome == "rejected" && s.appealable(c):
				item.Kind = TodoRejected
				say(v.BrokerName+" 拒绝了：看它给的理由。州法允许上诉，可以用 cloak_send_appeal 寄上诉信。",
					v.BrokerName+" 拒绝了：看它给的理由。州法允许上诉一次，想上诉就在 VNAS 里说一声，它会把上诉信拿给你确认。")
			case c.Outcome == "rejected":
				item.Kind = TodoRejected
				say(v.BrokerName + " 拒绝了：看它给的理由。这封信是自愿请求或所在州没有法定上诉，不能按州法上诉。")
			case c.Outcome == "bounced" && s.resendable(p.ID, c, s.broker(key)) == nil:
				item.Kind = TodoResend
				say(v.BrokerName+" 的地址退过信，名单上已经换了新地址（"+s.broker(key).Email+"）：可以用 cloak_send_letters 重寄。",
					v.BrokerName+" 的地址退过信，名单上已经换了新地址（"+s.broker(key).Email+"）：想重寄就在 VNAS 里说一声。")
			case c.Outcome == "bounced":
				item.Kind = TodoBounced
				say(v.BrokerName + " 的地址退信了：名单换了它的地址才能重寄；在那之前它从别的地址回信，照样会记下。")
			case c.Unconfirmed && !c.Outgoing && c.Outcome == "":
				item.Kind = TodoUnconfirmed
				say("给 "+v.BrokerName+" 的信可能已寄出：信交给了邮件服务器，没能确认它收下，不会再寄。请用户去自己邮箱的“已发送”里看一眼。",
					"给 "+v.BrokerName+" 的信可能已寄出：信交给了邮件服务器，没能确认它收下，不会再寄。去你邮箱的“已发送”里看一眼。")
			case v.Overdue:
				item.Kind = TodoOverdue
				say(v.BrokerName + " 过了答复期限还没有可信的回信。")
			}
			if item.What != "" {
				items = append(items, item)
			}
			for _, reply := range c.Review {
				items = append(items, TodoItem{Profile: p.ID, Name: p.Name, Mine: mine, Broker: key, BrokerName: item.BrokerName,
					Reply: reply, Kind: TodoReview, Since: c.Updated,
					What: "有一封 " + v.BrokerName + " 的回信分不出真假或分不出是什么（cloak_status 里有为什么）：请用户到 设置 → 隐形斗篷 → 往来邮件 看原文，" +
						"告诉你怎么判，再用 cloak_review_reply 记下。你看不到信里写了什么，不要猜，也不要替用户判断。",
					Member: "有一封 " + v.BrokerName + " 的回信分不出真假或分不出是什么：在上面的“往来邮件”里看过原文，再告诉 VNAS 你的判断。"})
			}
		}
		for _, task := range s.brokerTasks(p, cases) {
			items = append(items, TodoItem{Profile: p.ID, Name: p.Name, Mine: mine, Broker: task.Broker, BrokerName: task.BrokerName,
				Kind: TodoBrokerTask, URL: task.URL,
				What: task.BrokerName + " 不收邮件，删除请求要本人去它的" + task.words() + " 提交；斗篷不替人填表。" + task.Note +
					"提交了，请用户到设置 → 隐形斗篷点“我办完了”。",
				Member: "去 " + task.BrokerName + " 的" + channelWords[task.Channel] + "提交删除请求（它不收邮件），提交了点“我办完了”。" + task.Note})
		}
	}
	return items, nil
}

// BrokerTask is a broker that takes no email: the person goes to its page
// and submits the request there. The cloak does not fill in forms.
type BrokerTask struct {
	Broker     string `json:"broker"`
	BrokerName string `json:"broker_name"`
	Channel    string `json:"channel"`
	URL        string `json:"url,omitempty"`
	Note       string `json:"note,omitempty"`
	// State is human_task_queued: it waits for the person.
	State string `json:"state"`
}

// brokerTasks are the brokers p has to visit: those that take no email and
// have no case yet. Californians are left out, as DROP covers every broker
// on the list. They follow the list in use, so a broker that starts or
// stops taking email moves between letters and tasks.
func (s *Service) brokerTasks(p *Profile, cases map[string]*Case) []BrokerTask {
	if !p.Active() || strings.EqualFold(p.State, "CA") {
		return nil
	}
	var tasks []BrokerTask
	for _, b := range s.brokers {
		if c := cases[b.ID]; b.Channel != ChannelEmail && (c == nil || c.State == StateNew && c.Outcome != "not_doing") {
			tasks = append(tasks, BrokerTask{Broker: b.ID, BrokerName: b.Name, Channel: b.Channel, URL: b.RequestURL, Note: b.Note, State: StateHumanTask})
		}
	}
	return tasks
}

func (t BrokerTask) words() string {
	where := channelWords[t.Channel]
	if t.URL != "" {
		where += " " + t.URL
	}
	return where
}

// Guide is the DROP guide and how a state's letters are worded.
type Guide struct {
	Drop    []GuideStep `json:"drop,omitempty"`
	DropURL string      `json:"drop_url,omitempty"`
	Channel *Channel    `json:"channel,omitempty"`
	Note    string      `json:"note"`
}

// GuideFor returns the DROP steps, or the channel of a state.
func (s *Service) GuideFor(topic, state string) (Guide, error) {
	if topic == "drop" || topic == "" {
		return Guide{Drop: DropGuide, DropURL: DropURL,
			Note: "只给住在加州的成年人。没有接口，NAS 不代交、不替人登录；每一步由本人在自己的浏览器里做，截图交给 VNAS 入账。"}, nil
	}
	if topic != "channel" {
		return Guide{}, fmt.Errorf("%w: topic is drop or channel", ErrInvalid)
	}
	c, _, err := s.channel(state)
	if err != nil {
		return Guide{}, fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	return Guide{Channel: &c, Note: c.Note}, nil
}

// Run reads members' inboxes every interval until ctx ends.
func (s *Service) Run(ctx context.Context, interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		if err := s.PollMail(ctx); err != nil && ctx.Err() == nil {
			s.logger.Warn("cloak: reading replies failed", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
