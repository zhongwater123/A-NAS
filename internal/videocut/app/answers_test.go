package app

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

// The outline's schema gives each part its own limit of pictures, by
// prefixItems (ai/anas_videocut/algo/plan.py): a picture past its music
// part's slots is never filled, and the job failed at rendering once the
// round had been spent. The checker has to honour prefixItems for that.
func TestAnOutlineWithMorePicturesThanAPartHasSlotsIsRefused(t *testing.T) {
	part := func(slots int) string {
		return fmt.Sprintf(`{"type":"object","required":["scenes"],"properties":{"scenes":{"type":"array","minItems":1,"maxItems":%d}}}`, slots)
	}
	schema := json.RawMessage(`{"type":"object","required":["parts"],"properties":{"parts":{"type":"array","minItems":2,"maxItems":2,` +
		`"prefixItems":[` + part(2) + `,` + part(8) + `],"items":false}}}`)
	scenes := func(part, n int) string {
		queries := make([]string, n)
		for i := range queries {
			queries[i] = fmt.Sprintf(`{"query":"海 %d-%d"}`, part, i)
		}
		return "[" + strings.Join(queries, ",") + "]"
	}
	answer := func(first, second int) json.RawMessage {
		return json.RawMessage(fmt.Sprintf(`{"parts":[{"scenes":%s},{"scenes":%s}]}`, scenes(0, first), scenes(1, second)))
	}
	if reasons := checkAnswer(schema, answer(2, 8), StepOutline); len(reasons) != 0 {
		t.Fatalf("an outline within each part's slots = %v", reasons)
	}
	reasons := checkAnswer(schema, answer(3, 2), StepOutline)
	if len(reasons) == 0 || !strings.Contains(strings.Join(reasons, "\n"), "/parts/0/scenes") {
		t.Fatalf("three pictures in a part of two slots = %v", reasons)
	}
}

// The outline's schema writes the card ids once, in $defs, and each part's
// cards name them by a local $ref (ai/anas_videocut/algo/plan.py, #1136):
// the checker resolves it inside the brief's own schema, and a card outside
// the catalog is still refused at its place in the answer.
func TestAnOutlinesCardsAreCheckedAgainstTheCatalogWrittenOnce(t *testing.T) {
	part := `{"type":"object","required":["scenes"],"properties":{"scenes":{"type":"array","minItems":1,"items":{` +
		`"type":"object","required":["cards"],"properties":{"cards":{"type":"array","minItems":1,"maxItems":3,"items":{"$ref":"#/$defs/cardId"}}}}}}}`
	schema := json.RawMessage(`{"$defs":{"cardId":{"type":"string","enum":["v1-0","v2-0"]}},"type":"object","required":["parts"],` +
		`"properties":{"parts":{"type":"array","minItems":2,"maxItems":2,"prefixItems":[` + part + `,` + part + `],"items":false}}}`)
	answer := func(second string) json.RawMessage {
		return json.RawMessage(`{"parts":[{"scenes":[{"query":"海","cards":["v1-0"]}]},{"scenes":[{"query":"山","cards":["v2-0",` + second + `]}]}]}`)
	}
	if reasons := checkAnswer(schema, answer(`"v2-0"`), StepOutline); len(reasons) != 0 {
		t.Fatalf("cards of the catalog = %v", reasons)
	}
	reasons := checkAnswer(schema, answer(`"v9-0"`), StepOutline)
	if len(reasons) != 1 || !strings.HasPrefix(reasons[0], "/parts/1/scenes/0/cards/1：") {
		t.Fatalf("a card outside the catalog = %v", reasons)
	}
}

