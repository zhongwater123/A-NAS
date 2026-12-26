// Package assistantkey is the contract of the AI assistant's model key (ADR 0024,
// docs/decisions/2026-11-17-assistant-v1-cloud-model.md) that the Product Service and the
// root Host Agent share. The administrator pastes the household's DeepSeek key in Settings;
// the Host Agent keeps it as a systemd credential that only the model gateway's unit loads,
// and while it is saved every active member has an assistant. Nobody reads the key back. It
// depends on nothing, so the Host Agent links none of the assistant's API.
package assistantkey

import (
	"context"
	"errors"
	"sync"
)

// State says whether a key is saved and what systemd reports of the model gateway.
type State struct {
	Configured bool `json:"configured"`
	// Gateway is running, starting, stopped or failed.
	Gateway string `json:"gateway"`
	// Check is what DeepSeek said of the key when it was asked through the gateway: on saving
	// it, and when the administrator's page reads the state (CheckAssistantKey). Empty when
	// it was not asked (#952 P0-9).
	Check string `json:"check,omitempty"`
}

// The states Gateway takes.
const (
	Running  = "running"
	Starting = "starting"
	Stopped  = "stopped"
	Failed   = "failed"
)

// What Check says. Accepted: the model answered GET /v1/models with the key. Refused: it
// answered 401, which only the key explains; a key refused on saving is not kept.
// Unverified: it did not answer, or answered something else, and nothing is known of the
// key; one saved so is kept. A 403 is Unverified: a proxy or firewall between the device and
// DeepSeek may answer it, and a valid key would then not be saved.
const (
	Accepted   = "accepted"
	Refused    = "refused"
	Unverified = "unverified"
)

// CheckOf is what the model's answer to GET /v1/models, through the gateway, says of the
// key. The gateway answers 502 itself when DeepSeek cannot be reached.
func CheckOf(status int) string {
	switch status {
	case 200:
		return Accepted
	case 401:
		return Refused
	}
	return Unverified
}

// MinKeyBytes and MaxKeyBytes bound a key: DeepSeek's are "sk-" and 32 hexadecimal digits.
const (
	MinKeyBytes = 16
	MaxKeyBytes = 512
)

// Keeper saves and deletes the key and reports its state. SetAssistantKey asks the model
// about the new key and keeps none it refuses (its state's Check is Refused, and the key
// saved before stays); CheckAssistantKey is AssistantKey with the model asked about the key
// saved, which takes a request to DeepSeek.
type Keeper interface {
	AssistantKey(ctx context.Context) (State, error)
	CheckAssistantKey(ctx context.Context) (State, error)
	SetAssistantKey(ctx context.Context, key string) (State, error)
	DeleteAssistantKey(ctx context.Context) (State, error)
}

// ValidKey reports whether key can be one: printable ASCII without spaces, of a sane length.
func ValidKey(key string) bool {
	if len(key) < MinKeyBytes || len(key) > MaxKeyBytes {
		return false
	}
	for i := range len(key) {
		if key[i] <= ' ' || key[i] > '~' {
			return false
		}
	}
	return true
}

// Memory is a Keeper for development, where there is no Host Agent: it remembers only
// whether a key was saved, and no model is asked about it.
type Memory struct {
	mu         sync.Mutex
	configured bool
}

func (m *Memory) AssistantKey(context.Context) (State, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.stateLocked(), nil
}

func (m *Memory) CheckAssistantKey(ctx context.Context) (State, error) { return m.AssistantKey(ctx) }

func (m *Memory) SetAssistantKey(_ context.Context, key string) (State, error) {
	if !ValidKey(key) {
		return State{}, errors.New("invalid assistant key")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.configured = true
	return m.stateLocked(), nil
}

func (m *Memory) DeleteAssistantKey(context.Context) (State, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.configured = false
	return m.stateLocked(), nil
}

func (m *Memory) stateLocked() State {
	if m.configured {
		return State{Configured: true, Gateway: Running}
	}
	return State{Gateway: Stopped}
}
