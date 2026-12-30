package wire

// AssistantKeyPath reads (GET), saves (PUT) and deletes (DELETE) the administrator's model
// key of the AI assistant, which turns every member's assistant on and off (ADR 0024).
// GET with AssistantKeyCheck also asks the model about the key saved (assistantkey.Keeper).
const AssistantKeyPath = "/v1/assistant-key"

// AssistantKeyCheck is the query of a GET that asks the model about the key.
const AssistantKeyCheck = "check=1"

// AssistantKeyRequest saves a key.
type AssistantKeyRequest struct {
	Key string `json:"key"`
}
