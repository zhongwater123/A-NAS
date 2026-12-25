package cloak

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

// The card is made from a call as the model wrote it, and the tool then
// asks for what the MCP server sends; both must be the same call. The cases
// are shared with ai/tests/test_anas_mcp.py, which checks that the server
// sends each one so.
func TestTheToolSendsTheCallTheCardWasMadeFrom(t *testing.T) {
	data, err := os.ReadFile("../../ai/tests/fixtures/cloak-apply.json")
	if err != nil {
		t.Fatal(err)
	}
	var calls []struct {
		Tool          string
		Written, Sent json.RawMessage
	}
	if err := json.Unmarshal(data, &calls); err != nil {
		t.Fatal(err)
	}
	digests := map[string]bool{}
	seen := map[string]bool{}
	for _, c := range calls {
		tool := strings.TrimPrefix(c.Tool, "mcp__anas__")
		seen[tool] = true
		var got [2]string
		for i, raw := range []json.RawMessage{c.Written, c.Sent} {
			into, ok := toolArgs(tool)
			if !ok {
				t.Fatalf("%s is no tool of the cloak", c.Tool)
			}
			if got[i], err = canonical(tool, raw, into); err != nil {
				t.Fatalf("%s %s: %v", tool, raw, err)
			}
		}
		if got[0] != got[1] {
			t.Errorf("%s: the card's call %s and the tool's %s differ", tool, c.Written, c.Sent)
		}
		if digests[got[0]] {
			t.Errorf("%s %s has another call's digest", tool, c.Sent)
		}
		digests[got[0]] = true
	}
	for _, tool := range Tools {
		if !seen[tool] {
			t.Errorf("no case for %s", tool)
		}
	}
}
