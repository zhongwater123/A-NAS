package protocol

import (
	"encoding/json"
	"net/http"
	"os"
	"testing"
)

// The planner's requests about pictures are the shared sample's: each is
// read whole, and answers 404 for a round the member does not have.
func TestThePictureRoutesReadTheSharedSamplesRequests(t *testing.T) {
	data, err := os.ReadFile("../domain/testdata/picture-rounds.json")
	if err != nil {
		t.Fatal(err)
	}
	type ask struct {
		Path    string
		Request json.RawMessage
	}
	var sample struct {
		Next, Sheet ask
		Answer      struct {
			Path         string
			Score, Dedup json.RawMessage
		}
	}
	if err := json.Unmarshal(data, &sample); err != nil {
		t.Fatal(err)
	}
	store, _, _ := newAssistantAPI(t)
	api := Assistant(store, testLogger())
	for _, c := range []ask{sample.Next, sample.Sheet, {sample.Answer.Path, sample.Answer.Score}, {sample.Answer.Path, sample.Answer.Dedup}} {
		if said := sendAs(t, api, "user:alice", http.MethodPost, c.Path, string(c.Request)); said.Code != http.StatusNotFound || errorCode(t, said) != "not_found" {
			t.Errorf("%s %s = %d %s", c.Path, c.Request, said.Code, said.Body)
		}
	}
	for path, body := range map[string]string{
		sample.Next.Path:   `{"jobId":"job:1","attemptToken":"t","model":""}`,
		sample.Sheet.Path:  `{"jobId":"job:1","attemptToken":"t","key":"../../etc","sheet":0}`,
		sample.Answer.Path: `{"jobId":"job:1","attemptToken":"t","key":"","model":"m","answer":{}}`,
	} {
		if said := sendAs(t, api, "user:alice", http.MethodPost, path, body); said.Code != http.StatusBadRequest {
			t.Errorf("%s %s = %d %s", path, body, said.Code, said.Body)
		}
	}
}
