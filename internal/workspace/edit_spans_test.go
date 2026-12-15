package workspace

import (
	"slices"
	"testing"
)

func TestEditSpansFollowTheTextThatSurvives(t *testing.T) {
	// Bytes [10,20) are replaced by [10,13). Earlier changes to text
	// before or after it stay, but references into removed text do not.
	spans := []editSpan{
		{2, 5}, {8, 10}, {10, 10}, {10, 12}, {12, 13}, {15, 15}, {16, 20},
		{5, 16}, {14, 24}, {6, 23}, {20, 21}, {28, 29}, {31, 31},
	}
	want := []editSpan{
		{2, 5}, {8, 10}, {10, 10}, {5, 10}, {13, 17}, {6, 16},
		{13, 14}, {21, 22}, {24, 24},
	}
	if got := updateEditSpans(spans, 10, 20, 13, 0, 0); !slices.Equal(got, want) {
		t.Fatalf("surviving spans = %v; want %v", got, want)
	}
}

func TestUnchangedEditEdgesDoNotSplitUTF8Runes(t *testing.T) {
	for _, tt := range []struct {
		old, new       string
		prefix, suffix int
	}{
		{"<p>中</p>", "<p>串</p>", 3, 4},
		{"<p>©</p>", "<p>é</p>", 3, 4},
		{"<p>字</p>", "<p>字前</p>", 6, 4},
		{"<p>字前</p>", "<p>字</p>", 6, 4},
	} {
		prefix, suffix := unchangedEditEdges(tt.old, tt.new)
		if prefix != tt.prefix || suffix != tt.suffix {
			t.Errorf("%q → %q: edges %d/%d; want %d/%d", tt.old, tt.new, prefix, suffix, tt.prefix, tt.suffix)
		}
	}
}

func TestEditSpansOnlyKeepWholeSpansInUnchangedContext(t *testing.T) {
	spans := []editSpan{{2, 5}, {10, 15}, {10, 17}, {25, 30}, {23, 30}, {31, 32}}
	// The entire replacement covers [10,30), with a stable 5-byte prefix
	// and suffix. The earlier spans that cross an interior boundary should
	// not survive just because a small fragment happens to match.
	want := []editSpan{{2, 5}, {10, 15}, {28, 33}, {34, 35}}
	if got := updateEditSpans(spans, 10, 30, 33, 5, 5); !slices.Equal(got, want) {
		t.Fatalf("surviving spans = %v; want %v", got, want)
	}
}
