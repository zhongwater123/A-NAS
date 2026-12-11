package workspacemcp

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Once the store is no longer served, an agent's subscriptions/listen ends,
// and a tool call in progress goes on to finish: its changes would roll back
// otherwise. The chain test stops a real service with a listen open.
func TestNoLongerServingEndsListensOnly(t *testing.T) {
	serving, end := context.WithCancel(context.Background())
	end()
	s := &server{options: Options{Serving: serving}}
	for _, test := range []struct {
		method  string
		request mcp.Request
		ends    bool
	}{
		{"subscriptions/listen", &mcp.SubscriptionsListenRequest{}, true},
		{"tools/call", &mcp.CallToolRequest{}, false},
	} {
		// A listen ends at once, on a loaded machine within seconds; a tool
		// call is given a moment to show that it does not.
		wait := 100 * time.Millisecond
		if test.ends {
			wait = 5 * time.Second
		}
		ended := false
		_, _ = s.endListens(func(ctx context.Context, _ string, _ mcp.Request) (mcp.Result, error) {
			select {
			case <-ctx.Done():
				ended = true
			case <-time.After(wait):
			}
			return nil, nil
		})(context.Background(), test.method, test.request)
		if ended != test.ends {
			t.Errorf("%s ended = %v, want %v", test.method, ended, test.ends)
		}
	}
}

// A member who picked an element says "移除这个" to their agent, often after
// talking about something else: the instructions send the agent to their
// pick first, in the words members use, and to ask when there is none
// (issue #664).
func TestTheInstructionsSendTheAgentToThePick(t *testing.T) {
	for _, words := range []string{"移除这个", "这个", "this", "even in the middle of a conversation", "never guess it from earlier messages"} {
		if !strings.Contains(instructions, words) {
			t.Errorf("the instructions do not say %q", words)
		}
	}
	if !strings.Contains(noPick, "ask which element") {
		t.Errorf("without a pick the agent is not told to ask: %q", noPick)
	}
}

// Claude Code cuts a server's instructions at 4,096 characters.
func TestTheInstructionsFit(t *testing.T) {
	if n := len([]rune(instructions)); n > 4096 {
		t.Fatalf("the instructions have %d characters", n)
	}
}

func TestSinceSaysHowStaleSomethingIs(t *testing.T) {
	now := time.Date(2026, 11, 25, 12, 0, 0, 0, time.UTC)
	for at, want := range map[time.Time]string{
		now.Add(-10 * time.Second): "just now",
		now.Add(-90 * time.Second): "1 minute ago",
		now.Add(-7 * time.Minute):  "7 minutes ago",
		now.Add(-61 * time.Minute): "1 hour ago",
		now.Add(-5 * time.Hour):    "5 hours ago",
		now.Add(-72 * time.Hour):   "2026-11-22",
	} {
		if got := since(now, at); got != want {
			t.Errorf("since(%v) = %q, want %q", now.Sub(at), got, want)
		}
	}
}
