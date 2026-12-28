package cloak

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"
)

// readProblems are the to-do items saying a member's mailbox cannot be read.
func readProblems(t *testing.T, s *Service, account string) []TodoItem {
	t.Helper()
	items, err := s.Todo(account)
	if err != nil {
		t.Fatal(err)
	}
	return slices.DeleteFunc(items, func(item TodoItem) bool { return !strings.Contains(item.Member, "读不了你的发信邮箱") })
}

// A mailbox that stops taking the password is said on the to-do list once
// it is not a passing failure, so the brokers' answers are not missed
// unnoticed; a new password clears it, and so does a read that works.
func TestAMailboxThatCannotBeReadIsSaid(t *testing.T) {
	f := newInboxFixture(t)
	ctx := context.Background()
	good := f.fake.mailbox("ben@mail.test", "")
	bad := good
	bad.Password = "an-old-password"
	if _, err := f.s.SetMailbox("ben", bad); err != nil {
		t.Fatal(err)
	}
	failedAt := f.clock.Now()
	if err := f.s.PollMail(ctx); err == nil {
		t.Fatal("a refused password read the inbox")
	}
	if got := readProblems(t, f.s, "ben"); len(got) != 0 {
		t.Fatalf("one failed read is said: %+v", got)
	}
	// A read cut short by the device stopping is not the mailbox's fault.
	stopped, cancel := context.WithCancel(ctx)
	cancel()
	_ = f.s.PollMail(stopped)
	if got := readProblems(t, f.s, "ben"); len(got) != 0 {
		t.Fatalf("a stopped read counts: %+v", got)
	}
	f.clock.Advance(10 * time.Minute)
	_ = f.s.PollMail(ctx)
	got := readProblems(t, f.s, "ben")
	if len(got) != 1 || !got[0].Since.Equal(failedAt.UTC()) || !strings.Contains(got[0].Member, "服务器不接受这个用户名和密码") ||
		!strings.Contains(got[0].What, "请用户到 A-NAS 的斗篷设置里检查邮箱") {
		t.Fatalf("two failed reads = %+v", got)
	}
	// The desktop tells Ben too, as his own.
	if notices, err := f.s.Notices("ben"); err != nil || !slices.ContainsFunc(notices, func(n Notice) bool {
		return n.Kind == TodoMailUnreadable && n.Mine
	}) {
		t.Fatalf("notices = %+v, %v", notices, err)
	}
	// Ava's mailbox reads; hers says nothing.
	if got := readProblems(t, f.s, "ava"); len(got) != 0 {
		t.Fatalf("another member's mailbox = %+v", got)
	}

	// Ben enters the new password: said no more, and the next read works.
	if _, err := f.s.SetMailbox("ben", good); err != nil {
		t.Fatal(err)
	}
	if got := readProblems(t, f.s, "ben"); len(got) != 0 {
		t.Fatalf("after a new password = %+v", got)
	}
	if err := f.s.PollMail(ctx); err != nil {
		t.Fatal(err)
	}
	// A failure after that starts counting again from one.
	if _, err := f.s.SetMailbox("ben", bad); err != nil {
		t.Fatal(err)
	}
	_ = f.s.PollMail(ctx)
	if got := readProblems(t, f.s, "ben"); len(got) != 0 {
		t.Fatalf("the count did not start again: %+v", got)
	}
}

// A read that works after failures clears them without the member doing
// anything: the network was down, not the mailbox.
func TestAReadThatWorksClearsTheFailures(t *testing.T) {
	f := newInboxFixture(t)
	// Read once, so that the inbox has been read up to a message.
	f.mail("ben", "zoominfo", "Your weekly digest", "News.", f.clock.Now())
	f.poll()
	for range readFailures {
		f.fake.down(true)
		_ = f.s.PollMail(context.Background())
	}
	if len(readProblems(t, f.s, "ben")) != 1 {
		t.Fatalf("the server down twice is not said: %+v", f.s.readState("ben"))
	}
	f.fake.down(false)
	f.poll()
	if got := readProblems(t, f.s, "ben"); len(got) != 0 {
		t.Fatalf("a working read leaves %+v", got)
	}
}
