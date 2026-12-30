package cloak

import (
	"context"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// A mail server that takes a letter and then says nothing is waited for no
// longer than the transport's timeout, not go-smtp's own twelve minutes.
func TestAStalledSMTPServerIsCutOff(t *testing.T) {
	fake := newFakeMail(t)
	transport := fake.transport()
	transport.Timeout = 500 * time.Millisecond
	s, _ := newTestService(t, transport)
	saveSelf(t, s, "ben", "Ben Sample", "TX")
	var taken atomic.Int32
	m := fake.mailbox("ben@mail.test", "Ben Sample")
	m.SMTPPort = fake.flakySMTP(t, &taken, stalled(t, nil))
	if _, err := s.SetMailbox("ben", m); err != nil {
		t.Fatal(err)
	}
	began := time.Now()
	_, result := confirm(t, s, "ben", ToolSendLetters, map[string]any{"profile": "self", "brokers": []string{"truthfinder"}}, nil)
	if elapsed := time.Since(began); elapsed > 10*time.Second {
		t.Fatalf("waited %v", elapsed)
	}
	if !strings.Contains(result, "可能已发出 1 封") {
		t.Fatalf("result = %s", result)
	}
}

// The end of the whole send holds for each step, however long a step may take.
func TestASendEndsWithItsContext(t *testing.T) {
	fake := newFakeMail(t)
	transport := fake.transport()
	transport.Timeout = 8 * time.Second
	s, _ := newTestService(t, transport)
	var taken atomic.Int32
	m := fake.mailbox("ben@mail.test", "Ben Sample")
	m.SMTPPort = fake.flakySMTP(t, &taken, stalled(t, nil))
	if _, err := s.SetMailbox("ben", m); err != nil {
		t.Fatal(err)
	}
	kept, err := s.mailbox("ben")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	began := time.Now()
	err = transport.Send(ctx, kept, "privacy@broker.test", "", []byte("Subject: a letter\r\n\r\nWords.\r\n"))
	if elapsed := time.Since(began); err == nil || elapsed > 6*time.Second {
		t.Fatalf("after %v: %v", elapsed, err)
	}
}

// stalled is a flakySMTP answer that comes only once release is closed, or
// at the end of the test.
func stalled(t *testing.T, release chan struct{}) func() string {
	over := make(chan struct{})
	t.Cleanup(func() { close(over) })
	return func() string {
		select {
		case <-release:
			return "250 2.0.0 queued"
		case <-over:
			return ""
		}
	}
}

// A connection never gets a deadline further away than its step or past its
// end, whatever go-smtp asks for, not even when it asks for none.
func TestBoundedDeadlines(t *testing.T) {
	now := time.Now()
	c := boundedConn{step: time.Minute, until: now.Add(10 * time.Minute)}
	near := func(got, want time.Time) bool { d := got.Sub(want); return d > -time.Second && d < 10*time.Second }
	if got := c.bound(time.Time{}); !near(got, now.Add(time.Minute)) {
		t.Errorf("no deadline became %v", got.Sub(now))
	}
	if got := c.bound(now.Add(12 * time.Minute)); !near(got, now.Add(time.Minute)) {
		t.Errorf("twelve minutes became %v", got.Sub(now))
	}
	if got := c.bound(now.Add(time.Second)); !got.Equal(now.Add(time.Second)) {
		t.Errorf("a second became %v", got.Sub(now))
	}
	c.until = now.Add(30 * time.Second)
	if got := c.bound(time.Time{}); !got.Equal(c.until) {
		t.Errorf("past the end: %v", got.Sub(now))
	}
}

// One member's mail server that does not answer holds up neither another
// member's letters nor the deletion of another account.
func TestAStalledMailboxHoldsUpNobodyElse(t *testing.T) {
	fake := newFakeMail(t)
	transport := fake.transport()
	transport.Timeout = time.Minute
	s, _ := newTestService(t, transport)
	saveSelf(t, s, "ben", "Ben Sample", "TX")
	ava := saveSelf(t, s, "ava", "Ava Sample", "TX")
	var taken atomic.Int32
	release := make(chan struct{})
	m := fake.mailbox("ben@mail.test", "Ben Sample")
	m.SMTPPort = fake.flakySMTP(t, &taken, stalled(t, release))
	if _, err := s.SetMailbox("ben", m); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetMailbox("ava", fake.mailbox("ava@mail.test", "Ava Sample")); err != nil {
		t.Fatal(err)
	}
	args := map[string]any{"profile": "self", "brokers": []string{"truthfinder"}}
	bens := approved(t, s, "ben", ToolSendLetters, args)
	for deadline := time.Now().Add(20 * time.Second); taken.Load() == 0; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("Ben's letter never reached the server")
		}
	}
	avas := make(chan string, 1)
	go func() {
		raw := <-approved(t, s, "ava", ToolSendLetters, args)
		if err := s.RemoveAccount("ava"); err != nil {
			raw = err.Error()
		}
		avas <- raw
	}()
	select {
	case result := <-avas:
		if !strings.Contains(result, "已发出 1 封") {
			t.Fatalf("Ava: %s", result)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("Ava waits for Ben's mail server")
	}
	if _, err := s.loadProfile(ava.ID); err == nil {
		t.Fatal("Ava's profile is still there")
	}
	close(release)
	if result := <-bens; !strings.Contains(result, "已发出 1 封") {
		t.Fatalf("Ben: %s", result)
	}
}

