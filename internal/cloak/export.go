package cloak

import (
	"archive/zip"
	"encoding/csv"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// Mail is a letter the cloak sent, or a reply it took, as the member's
// list shows it: who, when and what about, without the words.
type Mail struct {
	ID         string    `json:"id"`
	Kind       string    `json:"kind"`
	Broker     string    `json:"broker"`
	BrokerName string    `json:"broker_name"`
	At         time.Time `json:"at"`
	From       string    `json:"from"`
	To         string    `json:"to,omitempty"`
	Subject    string    `json:"subject"`
	// Kept says the words can be read here: a reply too large, or past the
	// profile's quota, was recorded by its header only.
	Kept bool `json:"kept"`
	// Unverified says nothing showed the reply is the broker's: it may be
	// a forgery, and its links are not to be followed.
	Unverified bool `json:"unverified,omitempty"`
}

// MailText is one mail with its words, as text: a reply's are the
// broker's, not ours, and shown as they are, never as a page.
type MailText struct {
	Mail
	Text    string `json:"text"`
	Clipped bool   `json:"clipped,omitempty"`
}

const (
	MailLetter = "letter"
	MailReply  = "reply"
	// maxMailText bounds the words shown of one mail.
	maxMailText = 64 << 10
)

// Mails lists the letters sent and the replies taken for a profile the
// member may see, newest first. A letter the mail server refused was not
// sent and is not listed.
func (s *Service) Mails(account, profileRef string) ([]Mail, error) {
	events, err := s.Events(account, profileRef)
	if err != nil {
		return nil, err
	}
	refused := map[int]bool{}
	for _, e := range events {
		if e.Kind == EventLetterRefused {
			refused[e.Undoes] = true
		}
	}
	out := []Mail{}
	for _, e := range events {
		if m, ok := s.mailOf(e); ok && !refused[e.Seq] {
			out = append(out, m)
		}
	}
	slices.Reverse(out)
	return out, nil
}

func (s *Service) mailOf(e Event) (Mail, bool) {
	name := e.Broker
	if b := s.broker(e.Broker); b != nil {
		name = b.Name
	}
	id := "m" + strconv.Itoa(e.Seq)
	switch {
	case (e.Kind == EventLetterSending || e.Kind == EventLetterSent) && e.Letter != nil:
		return Mail{ID: id, Kind: MailLetter, Broker: e.Broker, BrokerName: name, At: e.At,
			From: e.Letter.From, To: e.Letter.To, Subject: e.Letter.Subject, Kept: true}, true
	case e.Kind == EventReply && e.Reply != nil:
		return Mail{ID: id, Kind: MailReply, Broker: e.Broker, BrokerName: name, At: e.At,
			From: e.Reply.From, Subject: e.Reply.Subject, Kept: e.Evidence != nil, Unverified: !e.Reply.Verified}, true
	}
	return Mail{}, false
}

// MailText is one mail of Mails with its words.
func (s *Service) MailText(account, profileRef, id string) (MailText, error) {
	seq, err := strconv.Atoi(strings.TrimPrefix(id, "m"))
	if err != nil {
		return MailText{}, ErrNotFound
	}
	list, err := s.Mails(account, profileRef)
	if err != nil {
		return MailText{}, err
	}
	i := slices.IndexFunc(list, func(m Mail) bool { return m.ID == id })
	if i < 0 {
		return MailText{}, ErrNotFound
	}
	events, err := s.Events(account, profileRef)
	if err != nil {
		return MailText{}, err
	}
	j := slices.IndexFunc(events, func(e Event) bool { return e.Seq == seq })
	if j < 0 {
		return MailText{}, ErrNotFound
	}
	out := MailText{Mail: list[i]}
	e := events[j]
	switch {
	case e.Letter != nil:
		out.Text = e.Letter.Body
	case e.Evidence != nil:
		raw, err := s.readEvidence(e.Evidence)
		if err != nil {
			return MailText{}, err
		}
		p, err := parseReply(raw)
		if err != nil {
			return MailText{}, err
		}
		out.Text = p.text
	}
	if len(out.Text) > maxMailText {
		cut := maxMailText
		for cut > 0 && !utf8.RuneStart(out.Text[cut]) {
			cut--
		}
		out.Text, out.Clipped = out.Text[:cut], true
	}
	return out, nil
}

// readEvidence reads a file the ledger names, only from under the evidence
// directory.
func (s *Service) readEvidence(e *Evidence) ([]byte, error) {
	clean := path.Clean(e.Path)
	if !strings.HasPrefix(clean, "evidence/") || strings.Contains(clean, "..") {
		return nil, ErrNotFound
	}
	return os.ReadFile(filepath.Join(s.dir, filepath.FromSlash(clean)))
}

// Export is a profile's ledger as one ZIP the member keeps: the events as
// they are written, any lines set aside, every letter, reply and
// screenshot kept as evidence, and a table of where each broker stands.
// The profile is checked now; write streams the archive.
func (s *Service) Export(account, profileRef string) (name string, write func(io.Writer) error, err error) {
	p, err := s.profileFor(account, profileRef)
	if err != nil {
		return "", nil, err
	}
	status, err := s.Status(account, p.ID)
	if err != nil {
		return "", nil, err
	}
	files := s.ledger(p.ID)
	s.mu.Lock()
	events, eventsErr := os.ReadFile(files.events())
	damaged, damagedErr := os.ReadFile(files.damagedFile())
	list, listErr := files.read()
	s.mu.Unlock()
	if eventsErr != nil && !errors.Is(eventsErr, os.ErrNotExist) {
		return "", nil, eventsErr
	}
	if damagedErr != nil && !errors.Is(damagedErr, os.ErrNotExist) {
		return "", nil, damagedErr
	}
	if listErr != nil {
		return "", nil, listErr
	}
	now := s.now()
	name = fmt.Sprintf("cloak-%s-%s.zip", p.ID, now.In(time.Local).Format("20060102"))
	write = func(w io.Writer) error {
		archive := zip.NewWriter(w)
		add := func(name string, data []byte) error {
			f, err := archive.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Deflate, Modified: now})
			if err != nil {
				return err
			}
			_, err = f.Write(data)
			return err
		}
		if err := add("README.txt", []byte(exportReadme)); err != nil {
			return err
		}
		if err := add("events.jsonl", events); err != nil {
			return err
		}
		if len(damaged) > 0 {
			if err := add("events.damaged.jsonl", damaged); err != nil {
				return err
			}
		}
		var table strings.Builder
		c := csv.NewWriter(&table)
		_ = c.Write([]string{"broker", "name", "state", "label", "sent_at", "due", "updated"})
		for _, ps := range status.Profiles {
			rows := ps.Cases
			if ps.Drop != nil {
				rows = append([]CaseView{*ps.Drop}, rows...)
			}
			for _, v := range rows {
				_ = c.Write([]string{v.Broker, v.BrokerName, v.State, v.Label, stamp(v.SentAt), stamp(v.Due), stamp(v.Updated)})
			}
		}
		c.Flush()
		if err := add("cases.csv", []byte(table.String())); err != nil {
			return err
		}
		seen := map[string]bool{}
		var missing []string
		for _, e := range list {
			if e.Evidence == nil || seen[e.Evidence.Path] {
				continue
			}
			seen[e.Evidence.Path] = true
			data, err := s.readEvidence(e.Evidence)
			if err != nil {
				missing = append(missing, e.Evidence.Path)
				continue
			}
			if err := add(e.Evidence.Path, data); err != nil {
				return err
			}
		}
		if len(missing) > 0 {
			if err := add("missing.txt", []byte("账本提到、但没能读出的文件：\n"+strings.Join(missing, "\n")+"\n")); err != nil {
				return err
			}
		}
		return archive.Close()
	}
	return name, write, nil
}

func stamp(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339)
}

const exportReadme = `隐形斗篷的账本（A-NAS）

events.jsonl          账本原文：一行一件事，按发生的顺序，写下后不改。
events.damaged.jsonl  （有才有）读不出来、原样另存的几行。
cases.csv             每家经纪商现在到了哪一步（时间都是 UTC）。
evidence/             寄出的信（.eml）、收到的回信（.eml）和 DROP 截图，文件名是内容的 SHA-256。
missing.txt           （有才有）账本提到、但没能读出的文件。

回信是经纪商写的，里面的链接请到你自己的邮箱里再点。
`
