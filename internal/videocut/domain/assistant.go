package domain

import (
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
)

// The film page's assistant (M8, docs/architecture/venus-assistant.md): a
// round is one sentence, which the model answers by calling one tool of the
// table (assistanttools.json); the tool whose result is final gives the
// reply.

// The kinds of reply (api/components/videocut.yaml, VideoCutAssistantReplyKind).
const (
	AssistantResults           = "results"
	AssistantAnswer            = "answer"
	AssistantUnsupported       = "unsupported"
	AssistantGuide             = "guide"
	AssistantFallback          = "fallback"
	AssistantNoneFound         = "none_found"
	AssistantSearchUnavailable = "search_unavailable"
)

// AssistantReply is one reply as the page gets it (VideoCutAssistantReply).
type AssistantReply struct {
	ID       string              `json:"id"`
	Kind     string              `json:"kind"`
	Group    *AssistantGroup     `json:"group,omitempty"`
	Answer   *AssistantShotFacts `json:"answer,omitempty"`
	Category string              `json:"category,omitempty"`
	Effect   string              `json:"effect,omitempty"`
}

// AssistantGroup is a search's results (VideoCutAssistantReply.group): the
// words searched for as its title, the shot selected when the search was
// asked, and the beats found, best first: at most six, or all of Tag's where the
// words named a tag and its pictures were found for it.
type AssistantGroup struct {
	Title string           `json:"title"`
	Slot  *int             `json:"slot,omitempty"`
	Tag   string           `json:"tag,omitempty"`
	Items []VenusCandidate `json:"items"`
}

// AssistantShotFacts are a shot's facts (VideoCutAssistantAnswer, M8-5):
// the page writes the sentence, landscape or portrait from the size. What
// is not known is left out; Description is what analysis saw in the shot's
// seconds.
type AssistantShotFacts struct {
	Slot           int        `json:"slot"`
	TakenAt        *time.Time `json:"takenAt,omitempty"`
	SourceDuration *float64   `json:"sourceDuration,omitempty"`
	Width          int        `json:"width,omitempty"`
	Height         int        `json:"height,omitempty"`
	Description    string     `json:"description,omitempty"`
}

// The statuses a tool answers (决策 10). Every tool answers a result, never
// an error: Hermes stops calling tools for a minute after three errors.
const (
	ToolStatusAccepted    = "accepted"
	ToolStatusRejected    = "rejected"
	ToolStatusNoneFound   = "none_found"
	ToolStatusUnavailable = "unavailable"
	ToolStatusRoundOver   = "round_over"
)

// AssistantToolResult is what a tool answers the model. Final says the round's
// reply is settled: the model calls no more tools. Reasons say what to
// change after rejected, and Allowed the arguments the tool takes.
type AssistantToolResult struct {
	Status  string   `json:"status"`
	Message string   `json:"message"`
	Final   bool     `json:"final"`
	Reasons []string `json:"reasons,omitempty"`
	Allowed []string `json:"allowed,omitempty"`
	// Count and Title are all of a search's results the model is told
	// (决策 8).
	Count int    `json:"count,omitempty"`
	Title string `json:"title,omitempty"`
}

// AssistantTool is one tool of the table: MCP's name, description and
// input schema, and the intent its replies are kept under.
type AssistantTool struct {
	Name        string            `json:"name"`
	Intent      string            `json:"intent"`
	ReadOnly    bool              `json:"readOnly"`
	Description string            `json:"description"`
	InputSchema json.RawMessage   `json:"inputSchema"`
	Returns     map[string]string `json:"returns"`
	Examples    []struct {
		Text      string         `json:"text"`
		Arguments map[string]any `json:"arguments"`
	} `json:"examples"`
}

// AssistantTools is the table: the one source of the tools (决策 2), which
// VideoCut dispatches and keeps by and the MCP server lists.
type AssistantTools struct {
	Version       string            `json:"version"`
	Statuses      map[string]string `json:"statuses"`
	FinalStatuses []string          `json:"finalStatuses"`
	MaxRetries    int               `json:"maxRetries"`
	Tools         []AssistantTool   `json:"tools"`
}

//go:embed assistanttools.json
var assistantToolsJSON []byte

// AssistantToolTable is the table of tools as embedded.
func AssistantToolTable() (AssistantTools, error) {
	var tools AssistantTools
	if err := json.Unmarshal(assistantToolsJSON, &tools); err != nil {
		return AssistantTools{}, fmt.Errorf("assistant tools: %w", err)
	}
	if tools.Version == "" || len(tools.Tools) == 0 || tools.MaxRetries < 0 {
		return AssistantTools{}, errors.New("assistant tools: no version or no tool")
	}
	for _, tool := range tools.Tools {
		if !tool.ReadOnly {
			// The first release's tools only read (决策 10); a tool that
			// changes the film first answers a proposal the member applies.
			return AssistantTools{}, fmt.Errorf("assistant tool %s is not read only", tool.Name)
		}
	}
	return tools, nil
}

// Tool is the table's tool name, if any.
func (t AssistantTools) Tool(name string) (AssistantTool, bool) {
	i := slices.IndexFunc(t.Tools, func(tool AssistantTool) bool { return tool.Name == name })
	if i < 0 {
		return AssistantTool{}, false
	}
	return t.Tools[i], true
}

// Names are the tools' names, in the table's order.
func (t AssistantTools) Names() []string {
	names := make([]string, len(t.Tools))
	for i, tool := range t.Tools {
		names[i] = tool.Name
	}
	return names
}

// Final reports whether a result of status settles the round.
func (t AssistantTools) Final(status string) bool { return slices.Contains(t.FinalStatuses, status) }

// AssistantPromptVersion is the prompt a round is asked with: the template
// ai/anas_videocut/prompts/<version>.md, installed beside the planning's
// (assistant/videocut-prompts), which its record keeps; a changed prompt is
// a new version (决策 7: the evaluation is run again).
const AssistantPromptVersion = "cut-assistant-v2"

// FillAssistantPrompt is what the model is given of a round: the template
// with the round's token and the member's sentence (决策 2). The sentence is
// put in last, so nothing in it is taken for a placeholder.
func FillAssistantPrompt(template, token, text string) string {
	return strings.NewReplacer("$token", token, "$text", text).Replace(template)
}

// AssistantStatus is what works now (VideoCutAssistantStatus).
type AssistantStatus struct {
	Search bool `json:"search"`
}

// AssistantRating is a member's 赞 or 踩 of one reply (VideoCutAssistantRating).
type AssistantRating struct {
	Rating  string   `json:"rating"`
	Reasons []string `json:"reasons,omitempty"`
	Text    string   `json:"text,omitempty"`
}

// ErrAssistantUnavailable: the assistant's model cannot be used now, as
// without a key or with the member's VNAS not answering (503
// assistant_unavailable).
var ErrAssistantUnavailable = errors.New("the assistant's model is not available")

// AssistantUnavailableError is ErrAssistantUnavailable for Reason, which the
// round's record keeps: no_key, vnas_off, instance_failed, model_error,
// timeout and the like.
type AssistantUnavailableError struct{ Reason string }

func (e AssistantUnavailableError) Error() string {
	return "the assistant's model is not available: " + e.Reason
}

func (AssistantUnavailableError) Unwrap() error { return ErrAssistantUnavailable }