// Two guardians of one child who confirm at the same moment write a broker
// once: what one is sending, the other waits for and then finds sent.
func TestTwoGuardiansSendOneLetter(t *testing.T) {
	fake := newFakeMail(t)
	s, _ := newTestService(t, fake.transport())
	fill(t, s, "ava", map[string]any{"who": "child", "name": "Dora Sample", "state": "TX"}, nil)
	dora, err := s.profileFor("ava", "Dora Sample")
	if err != nil {
		t.Fatal(err)
	}
	dora.Guardians = append(dora.Guardians, "ben")
	if err := s.saveProfile(dora); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetMailbox("ben", fake.mailbox("ben@mail.test", "Ben Sample")); err != nil {
		t.Fatal(err)
	}
	// Ava's batch holds the child's letters; Ben's call has begun.
	unlock := s.sending.lock(profileLetters(dora.ID))
	bens := approved(t, s, "ben", ToolSendLetters, map[string]any{"profile": dora.ID, "brokers": []string{"truthfinder"}})
	select {
	case result := <-bens:
		t.Fatalf("Ben did not wait: %s", result)
	case <-time.After(300 * time.Millisecond):
	}
	if _, _, err := s.record(dora.ID, Event{Kind: EventLetterSending, By: "ava", Broker: "truthfinder", To: StateSubmitted,
		Letter: &Letter{Broker: "truthfinder", From: "ava@mail.test", MessageID: "first@mail.test"}}); err != nil {
		t.Fatal(err)
	}
	unlock()
	if result := <-bens; !strings.Contains(result, "已经发过") || fake.sentCount() != 0 {
		t.Fatalf("%d letters: %s", fake.sentCount(), result)
	}
}

// approved runs a call the member approved on its own, as the assistant's
// socket does, and gives its answer.
func approved(t *testing.T, s *Service, account, tool string, args any) <-chan string {
	t.Helper()
	raw := mustJSON(t, args)
	answer := make(chan string, 1)
	card, err := s.Prepare(context.Background(), account, tool, raw)
	if err == nil {
		_, err = s.Decide(account, card.ID, Approve)
	}
	if err != nil {
		answer <- err.Error()
		return answer
	}
	go func() { answer <- s.Apply(context.Background(), account, tool, raw, nil) }()
	return answer
}
