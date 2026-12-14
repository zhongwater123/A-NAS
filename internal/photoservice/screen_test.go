package photoservice_test

import (
	"encoding/json"
	"net/http"
	"os"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/photosapi"
	"github.com/zhongwater123/A-NAS/internal/photoservice"
)

// The e-ink screens' memory carries no session: the main socket answers it
// to the family service's UID alone, and to no session of a member either.
func TestTheScreensMemoryAnswersOnlyTheFamilyService(t *testing.T) {
	for _, test := range []struct {
		name   string
		uid    int
		token  string
		status int
	}{
		{"the family service", os.Getuid(), "", http.StatusOK},
		{"another process", os.Getuid() + 1, "", http.StatusForbidden},
		{"another process with a member's session", os.Getuid() + 1, "alice-token", http.StatusForbidden},
	} {
		t.Run(test.name, func(t *testing.T) {
			r := start(t, func(config *photoservice.Config) { config.ScreenPeerUID = test.uid })
			r.ready.Store(true)
			waitFor(t, func() bool {
				response := r.get(t, "/api/v1/photos/libraries", "alice-token")
				return response.StatusCode == http.StatusOK
			})
			response := r.get(t, photosapi.ScreenMemoryPath, test.token)
			if response.StatusCode != test.status {
				t.Fatalf("status %d, want %d", response.StatusCode, test.status)
			}
			if test.status != http.StatusOK {
				return
			}
			var body struct {
				Memory *json.RawMessage `json:"memory"`
			}
			if err := json.NewDecoder(response.Body).Decode(&body); err != nil || body.Memory != nil {
				t.Fatalf("an empty store's memory: %s, %v", string(*body.Memory), err)
			}
		})
	}
}
