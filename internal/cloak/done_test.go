package cloak

import (
	"errors"
	"slices"
	"strings"
	"testing"
	"time"
)

// A broker that takes only its form: the member files it, says so, and its
// answers are read from then on.
func TestAFormTheMemberFiledIsTheRequest(t *testing.T) {
	f := newInboxFixture(t)
	// Ben's own to-do; his son Dan's has the same brokers.
	todo := func() string {
		items, err := f.s.Todo("ben")
		if err != nil {
			t.Fatal(err)
		}
		return todoText(slices.DeleteFunc(items, func(item TodoItem) bool { return item.Profile != f.ben.ID }))
	}
	if !strings.Contains(todo(), "Peoplefinders") {
		t.Fatalf("todo: %s", todo())
	}
	refusedDone(t, f.s, "ben", "self", Done{Broker: "peoplefinders", What: DoneSkip}, "写一句为什么")
	if _, err := f.s.MarkDone("ben", "self", Done{Broker: "peoplefinders", What: DoneSkip, Note: "  先等一等  "}); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(todo(), "Peoplefinders") {
		t.Fatalf("a broker the member set aside is still to do: %s", todo())
	}
	expectCase(t, f.s, f.ben.ID, "peoplefinders", StateNew, "not_doing")
	refusedDone(t, f.s, "ben", "self", Done{Broker: "peoplefinders", What: DoneSkip, Note: "again"}, "已经记过不办")

	// They change their mind and file it.
	f.clock.Advance(21 * time.Hour)
	v, err := f.s.MarkDone("ben", "self", Done{Broker: "peoplefinders", What: DoneForm, Note: "ticket 4411"})
	if err != nil {
		t.Fatal(err)
	}
	c := caseOf(t, f.s, f.ben.ID, "peoplefinders")
	if v.Label != "你在它的网页提交过，等回信" || c.State != StateSubmitted || !c.SentAt.Equal(f.clock.Now().UTC()) || c.Due.IsZero() {
		t.Fatalf("view %+v, case %+v", v, c)
	}
	refusedDone(t, f.s, "ben", "self", Done{Broker: "peoplefinders", What: DoneForm}, "已经记过")
	events, err := f.s.Events("ben", f.ben.ID)
	if err != nil || events[len(events)-1].Note != "submitted_form：ticket 4411" || events[len(events)-2].Note != "not_doing：先等一等" {
		t.Fatalf("events: %+v, %v", events[len(events)-2:], err)
	}
	// Its answer, not citing any letter, is taken.
	f.mail("ben", "peoplefinders", "Your privacy request", "Your personal information has been removed.", f.clock.Now())
	f.poll()
	expectCase(t, f.s, f.ben.ID, "peoplefinders", StateAwaitingProcessing, "deleted")
}

