package app

import (
	"encoding/json"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

func TestVenusHistoryBoundsAndCompatibility(t *testing.T) {
	previous, err := json.Marshal(domain.VenusTimeline{Revision: 1})
	if err != nil {
		t.Fatal(err)
	}
	stack := string(previous)
	for rev := 2; rev <= 34; rev++ {
		stack, err = pushHistory(stack, domain.VenusTimeline{Revision: rev})
		if err != nil {
			t.Fatal(err)
		}
		legacy, err := decodeVenusTimeline("p", stack)
		if err != nil || legacy.Revision != rev {
			t.Fatalf("legacy reader: %v %v", legacy, err)
		}
	}
	for rev := 34; rev >= 3; rev-- {
		var got domain.VenusTimeline
		got, stack, err = popHistory(stack)
		if err != nil || got.Revision != rev {
			t.Fatalf("revision %d: %v %v", rev, got, err)
		}
	}
	if stack != "" {
		t.Fatalf("extra history: %s", stack)
	}
}
