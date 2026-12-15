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
	scenes := func(n int) string { return "[" + strings.TrimSuffix(strings.Repeat(`{"query":"海"},`, n), ",") + "]" }
	answer := func(first, second int) json.RawMessage {
		return json.RawMessage(fmt.Sprintf(`{"parts":[{"scenes":%s},{"scenes":%s}]}`, scenes(first), scenes(second)))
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
		return json.RawMessage(`{"parts":[{"scenes":[{"cards":["v1-0"]}]},{"scenes":[{"cards":["v2-0",` + second + `]}]}]}`)
	}
	if reasons := checkAnswer(schema, answer(`"v1-0"`), StepOutline); len(reasons) != 0 {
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