// A link only the member can click, and papers only they can send.
func TestTheMemberSaysTheyClickedOrAnswered(t *testing.T) {
	f := newInboxFixture(t)
	reply := func(profile, broker, body string) {
		f.mail("ben", broker, "Re: privacy request", body, f.clock.Now(), header("In-Reply-To", "<"+caseOf(t, f.s, profile, broker).MessageID+">"))
		f.poll()
	}
	reply(f.ben.ID, "zoominfo", "Please click the link below to verify your email address: https://zoominfo.example/v/1")
	reply(f.ben.ID, "whitepages", "To process your request, please provide additional information.")
	expectCase(t, f.s, f.ben.ID, "zoominfo", StateVerificationPending, "verify_link")
	expectCase(t, f.s, f.ben.ID, "whitepages", StateHumanTask, "needs_info")

	refusedDone(t, f.s, "ben", "self", Done{Broker: "whitepages", What: DoneLink}, "没有在等你点确认链接")
	refusedDone(t, f.s, "ben", "self", Done{Broker: "zoominfo", What: DoneInfo}, "没有要你补材料")
	if _, err := f.s.MarkDone("ben", "self", Done{Broker: "zoominfo", What: DoneLink}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.MarkDone("ben", "self", Done{Broker: "whitepages", What: DoneInfo}); err != nil {
		t.Fatal(err)
	}
	expectCase(t, f.s, f.ben.ID, "zoominfo", StateAwaitingProcessing, "link_clicked")
	expectCase(t, f.s, f.ben.ID, "whitepages", StateSubmitted, "info_sent")
	items, err := f.s.Todo("ben")
	if err != nil {
		t.Fatal(err)
	}
	if text := todoText(items); strings.Contains(text, "确认链接") || strings.Contains(text, "补材料") {
		t.Fatalf("todo: %s", text)
	}
	refusedDone(t, f.s, "ben", "self", Done{Broker: "zoominfo", What: DoneLink}, "没有在等你点确认链接")

	// A guardian marks their child's case; nobody else can.
	reply(f.dan.ID, "zoominfo", "We are unable to honor your request.")
	if _, err := f.s.MarkDone("ben", f.dan.ID, Done{Broker: "zoominfo", What: DoneSkip, Note: "不上诉"}); err != nil {
		t.Fatal(err)
	}
	expectCase(t, f.s, f.dan.ID, "zoominfo", StateHumanTask, "not_doing")
	if _, err := f.s.MarkDone("ava", f.ben.ID, Done{Broker: "peoplefinders", What: DoneForm}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Ava marked Ben's case: %v", err)
	}
}

// A broker that never answers shows as overdue whichever way the request
// went to it, and is in the member's to-do.
func TestWhatTheMemberDidIsOverdueToo(t *testing.T) {
	f := newInboxFixture(t)
	reply := func(broker, body string) {
		f.mail("ben", broker, "Re: privacy request", body, f.clock.Now(), header("In-Reply-To", "<"+caseOf(t, f.s, f.ben.ID, broker).MessageID+">"))
		f.poll()
	}
	reply("zoominfo", "Please click the link below to verify your email address: https://zoominfo.example/v/1")
	reply("whitepages", "To process your request, please provide additional information.")
	letterDue := caseOf(t, f.s, f.ben.ID, "zoominfo").Due
	// The brokers asked, and the member gets to it only after the letters'
	// deadline: each broker's time starts again.
	f.clock.Advance(letterDue.Sub(f.clock.Now()) + 24*time.Hour)
	done := map[string]string{"peoplefinders": DoneForm, "zoominfo": DoneLink, "whitepages": DoneInfo}
	for broker, what := range done {
		v, err := f.s.MarkDone("ben", "self", Done{Broker: broker, What: what})
		if err != nil {
			t.Fatal(err)
		}
		if v.Overdue || !v.Due.Equal(ResponseDue(f.s.packs.Pack("us-tx"), f.clock.Now())) {
			t.Fatalf("%s, just done: %+v", broker, v)
		}
	}
	overdue := func() (brokers []string) {
		items, err := f.s.Todo("ben")
		if err != nil {
			t.Fatal(err)
		}
		for _, item := range items {
			if item.Profile == f.ben.ID && strings.Contains(item.Member, "过了答复期限") {
				brokers = append(brokers, item.Broker)
			}
		}
		return brokers
	}
	if got := overdue(); len(got) != 0 {
		t.Fatalf("overdue before their time: %v", got)
	}
	f.clock.Advance(caseOf(t, f.s, f.ben.ID, "zoominfo").Due.Sub(f.clock.Now()) + 24*time.Hour)
	if got := overdue(); !slices.Equal(got, []string{"peoplefinders", "whitepages", "zoominfo"}) {
		t.Fatalf("overdue in the to-do: %v", got)
	}
	for broker := range done {
		if v := f.s.view(caseOf(t, f.s, f.ben.ID, broker), f.clock.Now()); !v.Overdue || !strings.HasPrefix(v.Label, "没回（") {
			t.Errorf("%s past its deadline: %+v", broker, v)
		}
	}
	// An answer ends the wait.
	reply("whitepages", "Your personal information has been removed.")
	if v := f.s.view(caseOf(t, f.s, f.ben.ID, "whitepages"), f.clock.Now()); v.Overdue {
		t.Fatalf("answered: %+v", v)
	}
}

func TestMarkDoneRefuses(t *testing.T) {
	f := newInboxFixture(t)
	ca := fill(t, f.s, "ava", map[string]any{"who": "child", "name": "Cal Sample", "state": "CA"}, nil)
	for _, tc := range []struct {
		profile string
		done    Done
		want    string
	}{
		{"self", Done{Broker: "nowhere", What: DoneForm}, "名单里没有"},
		{"self", Done{Broker: "truthfinder", What: DoneForm}, "删除信由斗篷寄"},
		{"self", Done{Broker: "truthfinder", What: DoneSkip, Note: "x"}, "没有要你办的事"},
		{"self", Done{Broker: "peoplefinders", What: "maybe"}, "what 是"},
		{"self", Done{Broker: "peoplefinders", What: DoneForm, Note: strings.Repeat("字", maxDoneNote+1)}, "最多"},
		{ca.ID, Done{Broker: "peoplefinders", What: DoneForm}, "DROP"},
	} {
		refusedDone(t, f.s, "ava", tc.profile, tc.done, tc.want)
	}
}

func refusedDone(t *testing.T, s *Service, account, profile string, d Done, want string) {
	t.Helper()
	if _, err := s.MarkDone(account, profile, d); !errors.Is(err, ErrInvalid) || !strings.Contains(err.Error(), want) {
		t.Fatalf("%s %+v: %v, want %q", account, d, err, want)
	}
}
