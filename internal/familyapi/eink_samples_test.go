package familyapi

import (
	"bytes"
	"encoding/json"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
)

// deviceSamples are read by the firmware's tests as well
// (internal/eink/testdata/device/README.md).
const deviceSamples = "../eink/testdata/device/"

// TestDeviceSamples reads the question firmware 0.2.5 sends and writes the
// answers the firmware reads, both from the shared samples.
func TestDeviceSamples(t *testing.T) {
	raw, err := os.ReadFile(deviceSamples + "next-query.txt")
	if err != nil {
		t.Fatal(err)
	}
	query, err := url.ParseQuery(strings.TrimSuffix(string(raw), "\n"))
	if err != nil {
		t.Fatal(err)
	}
	if shown, dirty, pressed := deviceAsk(query); shown != "0123456789abcdef:bw" || !dirty || !pressed {
		t.Errorf("the question reads as shown %q, dirty %v, pressed %v", shown, dirty, pressed)
	}
	report := deviceReport(query)
	if report.Battery == nil || *report.Battery != 87 || report.Millivolt == nil || *report.Millivolt != 4012 ||
		report.Charging == nil || !*report.Charging || report.USB == nil || *report.USB || report.Firmware != "0.2.5-s3" ||
		report.RSSI == nil || *report.RSSI != -55 || report.AwakeMs == nil || *report.AwakeMs != 4321 || report.Wake != "key" ||
		report.Reset != "poweron" || report.Fail != "cap:next" || report.History != "0712a-none-4.0715k-wifi-11" {
		t.Errorf("report = %+v", report)
	}

	for _, name := range []string{"next-full.json", "next-none.json"} {
		sample, err := os.ReadFile(deviceSamples + name)
		if err != nil {
			t.Fatal(err)
		}
		decoder := json.NewDecoder(bytes.NewReader(sample))
		decoder.DisallowUnknownFields()
		var answer deviceAnswer
		if err := decoder.Decode(&answer); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		written, err := json.Marshal(answer)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(append(written, '\n'), sample) {
			t.Errorf("%s: the NAS writes this answer as %s", name, written)
		}
		for _, stamp := range []string{answer.ServerTime, answer.NextAt} {
			if _, err := time.Parse(deviceTime, stamp); err != nil {
				t.Errorf("%s: %v", name, err)
			}
		}
	}
}