// The limits of an outline's text are counted in characters, as the prompt
// says them (plan-step-1.md): 2 KiB of bytes was about 680 Chinese characters,
// less than an outline of four parts takes. Card names are not text.
func TestAnOutlinesTextIsCountedInCharactersWithoutCardNames(t *testing.T) {
	schema := json.RawMessage(`{"type":"object"}`)
	field := strings.Repeat("海", maxAnswerRunes)
	parts := make([]string, 12)
	for i := range parts {
		parts[i] = fmt.Sprintf(`{"summary":%q,"cards":["%s"]}`, field, strings.Repeat("v", 100))
	}
	within := json.RawMessage(`{"parts":[` + strings.Join(parts, ",") + `]}`)
	if reasons := checkAnswer(schema, within, StepOutline); len(reasons) != 0 {
		t.Fatalf("12 fields of %d characters (%d in all), long card names = %v", maxAnswerRunes, 12*maxAnswerRunes, reasons)
	}
	over := json.RawMessage(`{"parts":[` + strings.Join(append(parts, fmt.Sprintf(`{"summary":%q}`, field)), ",") + `]}`)
	if reasons := checkAnswer(schema, over, StepOutline); len(reasons) != 1 || !strings.Contains(reasons[0], "超过 1500 字") {
		t.Fatalf("13 fields of %d characters = %v", maxAnswerRunes, reasons)
	}
	if reasons := checkAnswer(schema, json.RawMessage(fmt.Sprintf(`{"opening":%q}`, field+"海")), StepOutline); len(reasons) != 1 {
		t.Fatalf("a field of %d characters = %v", maxAnswerRunes+1, reasons)
	}
	design := strings.Repeat("海", maxDesignRunes)
	if reasons := checkAnswer(schema, json.RawMessage(fmt.Sprintf(`{"design":%q}`, design)), StepOutline); len(reasons) != 0 {
		t.Fatalf("a design of %d characters = %v", maxDesignRunes, reasons)
	}
	if reasons := checkAnswer(schema, json.RawMessage(fmt.Sprintf(`{"design":%q}`, design+"海")), StepOutline); len(reasons) != 1 || !strings.Contains(reasons[0], "超过 300 字") {
		t.Fatalf("a design of %d characters = %v", maxDesignRunes+1, reasons)
	}
	// Only the outline's own design may be that long: a field of the same name elsewhere, or in the second step's
	// answer, is a field like any other.
	for _, elsewhere := range []struct {
		answer string
		step   string
	}{{fmt.Sprintf(`{"parts":[{"design":%q}]}`, field+"海"), StepOutline}, {fmt.Sprintf(`{"design":%q}`, field+"海"), StepShots}} {
		if reasons := checkAnswer(schema, json.RawMessage(elsewhere.answer), elsewhere.step); len(reasons) != 1 || !strings.Contains(reasons[0], "超过 120 字") {
			t.Fatalf("a design of %d characters in %s (%s) = %v", maxAnswerRunes+1, elsewhere.answer[:12], elsewhere.step, reasons)
		}
	}
}

// No two pictures of an outline ask for the same: the schema cannot say it,
// so the prompt did alone until VideoCut checked it (改动 6 of
// docs/specs/videocut-plan-prompt.md). A query asked twice, across parts or
// within one, is refused where it repeats, naming where it was first; the
// spaces around a query do not make it another.
func TestAnOutlinesQueriesAreAllDifferent(t *testing.T) {
	schema := json.RawMessage(`{"type":"object"}`)
	answer := func(second, third string) json.RawMessage {
		return json.RawMessage(fmt.Sprintf(`{"parts":[{"scenes":[{"query":"雨夜车窗上的雨滴","cards":["v1-0"]},{"query":%q,"cards":["v1-1"]}]},`+
			`{"scenes":[{"query":%q,"cards":["v2-0"]}]}]}`, second, third))
	}
	if reasons := checkAnswer(schema, answer("江边远眺高楼的灯火", "清晨渡轮靠岸"), StepOutline); len(reasons) != 0 {
		t.Fatalf("three queries, all different = %v", reasons)
	}
	reasons := checkAnswer(schema, answer("江边远眺高楼的灯火", " 雨夜车窗上的雨滴 "), StepOutline)
	if len(reasons) != 1 || !strings.HasPrefix(reasons[0], "/parts/1/scenes/0/query：") ||
		!strings.Contains(reasons[0], "/parts/0/scenes/0/query") || !strings.Contains(reasons[0], "互不重复") {
		t.Fatalf("a query asked again in another part = %v", reasons)
	}
	reasons = checkAnswer(schema, answer("雨夜车窗上的雨滴", "雨夜车窗上的雨滴"), StepOutline)
	if len(reasons) != 2 || !strings.HasPrefix(reasons[0], "/parts/0/scenes/1/query：") || !strings.HasPrefix(reasons[1], "/parts/1/scenes/0/query：") {
		t.Fatalf("one query asked three times = %v", reasons)
	}
	// The second step's pictures repeat nothing an outline would: the check is the outline's.
	if reasons := checkAnswer(schema, answer("雨夜车窗上的雨滴", "雨夜车窗上的雨滴"), StepShots); len(reasons) != 0 {
		t.Fatalf("the shots step = %v", reasons)
	}
}

