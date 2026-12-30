package cloak

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/zhongwater123/A-NAS/internal/atomicfile"
)

// Profile is one person the cloak works for: an adult member, who consented
// in their own account, or a minor whose parent or guardian manages it.
type Profile struct {
	ID string `json:"id"`
	// Account is the adult member the profile is; empty for a minor.
	Account string `json:"account,omitempty"`
	// Guardians manage a minor's profile.
	Guardians   []string  `json:"guardians,omitempty"`
	Minor       bool      `json:"minor,omitempty"`
	Name        string    `json:"name"`
	FormerNames []string  `json:"former_names,omitempty"`
	Addresses   []Address `json:"addresses,omitempty"`
	Phones      []string  `json:"phones,omitempty"`
	Emails      []string  `json:"emails,omitempty"`
	// State is where the person lives now: their residency statement.
	State   string    `json:"state"`
	Consent *Consent  `json:"consent,omitempty"`
	Created time.Time `json:"created"`
	Updated time.Time `json:"updated"`
}

// Address is one place a person lived.
type Address struct {
	Line  string `json:"line,omitempty"`
	City  string `json:"city"`
	State string `json:"state"`
	Zip   string `json:"zip,omitempty"`
	From  string `json:"from,omitempty"`
	To    string `json:"to,omitempty"`
}

// Consent is what the person, or a minor's guardian, agreed to and when.
type Consent struct {
	By        string     `json:"by"`
	As        Sender     `json:"as"`
	Text      string     `json:"text"`
	At        time.Time  `json:"at"`
	Withdrawn *time.Time `json:"withdrawn,omitempty"`
}

// Active reports whether the profile may be acted on.
func (p *Profile) Active() bool { return p.Consent != nil && p.Consent.Withdrawn == nil }

// Sender is how letters about the person are worded.
func (p *Profile) Sender() Sender {
	if p.Minor {
		return SenderParent
	}
	return SenderSelf
}

// visibleTo reports whether account may see and act on the profile: its own
// person, or a minor it manages. No role widens it.
func (p *Profile) visibleTo(account string) bool {
	return account != "" && (p.Account == account || slices.Contains(p.Guardians, account))
}

// consentText is what the confirmation card shows and the ledger keeps.
func consentText(p *Profile, account string) string {
	state := StateName(p.State)
	if p.Minor {
		return fmt.Sprintf("我（%s）是 %s 的父母或监护人。我同意 A-NAS 用这份档案，以监护人的名义、从我的邮箱向数据经纪商发删除请求，"+
			"并把每一步记进这台 NAS 上的账本。%s 住在 %s。每封信发出前我都会再确认一次；我随时可以撤回。", account, p.Name, p.Name, state)
	}
	return fmt.Sprintf("我（%s）同意 A-NAS 用这份档案，以我自己的名义、从我的邮箱向数据经纪商发删除请求，并把每一步记进这台 NAS 上的账本。"+
		"我住在 %s。每封信发出前我都会再确认一次；我随时可以撤回。", p.Name, state)
}

var (
	profileIDPattern = regexp.MustCompile(`^p-[0-9a-f]{8}$`)
	zipPattern       = regexp.MustCompile(`^[0-9]{5}(-[0-9]{4})?$`)
	monthPattern     = regexp.MustCompile(`^[0-9]{4}(-[0-9]{2})?$`)
	emailPattern     = regexp.MustCompile(`^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$`)
)

const (
	maxField   = 200
	maxEntries = 20
)

