package workspace_test

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/activity"
	"github.com/zhongwater123/A-NAS/internal/workspace"
)

// The tests in this file each hold one rule that could be taken out of the
// store on 2026-11-30 with every test still passing. Each fails without the
// rule its name says.

func TestOnlyAdministratorsRemoveAMember(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	if err := f.store.AddMember(ctx, f.admin, f.alice.AccountID); err != nil {
		t.Fatal(err)
	}
	if err := f.store.RemoveMember(ctx, f.bob, f.alice.AccountID); !errors.Is(err, workspace.ErrForbidden) {
		t.Fatalf("a member removed another: %v", err)
	}
	if ok, _ := f.store.CanUse(ctx, f.alice); !ok {
		t.Fatal("a member's refused removal took effect")
	}
}

func TestOneCallMakesAtMostMaxEdits(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	var source strings.Builder
	edits := make([]workspace.Edit, 0, workspace.MaxEdits+1)
	for i := range workspace.MaxEdits + 1 {
		fmt.Fprintf(&source, "<p>old%02d</p>", i)
		edits = append(edits, workspace.Edit{OldText: fmt.Sprintf("old%02d", i), NewText: fmt.Sprintf("new%02d", i)})
	}
	page, err := f.store.CreatePage(ctx, f.alice, "a.html", []byte(source.String()), workspace.Web, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.EditPage(ctx, f.alice, page.ID, 1, edits, claude("agent:a"), ""); !errors.Is(err, workspace.ErrInvalid) {
		t.Fatalf("%d edits in one call: %v", len(edits), err)
	}
	if summary, _, err := f.store.Version(ctx, page.ID, 0); err != nil || summary.Latest.Version != 1 {
		t.Fatalf("the refused call saved v%d: %v", summary.Latest.Version, err)
	}
	result, err := f.store.EditPage(ctx, f.alice, page.ID, 1, edits[:workspace.MaxEdits], claude("agent:a"), "")
	if err != nil || result.Version.Version != 2 {
		t.Fatalf("%d edits in one call = %+v, %v", workspace.MaxEdits, result.Version, err)
	}
}

// An agent reads the reason and acts on it: an edit without old text is its
// own mistake, and text it copied from a folded data URL sends it to the
// whole page. Neither is "the text occurs N times".
func TestAnEditSaysWhyItsOldTextCannotBeUsed(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	page, err := f.store.CreatePage(ctx, f.alice, "prd.html", readSample(t), workspace.Web, "")
	if err != nil {
		t.Fatal(err)
	}
	var conflict *workspace.EditConflictError

	_, err = f.store.EditPage(ctx, f.alice, page.ID, 1, []workspace.Edit{{OldText: "", NewText: "x"}}, claude("agent:a"), "")
	if !errors.Is(err, workspace.ErrInvalid) || errors.As(err, &conflict) {
		t.Fatalf("an edit without old text: %v", err)
	}

	folded := workspace.Edit{OldText: "data:image/png" + workspace.FoldedMarker + "48 KB, #1)", NewText: ""}
	_, err = f.store.EditPage(ctx, f.alice, page.ID, 1, []workspace.Edit{{OldText: "评审中", NewText: "已通过"}, folded}, claude("agent:a"), "")
	if !errors.As(err, &conflict) || !conflict.Folded || conflict.Index != 2 {
		t.Fatalf("an edit of folded data: %v", err)
	}
	if !strings.Contains(err.Error(), "workspace_checkout") {
		t.Fatalf("the refusal does not name the way to change folded data: %v", err)
	}
}

func TestAVersionIsSavedOnlyInAWayTheWorkspaceKnows(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	fax := workspace.Via{Kind: "fax", Name: "传真机"}
	if _, err := f.store.CreatePage(ctx, f.alice, "a.html", []byte("<p>a"), fax, ""); !errors.Is(err, workspace.ErrInvalid) {
		t.Fatalf("a page saved by fax: %v", err)
	}
	if pages, err := f.store.ListPages(ctx); err != nil || len(pages) != 0 {
		t.Fatalf("the refused page was saved: %+v, %v", pages, err)
	}
	page, err := f.store.CreatePage(ctx, f.alice, "a.html", []byte("<p>a"), workspace.Web, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.SaveVersion(ctx, f.alice, page.ID, 1, []byte("<p>b"), fax, ""); !errors.Is(err, workspace.ErrInvalid) {
		t.Fatalf("a version saved by fax: %v", err)
	}
	if summary, _, err := f.store.Version(ctx, page.ID, 0); err != nil || summary.Latest.Version != 1 {
		t.Fatalf("the refused version was saved as v%d: %v", summary.Latest.Version, err)
	}
}

func TestATransferLinkDownloadsOrUploads(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	page, err := f.store.CreatePage(ctx, f.alice, "a.html", []byte("<p>a"), workspace.Web, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, direction := range []workspace.Direction{"", "sideways"} {
		_, _, err := f.store.CreateTransfer(ctx, workspace.Transfer{Direction: direction, PageID: page.ID, Version: 1, Actor: f.alice, Via: claude("agent:a")})
		if !errors.Is(err, workspace.ErrInvalid) {
			t.Errorf("a link that goes %q: %v", direction, err)
		}
	}
}

func TestPresenceForgetsATabThatWentQuiet(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	page, err := f.store.CreatePage(ctx, f.alice, "a.html", []byte("<p>a"), workspace.Web, "")
	if err != nil {
		t.Fatal(err)
	}
	f.open(f.alice, "one", page.ID, 1, true)
	*f.now = f.now.Add(workspace.ViewingLife - time.Second)
	if viewers := f.store.Presence()[page.ID].Viewers; len(viewers) != 1 {
		t.Fatalf("viewers a second before the tab's time is up = %+v", viewers)
	}
	*f.now = f.now.Add(time.Second)
	if presence, ok := f.store.Presence()[page.ID]; ok {
		t.Fatalf("a tab quiet for %v still has the page open: %+v", workspace.ViewingLife, presence)
	}
}

// TestAnExpiredPageOfADeletedAccountLeavesNoActivity looks in the deleted
// account's activity. The event must not be written at all: one without an
// account is in nobody's activity, and stays in the table.
func TestAnExpiredPageOfADeletedAccountIsRecordedForNobody(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t)
	page, err := f.store.CreatePage(ctx, f.bob, "b.html", []byte("<title>乙</title>"), workspace.Web, "")
	if err != nil {
		t.Fatal(err)
	}
	if err := f.store.DeletePage(ctx, f.bob, page.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.store.RemoveAccount(ctx, f.bob.AccountID); err != nil {
		t.Fatal(err)
	}
	*f.now = f.now.AddDate(0, 0, workspace.TrashDays)
	if err := f.store.Upkeep(ctx); err != nil {
		t.Fatal(err)
	}
	if events, err := f.store.Activity(ctx, workspace.Actor{}, activity.Query{Limit: 10}); err != nil || len(events) != 0 {
		t.Fatalf("activity without an account: %+v, %v", events, err)
	}
}
