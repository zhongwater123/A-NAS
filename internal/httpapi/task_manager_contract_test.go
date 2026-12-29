package httpapi_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/hoststate/fake"
	"github.com/zhongwater123/A-NAS/internal/openapitest"
)

// The contract must distinguish unknown metrics from zero and reject accidental
// host metadata exposure, even when a valid response contains no such fields.
func TestTaskManagerSchemaPreservesUnknownsAndRejectsHostMetadata(t *testing.T) {
	const device, tasks = "TaskManagerDeviceResponse", "TaskManagerTasksResponse"
	schemas := openapitest.Document(t).Components.Schemas
	for _, test := range []struct {
		name, schema, field string
		value               any
		valid               bool
	}{
		{"unknown CPU usage", device, "cpu.usagePercent", nil, true},
		{"missing GPU usage", device, "gpu.items.usagePercent", absent{}, false},
		{"null array", device, "npu.items", nil, false},
		{"invalid availability", device, "gpu.status", "healthy", false},
		{"host device path", device, "disks.items.path", "/dev/sda", false},
		{"zero sample window", device, "sampleSeconds", 0.0, false},
		{"unknown task metric", tasks, "processes.items.memoryBytes", nil, true},
		{"unknown I/O rate", tasks, "processes.items.readBytesPerSecond", nil, true},
		{"missing task metric", tasks, "processes.items.cpuPercent", absent{}, false},
		{"negative I/O rate", tasks, "processes.items.readBytesPerSecond", -1.0, false},
		{"per-core CPU percentage", tasks, "processes.items.cpuPercent", 101.0, false},
		{"process command line", tasks, "processes.items.commandLine", "secret argument", false},
		{"service cgroup path", tasks, "services.items.cgroupPath", "/system.slice/service", false},
	} {
		endpoint := map[string]string{device: "device", tasks: "tasks"}[test.schema]
		response := httptest.NewRecorder()
		newHandler(fake.NewHealthy()).ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/v1/task-manager/"+endpoint, nil))
		var body map[string]any
		if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		setField(body, test.field, test.value)
		if err := schemas[test.schema].Value.VisitJSON(body); (err == nil) != test.valid {
			t.Errorf("%s: %v, want valid = %t", test.name, err, test.valid)
		}
	}
}

// absent removes a field instead of setting it.
type absent struct{}

// setField sets the field at path, in the first item of each list there.
func setField(object map[string]any, path string, value any) {
	name, rest, deeper := strings.Cut(path, ".")
	switch next := object[name].(type) {
	case map[string]any:
		setField(next, rest, value)
	case []any:
		if deeper {
			setField(next[0].(map[string]any), rest, value)
			return
		}
		object[name] = value
	default:
		if object[name] = value; value == (absent{}) {
			delete(object, name)
		}
	}
}