// check returns what is wrong with a profile's fields, in the member's words.
func (p *Profile) check() []string {
	var problems []string
	field := func(name, value string, required bool) {
		switch {
		case strings.TrimSpace(value) == "" && required:
			problems = append(problems, name+"不能为空")
		case utf8.RuneCountInString(value) > maxField || !utf8.ValidString(value):
			problems = append(problems, name+"太长或不是有效的文字")
		}
	}
	field("姓名", p.Name, true)
	if StateName(p.State) == "" {
		problems = append(problems, fmt.Sprintf("所在州 %q 不是美国的州（用两个字母，如 CA、TX、NY）", p.State))
	}
	if len(p.FormerNames) > maxEntries || len(p.Addresses) > maxEntries || len(p.Phones) > maxEntries || len(p.Emails) > maxEntries {
		problems = append(problems, fmt.Sprintf("每一类最多 %d 项", maxEntries))
	}
	for _, name := range p.FormerNames {
		field("曾用名", name, true)
	}
	for i, a := range p.Addresses {
		field(fmt.Sprintf("第 %d 个地址的街道", i+1), a.Line, false)
		field(fmt.Sprintf("第 %d 个地址的城市", i+1), a.City, true)
		if StateName(a.State) == "" {
			problems = append(problems, fmt.Sprintf("第 %d 个地址的州 %q 不对", i+1, a.State))
		}
		if a.Zip != "" && !zipPattern.MatchString(a.Zip) {
			problems = append(problems, fmt.Sprintf("第 %d 个地址的邮编 %q 不对", i+1, a.Zip))
		}
		for _, m := range []string{a.From, a.To} {
			if m != "" && !monthPattern.MatchString(m) {
				problems = append(problems, fmt.Sprintf("第 %d 个地址的起止 %q 要写成 2019 或 2019-06", i+1, m))
			}
		}
	}
	for _, phone := range p.Phones {
		field("电话", phone, true)
	}
	for _, email := range p.Emails {
		if !emailPattern.MatchString(email) {
			problems = append(problems, fmt.Sprintf("邮箱 %q 不对", email))
		}
	}
	return problems
}

func (s *Service) profilePath(id string) string { return filepath.Join(s.dir, "profiles", id+".json") }

// loadProfile reads one profile; ErrNotFound when there is none.
func (s *Service) loadProfile(id string) (*Profile, error) {
	if !profileIDPattern.MatchString(id) {
		return nil, ErrNotFound
	}
	data, err := os.ReadFile(s.profilePath(id))
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	var p Profile
	if err := json.Unmarshal(data, &p); err != nil {
		return nil, fmt.Errorf("profile %s: %w", id, err)
	}
	return &p, nil
}

func (s *Service) saveProfile(p *Profile) error {
	data, err := json.MarshalIndent(p, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Join(s.dir, "profiles"), 0o700); err != nil {
		return err
	}
	return atomicfile.Write(s.profilePath(p.ID), data, 0o600)
}

// profiles lists every profile account may see, its own first.
func (s *Service) profiles(account string) ([]*Profile, error) {
	entries, err := os.ReadDir(filepath.Join(s.dir, "profiles"))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []*Profile
	for _, entry := range entries {
		id, ok := strings.CutSuffix(entry.Name(), ".json")
		if !ok || !profileIDPattern.MatchString(id) {
			continue
		}
		p, err := s.loadProfile(id)
		if err != nil {
			return nil, err
		}
		if p.visibleTo(account) {
			out = append(out, p)
		}
	}
	slices.SortStableFunc(out, func(a, b *Profile) int {
		switch {
		case a.Account == account && b.Account != account:
			return -1
		case b.Account == account && a.Account != account:
			return 1
		}
		return a.Created.Compare(b.Created)
	})
	return out, nil
}

// profileFor resolves what a tool names: a profile id, "self", or a name
// among the profiles account may see.
func (s *Service) profileFor(account, ref string) (*Profile, error) {
	ref = strings.TrimSpace(ref)
	if profileIDPattern.MatchString(ref) {
		p, err := s.loadProfile(ref)
		if err != nil {
			return nil, err
		}
		if !p.visibleTo(account) {
			return nil, ErrNotFound
		}
		return p, nil
	}
	all, err := s.profiles(account)
	if err != nil {
		return nil, err
	}
	var match []*Profile
	for _, p := range all {
		if (ref == "" || ref == "self") && p.Account == account || ref != "" && strings.EqualFold(p.Name, ref) {
			match = append(match, p)
		}
	}
	switch len(match) {
	case 0:
		return nil, ErrNotFound
	case 1:
		return match[0], nil
	}
	return nil, fmt.Errorf("%w: %d 份档案都叫 %s，用档案编号", ErrInvalid, len(match), ref)
}
