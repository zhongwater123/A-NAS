package cloak

import (
	"strings"
	"testing"
	"time"
)

var today = time.Date(2026, 12, 11, 0, 0, 0, 0, time.UTC)

func TestPacksLoad(t *testing.T) {
	packs, err := LoadPacks()
	if err != nil {
		t.Fatal(err)
	}
	ids := packs.IDs()
	if len(ids) != 21 {
		t.Fatalf("packs = %d %v, want the 20 state packs and the universal one", len(ids), ids)
	}
	for _, id := range ids {
		pack := packs.Pack(id)
		if pack.Reviewer.LegalReview {
			t.Errorf("%s says it was reviewed by a lawyer; remove-your-data's packs are not", id)
		}
		if pack.VerifiedOn == "" || pack.ReviewBy == "" {
			t.Errorf("%s has no verified_on or review_by", id)
		}
		if mustDate(pack.ReviewBy).Before(today) {
			t.Errorf("%s review date %s has passed", id, pack.ReviewBy)
		}
	}
}

func TestSelectPack(t *testing.T) {
	packs, err := LoadPacks()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		region, pack string
		universal    bool
	}{
		{"TX", "us-tx", false},
		{"tx", "us-tx", false},
		{"CA", "us-ca", false},
		{"NY", "us-universal", true},
		{"WA", "us-universal", true},
		{"DC", "us-universal", true},
	} {
		sel, err := packs.Select(tc.region, today, today)
		if err != nil {
			t.Fatalf("%s: %v", tc.region, err)
		}
		if sel.PackID != tc.pack || sel.Universal != tc.universal {
			t.Errorf("%s: pack %s universal %v (%s), want %s %v", tc.region, sel.PackID, sel.Universal, sel.Reason, tc.pack, tc.universal)
		}
	}
	if sel, _ := packs.Select("CA", today, today); len(sel.Warnings) == 0 || !strings.Contains(sel.Warnings[0], "DROP") {
		t.Errorf("CA selection should say DROP comes first: %v", sel.Warnings)
	}
	if _, err := packs.Select("ZZ", today, today); err == nil {
		t.Error("ZZ is not a state")
	}
	// A pack past its review date is not cited.
	if sel, _ := packs.Select("TX", today, today.AddDate(5, 0, 0)); !sel.Universal || sel.Reason != "stale" {
		t.Errorf("stale TX pack: %+v", sel)
	}
}

func TestRenderLetters(t *testing.T) {
	packs, err := LoadPacks()
	if err != nil {
		t.Fatal(err)
	}
	render := func(region string, sender Sender) Rendered {
		t.Helper()
		sel, err := packs.Select(region, today, today)
		if err != nil {
			t.Fatal(err)
		}
		letter, err := packs.Render(sel, "Example Broker, Inc.", "Sam Q. Sample", sender, "sam@mail.test")
		if err != nil {
			t.Fatalf("%s %s: %v", region, sender, err)
		}
		if strings.Contains(letter.Body, "$") {
			t.Errorf("%s %s letter has an unfilled field:\n%s", region, sender, letter.Body)
		}
		if !strings.HasSuffix(letter.Body, "Name: Sam Q. Sample\nReply to: sam@mail.test\n") {
			t.Errorf("%s %s letter does not end with the name and reply address:\n%s", region, sender, letter.Body)
		}
		return letter
	}
	tx := render("TX", SenderSelf)
	for _, want := range []string{"To Example Broker, Inc.:", "I am a resident of Texas.", "Texas Data Privacy and Security Act",
		"- Delete the personal data you hold about me.", "I am sending this request myself."} {
		if !strings.Contains(tx.Body, want) {
			t.Errorf("TX letter lacks %q:\n%s", want, tx.Body)
		}
	}
	if tx.Subject != "Consumer privacy request (deletion, opt-out)" || tx.Template != "us-state-request-v1" {
		t.Errorf("TX subject %q template %q", tx.Subject, tx.Template)
	}

	ny := render("NY", SenderSelf)
	if ny.Template != "us-universal-request-v1" || !strings.Contains(ny.Body, "voluntary request") || strings.Contains(ny.Body, "resident of") {
		t.Errorf("NY letter should be the voluntary one:\n%s", ny.Body)
	}

	child := render("NY", SenderParent)
	for _, want := range []string{"person named below", "parent or legal guardian of the minor named below"} {
		if !strings.Contains(child.Body, want) {
			t.Errorf("letter for a minor lacks %q:\n%s", want, child.Body)
		}
	}
	if child.Template != "us-universal-request-on-behalf-v1" || strings.Contains(child.Body, "about me") {
		t.Errorf("letter for a minor is worded as the sender's own:\n%s", child.Body)
	}

	txChild := render("TX", SenderParent)
	if !strings.Contains(txChild.Body, "The consumer is a resident of Texas.") || strings.Contains(txChild.Body, "about me") {
		t.Errorf("TX letter for a minor:\n%s", txChild.Body)
	}

	// Oregon's pack adds its own scope sentence; Colorado's has an appeal.
	if or := render("OR", SenderSelf); !strings.Contains(or.Body, "minimal record") {
		t.Errorf("OR letter lacks its scope sentence:\n%s", or.Body)
	}
}

func TestResponseDue(t *testing.T) {
	packs, err := LoadPacks()
	if err != nil {
		t.Fatal(err)
	}
	sent := time.Date(2026, 12, 14, 17, 0, 0, 0, time.UTC)
	tx := packs.Pack("us-tx")
	want := sent.Truncate(24*time.Hour).AddDate(0, 0, tx.Clocks.Response.Days)
	if got := ResponseDue(tx, sent); !got.Equal(want) {
		t.Errorf("TX due %s, want %s", got, want)
	}
	if got := ResponseDue(packs.Pack("us-universal"), sent); !got.Equal(sent.Truncate(24*time.Hour).AddDate(0, 0, 45)) {
		t.Errorf("universal due %s", got)
	}
	// Business days skip the weekend: Friday + 1 is Monday.
	if got := addDays(time.Date(2026, 12, 11, 0, 0, 0, 0, time.UTC), 1, "business"); got.Weekday() != time.Monday {
		t.Errorf("Friday + 1 business day = %s", got.Weekday())
	}
}
