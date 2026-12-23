package cloak

import "sync"

// locks are mutexes by name: work on one member's mailbox waits for a slow
// mail server, and must not hold up anyone else's.
type locks struct {
	mu   sync.Mutex
	held map[string]*sync.Mutex
}

// lock takes name's mutex and returns its unlock.
func (l *locks) lock(name string) func() {
	l.mu.Lock()
	m := l.held[name]
	if m == nil {
		if l.held == nil {
			l.held = map[string]*sync.Mutex{}
		}
		m = &sync.Mutex{}
		l.held[name] = m
	}
	l.mu.Unlock()
	m.Lock()
	return m.Unlock
}

// accountLetters and profileLetters name the two locks a letter goes out
// under, taken in this order: its mailbox's, for the gap and the daily limit
// and so that removing the account waits, and its profile's, because two
// guardians may write for one child.
func accountLetters(account string) string { return "account:" + account }
func profileLetters(profile string) string { return "profile:" + profile }

// lockLetters takes both.
func (s *Service) lockLetters(account, profile string) func() {
	first := s.sending.lock(accountLetters(account))
	second := s.sending.lock(profileLetters(profile))
	return func() { second(); first() }
}
