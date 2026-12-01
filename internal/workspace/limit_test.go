package workspace_test

import (
	"encoding/json"
	"fmt"
	"os"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/workspace"
)

// The browser refuses a file over the limit before sending it and says the
// limit to the member; its test reads the same sample
// (web/src/workspace/parts.test.ts).
func TestTheBrowserChecksTheSamePageLimit(t *testing.T) {
	raw, err := os.ReadFile("testdata/page-limit.json")
	if err != nil {
		t.Fatal(err)
	}
	var sample struct {
		MaxPageBytes int    `json:"maxPageBytes"`
		Said         string `json:"said"`
	}
	if err := json.Unmarshal(raw, &sample); err != nil {
		t.Fatal(err)
	}
	if sample.MaxPageBytes != workspace.MaxPageBytes {
		t.Fatalf("the sample says %d bytes, the store keeps %d", sample.MaxPageBytes, workspace.MaxPageBytes)
	}
	if said := fmt.Sprintf("%d MB", workspace.MaxPageBytes>>20); sample.Said != said {
		t.Fatalf("the sample says %q, the limit is %q", sample.Said, said)
	}
}
