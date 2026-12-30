package cloak

import (
	"errors"
	"strings"
	"testing"
	"time"
)

// The first trial makes no new profile of a minor, and says why; one made
// before stays, to see and to change, with its ledger.
func TestNoNewChildProfiles(t *testing.T) {
	dir := t.TempDir()
	clock := &fakeClock{now: start}
	open := func(children bool) *Service {
		s, err := New(Options{Dir: dir, Now: clock.Now, SendGap: time.Millisecond, Logger: quietLogger(), ChildProfiles: children})
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	before := open(true)
	saveSelf(t, before, "ben", "Ben Sample", "TX")
	dan := fill(t, before, "ben", map[string]any{"who": "child", "name": "Dan Sample", "state": "TX"}, nil)

	s := open(false)
	eli := ProfileForm{Who: "child", Name: "Eli Sample", State: "NY"}
	refused := func(err error) bool {
		return errors.Is(err, ErrInvalid) && strings.HasSuffix(err.Error(), NoChildProfiles)
	}
	if _, err := s.ConsentFor("ben", eli); !refused(err) {
		t.Fatalf("a new child's consent: %v", err)
	}
	if _, err := s.SaveProfile("ben", eli, "我同意"); !refused(err) {
		t.Fatalf("a new child's profile: %v", err)
	}
	status, err := s.Status("ben", "")
	if err != nil || status.ChildNote != NoChildProfiles || len(status.Profiles) != 2 {
		t.Fatalf("status = %+v, %v", status, err)
	}
	// Dan's profile is changed as before, and the member's own made anew.
	changed := ProfileForm{Profile: dan.ID, Name: "Dan Sample", State: "OK"}
	consent, err := s.ConsentFor("ben", changed)
	if err != nil {
		t.Fatal(err)
	}
	if p, err := s.SaveProfile("ben", changed, consent); err != nil || p.State != "OK" || !p.Minor {
		t.Fatalf("Dan's profile changed = %+v, %v", p, err)
	}
	saveSelf(t, s, "ava", "Ava Sample", "TX")
	if status, _ := open(true).Status("ben", ""); status.ChildNote != "" {
		t.Fatalf("with children allowed, the note stays: %q", status.ChildNote)
	}
}
