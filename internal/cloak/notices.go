package cloak

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/zhongwater123/A-NAS/internal/atomicfile"
)

// The desktop tells a member once about each thing waiting for them
// (docs/architecture/cloak.md#桌面提示). A thing's key changes when its
// case moves on, so the next step is told again.

const (
	// MaxNoticeKeys is the most keys one request marks seen.
	MaxNoticeKeys = 200
	// maxNoticeKey is the longest key taken; the keys made here are shorter.
	maxNoticeKey = 200
)

// Notice is a TodoItem as the desktop tells it: no VNAS wording, no profile
// details beyond the name.
type Notice struct {
	Key        string `json:"key"`
	Kind       string `json:"kind"`
	Name       string `json:"name,omitempty"`
	Mine       bool   `json:"mine"`
	BrokerName string `json:"brokerName,omitempty"`
}

// noticeKey names one step of one case: the case's last change is in it.
func noticeKey(item TodoItem) string {
	since := ""
	if !item.Since.IsZero() {
		since = item.Since.UTC().Format(time.RFC3339Nano)
	}
	sum := sha256.Sum256([]byte(strings.Join([]string{item.Kind, item.Profile, item.Broker, item.Reply, since}, "\x00")))
	return item.Kind + "-" + hex.EncodeToString(sum[:12])
}

func (s *Service) noticesPath(account string) string {
	return filepath.Join(s.dir, "notices", account+".json")
}

type seenNotices struct {
	Seen []string `json:"seen"`
}

// seen reads the keys account was told about; the caller holds s.mu.
func (s *Service) seen(account string) (map[string]bool, error) {
	out := map[string]bool{}
	data, err := os.ReadFile(s.noticesPath(account))
	if errors.Is(err, os.ErrNotExist) {
		return out, nil
	}
	if err != nil {
		return nil, err
	}
	var file seenNotices
	if err := json.Unmarshal(data, &file); err != nil {
		return nil, fmt.Errorf("notices of %s: %w", account, err)
	}
	for _, key := range file.Seen {
		out[key] = true
	}
	return out, nil
}

// Notices lists what waits for account that the desktop has not told them.
func (s *Service) Notices(account string) ([]Notice, error) {
	if !accountPattern.MatchString(account) {
		return []Notice{}, nil
	}
	items, err := s.Todo(account)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	told, err := s.seen(account)
	s.mu.Unlock()
	if err != nil {
		return nil, err
	}
	out := []Notice{}
	for _, item := range items {
		key := noticeKey(item)
		if told[key] {
			continue
		}
		out = append(out, Notice{Key: key, Kind: item.Kind, Name: item.Name, Mine: item.Mine, BrokerName: item.BrokerName})
	}
	return out, nil
}

// MarkNoticesSeen records that account was told. Only what still waits is
// kept, so keys of things settled since, and the file, do not pile up.
func (s *Service) MarkNoticesSeen(account string, keys []string) error {
	if !accountPattern.MatchString(account) {
		return ErrNotFound
	}
	if len(keys) > MaxNoticeKeys {
		return fmt.Errorf("%w: at most %d keys", ErrInvalid, MaxNoticeKeys)
	}
	told := map[string]bool{}
	for _, key := range keys {
		if key == "" || len(key) > maxNoticeKey {
			return fmt.Errorf("%w: a key is empty or too long", ErrInvalid)
		}
		told[key] = true
	}
	s.noticesMu.Lock()
	defer s.noticesMu.Unlock()
	items, err := s.Todo(account)
	if err != nil {
		return err
	}
	if s.afterNoticeSnapshot != nil {
		s.afterNoticeSnapshot()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	before, err := s.seen(account)
	if err != nil {
		return err
	}
	var keep []string
	for _, item := range items {
		key := noticeKey(item)
		if told[key] || before[key] {
			keep = append(keep, key)
		}
	}
	return s.writeSeen(account, keep)
}

// forgetNotice drops key from what account was told; the caller holds
// noticesMu and mu.
func (s *Service) forgetNotice(account, key string) error {
	told, err := s.seen(account)
	if err != nil || !told[key] {
		return err
	}
	delete(told, key)
	keep := make([]string, 0, len(told))
	for k := range told {
		keep = append(keep, k)
	}
	return s.writeSeen(account, keep)
}

// writeSeen stores the keys account was told; the caller holds mu.
func (s *Service) writeSeen(account string, keep []string) error {
	slices.Sort(keep)
	keep = slices.Compact(keep)
	if len(keep) == 0 {
		err := os.Remove(s.noticesPath(account))
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	data, err := json.Marshal(seenNotices{Seen: keep})
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Join(s.dir, "notices"), 0o700); err != nil {
		return err
	}
	return atomicfile.Write(s.noticesPath(account), data, 0o600)
}
