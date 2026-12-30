package httpapi_test

import (
	"net/http"
	"slices"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
)

func TestMembersConnectAndDisconnectTheirOwnAgents(t *testing.T) {
	h := openHousehold(t, httpapi.ProductDependencies{})
	const path = "/api/v1/session/agent-tokens"
	var created struct {
		AgentToken accounts.AgentToken
		Token      string
	}
	decode(t, h.alice.do(http.MethodPost, path, `{"name":"办公电脑","kind":"claude-code"}`, nil, http.StatusCreated).Body, &created)
	if !strings.HasPrefix(created.Token, "anas_ws_") || created.AgentToken.Name != "办公电脑" {
		t.Fatalf("created %+v", created.AgentToken)
	}
	h.alice.refused(http.MethodPost, path, `{"name":"","kind":"codex"}`, http.StatusUnprocessableEntity, "validation_failed")
	h.alice.refused(http.MethodPost, path, `{"name":"laptop","kind":"cursor"}`, http.StatusUnprocessableEntity, "validation_failed")

	// The list never shows the token again, and an administrator neither
	// sees nor revokes a member's.
	var hers, theirs struct{ Items []accounts.AgentToken }
	if listed := h.alice.do(http.MethodGet, path, "", nil, http.StatusOK).Body.String(); strings.Contains(listed, created.Token) {
		t.Fatalf("the list shows the token: %s", listed)
	}
	h.alice.read(path, &hers)
	h.owner.read(path, &theirs)
	if !slices.ContainsFunc(hers.Items, func(token accounts.AgentToken) bool { return token.ID == created.AgentToken.ID }) || len(hers.Items) != 1 || len(theirs.Items) != 0 {
		t.Fatalf("alice lists %+v, the administrator %+v", hers.Items, theirs.Items)
	}
	h.owner.refused(http.MethodDelete, path+"/"+created.AgentToken.ID, "", http.StatusNotFound, "not_found")
	if _, err := h.accounts.ResolveAgentToken(t.Context(), created.Token, "workspace"); err != nil {
		t.Fatalf("alice's token after the administrator tried to revoke it: %v", err)
	}
	h.alice.do(http.MethodDelete, path+"/"+created.AgentToken.ID, "", nil, http.StatusNoContent)
	if _, err := h.accounts.ResolveAgentToken(t.Context(), created.Token, "workspace"); err == nil {
		t.Fatal("a revoked token still resolves")
	}

	for range 20 {
		h.alice.do(http.MethodPost, path, `{"name":"laptop","kind":"codex"}`, nil, http.StatusCreated)
	}
	h.alice.refused(http.MethodPost, path, `{"name":"one too many","kind":"codex"}`, http.StatusConflict, "agent_token_limit")
}
