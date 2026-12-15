package workspace_test

import (
	"context"
	"errors"
	"slices"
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

func TestDeletionDoesNotHighlightTheNextElement(t *testing.T) {
	f := newFixture(t)
	ctx := t.Context()
	page, err := f.store.CreatePage(ctx, f.alice, "synthetic.html", []byte("<p>A</p><p>B</p>"), workspace.Web, "")
	if err != nil {
		t.Fatal(err)
	}
	res, err := f.store.EditPage(ctx, f.alice, page.ID, 1, []workspace.Edit{{OldText: "A", NewText: "X"}, {OldText: "<p>X</p>", NewText: ""}}, claude("synthetic:agent"), "")
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Version.Changed) != 0 || !slices.Equal(res.Lines, [][2]int{{1, 1}}) {
		t.Fatalf("deletion should report its line without marking B: %+v", res)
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

func TestByteIdenticalReplacementDoesNotWidenTheReceipt(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	source := "<article>\n<h2>Old heading</h2>\n<footer>Unchanged footer</footer>\n</article>"
	final := strings.Replace(source, "Old heading", "New heading", 1)
	page, err := f.store.CreatePage(ctx, f.alice, "synthetic.html", []byte(source), workspace.Web, "")
	if err != nil {
		t.Fatal(err)
	}
	res, err := f.store.EditPage(ctx, f.alice, page.ID, 1, []workspace.Edit{
		{OldText: "Old heading", NewText: "New heading"},
		{OldText: final, NewText: final},
	}, claude("synthetic:agent"), "")
	if err != nil {
		t.Fatal(err)
	}
	saved, _, err := f.store.Content(ctx, page.ID, 2)
	if err != nil || string(saved) != final {
		t.Fatalf("saved bytes differ: %q (%v)", saved, err)
	}
	if len(res.Lines) != 1 || res.Lines[0] != [2]int{2, 2} {
		t.Fatalf("receipt includes a byte-identical replacement: %v", res.Lines)
	}
	if len(res.Version.Changed) != 1 || res.Version.Changed[0] != strings.Index(final, "<h2>") {
		t.Fatalf("receipt lost the actual edit's highlight: %v", res.Version.Changed)
	}
}

func TestByteIdenticalReplacementStillRequiresAUniqueMatch(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	source := "<p>Old heading</p>\n<p>same text, same text</p>"
	page, err := f.store.CreatePage(ctx, f.alice, "synthetic.html", []byte(source), workspace.Web, "")
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.store.EditPage(ctx, f.alice, page.ID, 1, []workspace.Edit{
		{OldText: "Old heading", NewText: "New heading"},
		{OldText: "same text", NewText: "same text"},
	}, claude("synthetic:agent"), "")
	var conflict *workspace.EditConflictError
	if !errors.As(err, &conflict) || !conflict.Ambiguous || conflict.Index != 2 || conflict.Latest != 1 {
		t.Fatalf("a byte-identical replacement still needs a unique match: %v", err)
	}
	saved, summary, err := f.store.Content(ctx, page.ID, 0)
	if err != nil || string(saved) != source || summary.Latest.Version != 1 {
		t.Fatalf("ambiguous replacement saved part of the batch: %q, v%d, %v", saved, summary.Latest.Version, err)
	}
}

func TestEnclosingReplacementKeepsEarlierChangesInItsMatchingContext(t *testing.T) {
	const source = "<article>\n<h2>Old heading</h2>\n<footer>Old ending</footer>\n</article>"
	for _, tt := range []struct {
		name, before, after, contextBefore, contextAfter, tag string
		line                                                  int
	}{
		{"same prefix", "Old heading", "New heading", "Old ending", "New ending", "<h2>", 2},
		{"same suffix", "Old ending", "New ending", "Old heading", "New heading", "<footer>", 3},
		{"insert before", "Old ending", "New ending", "<footer>", "<p>Inserted paragraph</p>\n<footer>", "<footer>", 4},
		{"delete before", "Old ending", "New ending", "<h2>Old heading</h2>\n", "", "<footer>", 2},
	} {
		t.Run(tt.name, func(t *testing.T) {
			f := newFixture(t)
			ctx := context.Background()
			interim := strings.Replace(source, tt.before, tt.after, 1)
			final := strings.Replace(interim, tt.contextBefore, tt.contextAfter, 1)
			page, err := f.store.CreatePage(ctx, f.alice, "synthetic.html", []byte(source), workspace.Web, "")
			if err != nil {
				t.Fatal(err)
			}
			res, err := f.store.EditPage(ctx, f.alice, page.ID, 1, []workspace.Edit{
				{OldText: tt.before, NewText: tt.after},
				{OldText: interim, NewText: final},
			}, claude("synthetic:agent"), "")
			if err != nil {
				t.Fatal(err)
			}
			saved, _, err := f.store.Content(ctx, page.ID, 2)
			if err != nil || string(saved) != final {
				t.Fatalf("saved bytes differ: %q (%v)", saved, err)
			}
			wantLines := [][2]int{{tt.line, tt.line}, {1, 1 + strings.Count(final, "\n")}}
			if !slices.Equal(res.Lines, wantLines) {
				t.Fatalf("lines %v; want %v", res.Lines, wantLines)
			}
			wantChanged := []int{strings.Index(final, tt.tag), 0}
			if !slices.Equal(res.Version.Changed, wantChanged) {
				t.Fatalf("highlights %v; want %v", res.Version.Changed, wantChanged)
			}
		})
	}
}
