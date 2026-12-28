package cloak

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// RemoveAccount forgets a deleted account (docs/specs/account-enable-and-delete.md):
// its own profile and the minors it alone looks after, with their ledgers and
// evidence; its mailbox, how far its inbox was read and what the desktop told it; its cards. A minor
// with another guardian stays with that guardian, ledger and all. Removing an
// account twice, or one the cloak never knew, does nothing.
func (s *Service) RemoveAccount(account string) error {
	if !accountPattern.MatchString(account) {
		return nil
	}
	s.actionsMu.Lock()
	for id, a := range s.actions {
		if a.account == account {
			delete(s.actions, id)
		}
	}
	s.actionsMu.Unlock()
	// A read of its inbox or a batch of its letters finishes first, so that
	// neither writes back what is removed. Other members' do not matter.
	defer s.reading.lock(account)()
	defer s.sending.lock(accountLetters(account))()
	// So does a mark of what the desktop told it.
	s.noticesMu.Lock()
	defer s.noticesMu.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.sent, account)
	return RemoveAccountFiles(s.dir, account)
}

// RemoveAccountFiles is RemoveAccount on the files alone, for a NAS where the
// cloak is off but once kept them in dir.
func RemoveAccountFiles(dir, account string) error {
	if !accountPattern.MatchString(account) {
		return nil
	}
	entries, err := os.ReadDir(filepath.Join(dir, "profiles"))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	// Opened only for its files: no clock, transport or packs.
	files := &Service{dir: dir}
	for _, entry := range entries {
		id, ok := strings.CutSuffix(entry.Name(), ".json")
		if !ok || !profileIDPattern.MatchString(id) {
			continue
		}
		p, err := files.loadProfile(id)
		if errors.Is(err, ErrNotFound) {
			continue
		}
		if err != nil {
			return err
		}
		others := slices.DeleteFunc(slices.Clone(p.Guardians), func(g string) bool { return g == account })
		switch {
		case p.Account == account || (len(others) == 0 && len(p.Guardians) > 0):
			// Its own profile, or a minor no one else looks after.
			for _, gone := range []string{filepath.Join(dir, "ledger", id), filepath.Join(dir, "evidence", id)} {
				if err := os.RemoveAll(gone); err != nil {
					return err
				}
			}
			if err := os.Remove(files.profilePath(id)); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
			continue
		case len(others) < len(p.Guardians):
			p.Guardians = others
		default:
			continue
		}
		if err := files.saveProfile(p); err != nil {
			return err
		}
	}
	for _, path := range []string{files.mailboxPath(account), files.inboxStatePath(account), files.noticesPath(account)} {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}
