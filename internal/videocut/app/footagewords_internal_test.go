package app

import (
	"encoding/json"
	"fmt"
	"testing"
)

// The photo library describes a card of many key frames from some of them,
// so its description may have fewer beats than the card: each of the card's
// takes the one its first key frame is in, and one in none says nothing.
func TestADescriptionIsReadByTheCardsBeats(t *testing.T) {
	description := json.RawMessage(`{"summary":"出海","scene":"海面","camera":"船上","beats":[
		{"frames":[1,2],"shot_size":"远景","what":"海"},{"frames":[4,4],"shot_size":"近景","what":"鲸鱼"}]}`)
	// Key frames 1–5 in the beats 1, 1, 2, 3, 3.
	got, err := byBeats(description, []int{0, 2, 3})
	if err != nil {
		t.Fatal(err)
	}
	var about cardAbout
	if err := json.Unmarshal(got, &about); err != nil {
		t.Fatal(err)
	}
	if about.Summary != "出海" || about.Scene != "海面" || len(about.Beats) != 3 ||
		about.Beats[0].What != "海" || about.Beats[1].What != "" || about.Beats[2].What != "鲸鱼" || about.Beats[2].ShotSize != "近景" {
		t.Fatalf("read as %s", got)
	}
	if _, err := byBeats(json.RawMessage(`[`), []int{0}); err == nil {
		t.Fatal("an unreadable description was read")
	}
}

// The words kept are bounded.
func TestTheWordsKeptAreBounded(t *testing.T) {
	var words footageWords
	for i := range 3 * footageWordsVideos {
		key := footageKey{asset: fmt.Sprint(i)}
		words.keep(key, map[int]json.RawMessage{})
		if _, ok := words.get(key); !ok || len(words.videos) > footageWordsVideos {
			t.Fatalf("video %d: %d kept", i, len(words.videos))
		}
	}
}
