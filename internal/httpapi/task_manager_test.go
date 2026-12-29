package httpapi_test

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/hoststate"
	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/httpapi"
	"github.com/zhongwater123/A-NAS/internal/taskmanager"
	"github.com/zhongwater123/A-NAS/internal/taskmanager/taskicon"
)

// taskHost is a simulated host that always answers the same.
type taskHost struct {
	*fake.Reader
	device taskmanager.DeviceSnapshot
	tasks  taskmanager.TaskSnapshot
}

func (h taskHost) ReadDeviceStatus(context.Context) (taskmanager.DeviceSnapshot, error) {
	return h.device, nil
}

func (h taskHost) ReadTasks(context.Context) (taskmanager.TaskSnapshot, error) { return h.tasks, nil }

func TestTaskManagerIsReadOnlyAndAvailableToEverySignedInAccount(t *testing.T) {
	host := taskHost{Reader: fake.NewHealthy()}
	var err error
	if host.device, err = host.Reader.ReadDeviceStatus(t.Context()); err != nil {
		t.Fatal(err)
	}
	if host.tasks, err = host.Reader.ReadTasks(t.Context()); err != nil {
		t.Fatal(err)
	}
	icon, source := taskicon.Normalize([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#369"/></svg>`))
	host.tasks.Icons = map[string]string{icon: source}
	host.tasks.Processes.Items[0].IconID, host.tasks.Services.Items[0].IconID = icon, icon
	h := openHousehold(t, httpapi.ProductDependencies{Reader: host})
	for path, observed := range map[string]any{"device": host.device, "tasks": host.tasks} {
		path = "/api/v1/task-manager/" + path
		body, err := json.Marshal(observed)
		if err != nil {
			t.Fatal(err)
		}
		want := string(body[:len(body)-1]) + `,"dataSource":"simulated"}` + "\n"
		for _, reader := range []resident{h.owner, h.alice} {
			got := reader.do(http.MethodGet, path, "", nil, http.StatusOK)
			if got.Body.String() != want || got.Header().Get("Cache-Control") != "no-store" {
				t.Errorf("%s = %s with %v, want %s", path, got.Body.String(), got.Header(), want)
			}
		}
		h.owner.refused(http.MethodPost, path, "", http.StatusMethodNotAllowed, "method_not_allowed")
	}
}

// What the host cannot read, or answers without a sample, is no reading.
func TestTaskManagerUnavailable(t *testing.T) {
	senseless := taskHost{Reader: fake.NewHealthy(), device: taskmanager.DeviceSnapshot{ObservedAt: time.Now()}, tasks: taskmanager.TaskSnapshot{ObservedAt: time.Now()}}
	for name, reader := range map[string]hoststate.Observer{"unreadable": fake.NewUnavailable(), "without a sample": senseless} {
		h := openHousehold(t, httpapi.ProductDependencies{Reader: reader})
		for _, path := range []string{"/api/v1/task-manager/device", "/api/v1/task-manager/tasks"} {
			if got := h.alice.do(http.MethodGet, path, "", nil, http.StatusServiceUnavailable); answerCode(got) != "task_manager_unavailable" {
				t.Errorf("%s: %s = %s", name, path, got.Body.String())
			}
		}
	}
}
