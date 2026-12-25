package httpapi_test

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/accounts"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/serviceproxy"
	"github.com/zhongwater123/A-NAS/internal/videocut/app"
	"github.com/zhongwater123/A-NAS/internal/videocut/protocol"
)

// noLibrary is a photo library the sample's sentences never ask.
type noLibrary struct{ app.Grants }

// planInstance stands in for the member's planning instance: its model
// writes words alone, which VideoCut answers as fallback.
type planInstance struct {
	accounts      []string
	texts         []string
	conversations []string
	left          []string
	warmed        []string
}

func (p *planInstance) Warm(_ context.Context, account, project, conversation string) {
	p.warmed = append(p.warmed, account+" "+project+" "+conversation)
}

func (p *planInstance) Leave(_ context.Context, account, project, conversation string) {
	p.left = append(p.left, account+" "+project+" "+conversation)
}

func (p *planInstance) Ask(_ context.Context, account, _, conversation, _, text string, _ func(context.Context) (bool, error)) protocol.AssistantTurn {
	p.accounts = append(p.accounts, account)
	p.conversations = append(p.conversations, conversation)
	p.texts = append(p.texts, text)
	return protocol.AssistantTurn{Finished: true}
}

// With the member's planning instance to ask (#887 12e), the Product Service
// answers the film page's sentence itself, by the contract, VideoCut keeping
// the round; the other assistant operations still go to VideoCut.
func TestTheFilmPagesSentenceIsAskedOfThePlanningInstance(t *testing.T) {
	dir := t.TempDir()
	controlDB := filepath.Join(dir, "control.db")
	store, err := accounts.OpenSQLite(controlDB)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	users := accounts.NewService(store, apiCredentials{}, accounts.Options{PasswordCost: fixturePasswordCost})
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	if err := os.Mkdir(filepath.Join(dir, "videocut"), 0o700); err != nil {
		t.Fatal(err)
	}
	videoCutStore, err := app.Open(t.Context(), filepath.Join(dir, "videocut"), app.Options{Grants: noLibrary{}, Logger: logger})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = videoCutStore.Close() })
	instance := &planInstance{}
	handler := checkedProduct(t, httpapi.ProductDependencies{
		Reader: fake.NewHealthy(), DataSource: httpapi.DataSourceSimulated, Accounts: users, Logger: logger,
		VideoCut: serviceproxy.Local(protocol.New(videoCutStore, logger)), VideoCutAssistant: instance,
	})
	f := &activityFixture{t: t, handler: handler, client: &contractClient{t: t, handler: handler}}
	owner := f.signIn("/api/v1/setup/admin", "owner", "correct horse battery staple", "", http.StatusCreated)
	response := owner.do(http.MethodPost, "/api/v1/videocut/projects/sample/assistant", `{"text":"你好"}`, nil, http.StatusOK)
	if !strings.Contains(response.Body.String(), `"kind":"fallback"`) {
		t.Fatalf("reply %s", response.Body.String())
	}
	if len(instance.accounts) != 1 || instance.accounts[0] != "owner" || instance.texts[0] != "你好" {
		t.Fatalf("asked %v %v", instance.accounts, instance.texts)
	}
	owner.do(http.MethodGet, "/api/v1/videocut/assistant", "", nil, http.StatusOK)
	// One opening of the film page (决策 9): its name with each sentence, and its leaving.
	opening := "0b9f2c1e-4a6d-4f3e-9a1b-2c3d4e5f6a7b"
	owner.do(http.MethodPost, "/api/v1/videocut/projects/sample/assistant", `{"text":"撤销","conversationId":"`+opening+`"}`, nil, http.StatusOK)
	owner.do(http.MethodPut, "/api/v1/videocut/projects/sample/assistant/conversations/"+opening, "", nil, http.StatusNoContent)
	if len(instance.warmed) != 1 || instance.warmed[0] != "owner sample "+opening {
		t.Fatalf("connecting ahead: %v", instance.warmed)
	}
	owner.do(http.MethodDelete, "/api/v1/videocut/projects/sample/assistant/conversations/"+opening, "", nil, http.StatusNoContent)
	if len(instance.conversations) != 2 || instance.conversations[1] != opening || len(instance.left) != 1 || instance.left[0] != "owner sample "+opening {
		t.Fatalf("the opening: asked %v, left %v", instance.conversations, instance.left)
	}
	// A sentence VideoCut refuses never reaches the instance.
	owner.do(http.MethodPost, "/api/v1/videocut/projects/venus:NOSUCHPROJECT/assistant", `{"text":"撤销"}`, nil, http.StatusNotFound)
	if len(instance.accounts) != 2 {
		t.Fatalf("a refused sentence was asked: %v", instance.accounts)
	}
}
