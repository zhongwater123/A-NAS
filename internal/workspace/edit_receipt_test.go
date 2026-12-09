package workspace_test

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/workspace"
)

func TestAReplacementDoesNotHighlightTextRemovedByALaterEdit(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	prefix := "<article>\n<section>" + strings.Repeat("unchanged prior content ", 10) + "</section>\n"
	suffix := "\n<footer>unchanged later content</footer>\n</article>"
	before := "<section>\n<p>old-text</p>\n<p>Some follow-up text that gets removed in the second edit.</p>\n</section>"
	intermediate := strings.Replace(before, "old-text", "an intermediate line\nthat will not exist in the final version", 1)
	final := "<aside>new content</aside>"
	page, err := f.store.CreatePage(ctx, f.alice, "synthetic.html", []byte(prefix+before+suffix), workspace.Web, "")
	if err != nil {
		t.Fatal(err)
	}
	res, err := f.store.EditPage(ctx, f.alice, page.ID, 1, []workspace.Edit{{OldText: "old-text", NewText: "an intermediate line\nthat will not exist in the final version"}, {OldText: intermediate, NewText: final}}, claude("synthetic:agent"), "synthetic")
	if err != nil {
		t.Fatal(err)
	}
	source, _, err := f.store.Content(ctx, page.ID, 2)
	if err != nil || string(source) != prefix+final+suffix {
		t.Fatalf("saved bytes differ: %q (%v)", source, err)
	}
	if len(res.Lines) != 1 || res.Lines[0] != [2]int{3, 3} {
		t.Fatalf("the receipt refers to lines outside the final replacement: %v", res.Lines)
	}
	if len(res.Version.Changed) != 1 || res.Version.Changed[0] != len(prefix) {
		t.Fatalf("the saved page is correct, but highlights include an unrelated element: %v", res.Version.Changed)
	}
}

func TestAnOverlappingMatchRefusesTheWholeEdit(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	source := "<p>Keep this</p>\n<p>哈哈哈</p>"
	page, err := f.store.CreatePage(ctx, f.alice, "synthetic.html", []byte(source), workspace.Web, "")
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.store.EditPage(ctx, f.alice, page.ID, 1, []workspace.Edit{
		{OldText: "Keep this", NewText: "Do not save this"},
		{OldText: "哈哈", NewText: "笑"},
	}, claude("synthetic:agent"), "")
	var conflict *workspace.EditConflictError
	if !errors.As(err, &conflict) || !conflict.Ambiguous || conflict.Index != 2 || conflict.Latest != 1 ||
		!strings.Contains(err.Error(), "occurs more than once") {
		t.Fatalf("overlapping candidates must be ambiguous: %v", err)
	}
	got, summary, err := f.store.Content(ctx, page.ID, 0)
	if err != nil || string(got) != source || summary.Latest.Version != 1 {
		t.Fatalf("ambiguous second replacement saved part of the batch: %q, v%d, %v", got, summary.Latest.Version, err)
	}
}
