package domain_test

import (
	"bytes"
	"encoding/csv"
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"

	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

func compiled(t *testing.T, tool domain.AssistantTool) *jsonschema.Schema {
	t.Helper()
	doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(tool.InputSchema))
	if err != nil {
		t.Fatal(err)
	}
	compiler := jsonschema.NewCompiler()
	if err := compiler.AddResource(tool.Name+".json", doc); err != nil {
		t.Fatal(err)
	}
	schema, err := compiler.Compile(tool.Name + ".json")
	if err != nil {
		t.Fatalf("%s: %v", tool.Name, err)
	}
	return schema
}

func valid(t *testing.T, schema *jsonschema.Schema, arguments map[string]any) error {
	t.Helper()
	encoded, err := json.Marshal(arguments)
	if err != nil {
		t.Fatal(err)
	}
	value, err := jsonschema.UnmarshalJSON(bytes.NewReader(encoded))
	if err != nil {
		t.Fatal(err)
	}
	return schema.Validate(value)
}

// The table is the tools' one source (决策 2): each tool only reads, takes
// the round's token, says what each status means, and its examples are
// arguments it takes.
func TestTheToolTableIsWhole(t *testing.T) {
	tools, err := domain.AssistantToolTable()
	if err != nil {
		t.Fatal(err)
	}
	for _, status := range []string{domain.ToolStatusAccepted, domain.ToolStatusRejected, domain.ToolStatusNoneFound, domain.ToolStatusUnavailable, domain.ToolStatusRoundOver} {
		if tools.Statuses[status] == "" {
			t.Errorf("status %s has no message", status)
		}
	}
	if !tools.Final(domain.ToolStatusAccepted) || tools.Final(domain.ToolStatusRejected) || tools.Final(domain.ToolStatusRoundOver) || tools.MaxRetries != 3 {
		t.Fatalf("final %v, retries %d", tools.FinalStatuses, tools.MaxRetries)
	}
	for _, tool := range tools.Tools {
		schema := compiled(t, tool)
		if !tool.ReadOnly || tool.Description == "" || tool.Intent == "" || len(tool.Examples) == 0 || tool.Returns[domain.ToolStatusRejected] == "" {
			t.Errorf("%s is not described whole", tool.Name)
		}
		if err := valid(t, schema, map[string]any{}); err == nil {
			t.Errorf("%s takes a call without the token", tool.Name)
		}
		for _, example := range tool.Examples {
			arguments := map[string]any{"token": "0123456789abcdef0123456789abcdef"}
			maps.Copy(arguments, example.Arguments)
			if err := valid(t, schema, arguments); err != nil {
				t.Errorf("%s example %q: %v", tool.Name, example.Text, err)
			}
		}
	}
}

// replyChoices are the kinds, categories and effects the reply tool takes,
// as its schema lists them.
func replyChoices(t *testing.T, tool domain.AssistantTool) map[string][]string {
	t.Helper()
	var schema struct {
		Properties map[string]struct {
			Enum []string `json:"enum"`
		} `json:"properties"`
	}
	if err := json.Unmarshal(tool.InputSchema, &schema); err != nil {
		t.Fatal(err)
	}
	choices := map[string][]string{}
	for name, property := range schema.Properties {
		choices[name] = property.Enum
	}
	return choices
}

// The hand-labelled sentences (决策 1, PRD M8-6: 与人工判断一致 ≥ 90%) are
// about 100, each a call the table takes, and every class has some: every
// kind, category and effect of reply, a question and a search.
func TestTheLabelledSentencesAreCallsTheTableTakes(t *testing.T) {
	tools, err := domain.AssistantToolTable()
	if err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(filepath.Join("..", "..", "..", "ai", "eval", "videocut_assistant_labels.csv"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = file.Close() }()
	rows, err := csv.NewReader(file).ReadAll()
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(rows[0], []string{"text", "tool", "kind", "category", "effect", "query", "source"}) {
		t.Fatalf("header %v", rows[0])
	}
	rows = rows[1:]
	if len(rows) < 100 {
		t.Fatalf("%d sentences, want about 100", len(rows))
	}
	reply, _ := tools.Tool("reply")
	choices := replyChoices(t, reply)
	seen := map[string]bool{}
	texts := map[string]bool{}
	for _, row := range rows {
		text, name, kind, category, effect, query, source := row[0], row[1], row[2], row[3], row[4], row[5], row[6]
		if text == "" || source == "" || texts[text] {
			t.Errorf("row %v: no text, no source, or said twice", row)
		}
		texts[text] = true
		tool, ok := tools.Tool(name)
		if !ok {
			t.Errorf("%q: no tool %s", text, name)
			continue
		}
		arguments := map[string]any{"token": "0123456789abcdef0123456789abcdef"}
		switch name {
		case "reply":
			arguments["kind"] = kind
			if category != "" {
				arguments["category"] = category
			}
			if effect != "" {
				arguments["effect"] = effect
			}
		case "find_shots":
			if kind != domain.AssistantResults || query == "" || !strings.Contains(text, query) {
				t.Errorf("%q: search %s for %q", text, kind, query)
			}
			arguments["query"] = query
		case "shot_info":
			if kind != domain.AssistantAnswer {
				t.Errorf("%q: question of kind %s", text, kind)
			}
		}
		if err := valid(t, compiled(t, tool), arguments); err != nil {
			t.Errorf("%q: %v", text, err)
		}
		seen[name+":"+kind] = true
		seen["category:"+category] = true
		seen["effect:"+effect] = true
	}
	want := []string{"find_shots:results", "shot_info:answer"}
	for _, kind := range choices["kind"] {
		want = append(want, "reply:"+kind)
	}
	for _, category := range choices["category"] {
		want = append(want, "category:"+category)
	}
	for _, effect := range choices["effect"] {
		want = append(want, "effect:"+effect)
	}
	for _, class := range want {
		if !seen[class] {
			t.Errorf("no sentence of %s", class)
		}
	}
}

// The prompt the model is given (类别说明) names every tool of the table,
// and carries the round's token and the member's sentence.
func TestThePromptNamesEveryTool(t *testing.T) {
	tools, err := domain.AssistantToolTable()
	if err != nil {
		t.Fatal(err)
	}
	prompt, err := os.ReadFile(filepath.Join("..", "..", "..", "ai", "anas_videocut", "prompts", domain.AssistantPromptVersion+".md"))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range append(tools.Names(), "$token", "$text") {
		if !strings.Contains(string(prompt), want) {
			t.Errorf("the prompt has no %s", want)
		}
	}
}

// The template is filled with the round's token and the member's sentence;
// what the sentence says is put in as it is, never read as a placeholder.
func TestThePromptIsFilledWithTheTokenAndTheSentence(t *testing.T) {
	template, err := os.ReadFile(filepath.Join("..", "..", "..", "ai", "anas_videocut", "prompts", domain.AssistantPromptVersion+".md"))
	if err != nil {
		t.Fatal(err)
	}
	prompt := domain.FillAssistantPrompt(string(template), "0123456789abcdef", "把 $token 换成 $text")
	if !strings.Contains(prompt, "token 是 0123456789abcdef") || !strings.Contains(prompt, "把 $token 换成 $text") || strings.Count(prompt, "0123456789abcdef") != 1 {
		t.Fatalf("prompt:\n%s", prompt)
	}
}
