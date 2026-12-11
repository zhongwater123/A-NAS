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
	if got := updateEditSpans(spans, 10, 20, 13); !slices.Equal(got, want) {
		t.Fatalf("surviving spans = %v; want %v", got, want)
	}
}
