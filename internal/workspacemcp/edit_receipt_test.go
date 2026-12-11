package workspacemcp

import (
	"context"
	"strings"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/zhongwater123/A-NAS/internal/workspace"
)

func TestEditToolReceiptUsesTheFinalReplacementLines(t *testing.T) {
	ctx := context.Background()
	store, err := workspace.Open(t.TempDir(), workspace.Options{Admits: func(string, int64) (bool, error) { return true, nil }})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	actor := workspace.Actor{AccountID: "user:test", Name: "Member"}
	page, err := store.CreatePage(ctx, actor, "synthetic.html", []byte("<p>Before</p>\n<div>replace this</div>\n<p>After</p>"), workspace.Web, "")
	if err != nil {
		t.Fatal(err)
	}
	s := &server{store: store}
	caller := workspace.Caller{Actor: actor, Via: workspace.Via{Kind: workspace.ViaCodex, TokenID: "synthetic", Name: "Laptop"}, Origin: "http://nas.test"}
	result := s.editPage(ctx, caller, editInput{
		Page: page.ID, BaseVersion: 1, Note: "Sequential edits",
		Edits: []workspace.Edit{
			{OldText: "<div>replace this</div>", NewText: "<div>long\ninterim\ntext</div>"},
			{OldText: "<div>long\ninterim\ntext</div>", NewText: "<div>final</div>"},
		},
	})
	if result.IsError || len(result.Content) != 1 {
		t.Fatalf("edit result = %+v", result)
	}
	got, ok := result.Content[0].(*mcp.TextContent)
	if !ok || !strings.Contains(got.Text, "Changed lines: 2-2.") ||
		!strings.Contains(got.Text, "/workspace/"+page.ID+"?version=2") {
		t.Fatalf("receipt did not restrict the line range to final content: %+v", got)
	}
}