// A card goes into one picture of an outline alone: in two, the film shows
// the same footage twice. The schema cannot say it, so VideoCut refuses the
// card where it comes again, naming the picture that took it first. A card
// named twice in one picture is still that picture's: the second step lists
// its beats once.
func TestAnOutlinesCardIsInOnePictureAlone(t *testing.T) {
	schema := json.RawMessage(`{"type":"object"}`)
	answer := func(first, second string) json.RawMessage {
		return json.RawMessage(fmt.Sprintf(`{"parts":[{"scenes":[{"query":"海","cards":%s}]},{"scenes":[{"query":"山","cards":%s}]}]}`, first, second))
	}
	if reasons := checkAnswer(schema, answer(`["v1-0","v1-1","v1-0"]`, `["v2-0"]`), StepOutline); len(reasons) != 0 {
		t.Fatalf("each card in one picture = %v", reasons)
	}
	reasons := checkAnswer(schema, answer(`["v1-0","v1-1"]`, `["v2-0","v1-1"]`), StepOutline)
	if len(reasons) != 1 || !strings.HasPrefix(reasons[0], "/parts/1/scenes/0/cards/1：") ||
		!strings.Contains(reasons[0], "v1-1") || !strings.Contains(reasons[0], "/parts/0/scenes/0") || !strings.Contains(reasons[0], "只放进一个画面") {
		t.Fatalf("a card in two pictures = %v", reasons)
	}
}

// With fewer cards than parts no outline can keep each card to one picture:
// the schema asks every part for a picture with a card. Such a job is planned
// with cards used again, as before the check, not refused until it fails.
func TestAnOutlineShortOfCardsMayUseOneAgain(t *testing.T) {
	schema := func(cards string) json.RawMessage {
		return json.RawMessage(`{"$defs":{"cardId":{"type":"string","enum":[` + cards + `]}},"type":"object"}`)
	}
	answer := json.RawMessage(`{"parts":[{"scenes":[{"query":"海","cards":["v1-0"]}]},{"scenes":[{"query":"山","cards":["v1-1"]}]},` +
		`{"scenes":[{"query":"海","cards":["v1-0"]}]}]}`)
	reasons := checkAnswer(schema(`"v1-0","v1-1"`), answer, StepOutline)
	if len(reasons) != 1 || !strings.HasPrefix(reasons[0], "/parts/2/scenes/0/query：") {
		t.Fatalf("two cards for three parts, a query asked twice = %v", reasons)
	}
	reasons = checkAnswer(schema(`"v1-0","v1-1","v1-2"`), answer, StepOutline)
	if len(reasons) != 2 || !strings.HasPrefix(reasons[1], "/parts/2/scenes/0/cards/0：") {
		t.Fatalf("a card for each part, one used twice = %v", reasons)
	}
}
