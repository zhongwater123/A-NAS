package main

import (
	"bytes"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/videocut/db"
)

// videocut-export writes the assistant's two tables (#887), and lists them
// in its usage.
func TestVideoCutExportWritesTheAssistantsTables(t *testing.T) {
	root := t.TempDir()
	database, err := db.Open(t.Context(), root)
	if err != nil {
		t.Fatal(err)
	}
	if err := database.Close(); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ANAS_VIDEOCUT_ROOT", root)
	for table, header := range map[string]string{"assistant-messages": "message_id,project_id,", "assistant-ratings": "message_id,project_id,rating,"} {
		var stdout, stderr bytes.Buffer
		if err := runVideoCutExport([]string{table}, &stdout, &stderr); err != nil {
			t.Fatal(err)
		}
		if !strings.HasPrefix(stdout.String(), "\xef\xbb\xbf"+header) || stderr.Len() != 0 {
			t.Fatalf("%s: stdout %q, stderr %q", table, stdout.String(), stderr.String())
		}
	}
	var stdout, stderr bytes.Buffer
	if err := runVideoCutExport(nil, &stdout, &stderr); err == nil || !strings.Contains(stderr.String(), "  assistant-messages ") ||
		!strings.Contains(stderr.String(), "  assistant-ratings ") {
		t.Fatalf("usage: %v, %q", err, stderr.String())
	}
}
