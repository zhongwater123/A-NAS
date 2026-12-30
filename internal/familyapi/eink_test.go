package familyapi

import (
	"errors"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/zhongwater123/A-NAS/internal/eink"
)

// A screen's report is read field by field; a malformed field is left out
// and never fails the question.
func TestDeviceReport(t *testing.T) {
	query, _ := url.ParseQuery("bat=35&mv=bad&chg=1&usb=2&fw=0.2.5-s3&rssi=-61&awake_ms=4294967295&wake=key&reset=Brown" +
		"&fail=cap:next&hist=0712a-none-4.0715k-wifi-11&bat=99")
	report := deviceReport(query)
	if report.Battery == nil || *report.Battery != 35 || report.Millivolt != nil || report.Charging == nil || !*report.Charging ||
		report.USB != nil || report.Firmware != "0.2.5-s3" || report.RSSI == nil || *report.RSSI != -61 ||
		report.AwakeMs == nil || *report.AwakeMs != 4294967295 || report.Wake != "key" || report.Reset != "" ||
		report.Fail != "cap:next" || report.History != "0712a-none-4.0715k-wifi-11" {
		t.Fatalf("report = %+v", report)
	}
	for _, bad := range []string{"bat=101", "bat=-1", "rssi=5", "awake_ms=4294967296", "fw=<b>", "hist=0712a none", "fail=" +
		"abcdefghijklmnopqrstuvwx"} {
		query, _ := url.ParseQuery(bad)
		if report := deviceReport(query); report.Battery != nil || report.RSSI != nil || report.AwakeMs != nil ||
			report.Firmware != "" || report.History != "" || report.Fail != "" {
			t.Errorf("%s was kept: %+v", bad, report)
		}
	}
}

// A shown that is no key the NAS hands out reads as none, so nothing else
// reaches family.db.
func TestDeviceAskKeepsOnlyKeys(t *testing.T) {
	for _, bad := range []string{"", "0123456789abcdef", "0123456789ABCDEF:bw", "0123456789abcdef:bw:x", strings.Repeat("a", 1<<20)} {
		if shown, _, _ := deviceAsk(url.Values{"shown": {bad}}); shown != "" {
			t.Errorf("shown %.30q reads as %.30q", bad, shown)
		}
	}
}

// Fonts that could not be read are read again on the next picture; once
// read they are kept.
func TestFontsAreReadAgainAfterAFailure(t *testing.T) {
	loads := 0
	missing := true
	now := time.Date(2026, 12, 4, 10, 0, 0, 0, time.UTC)
	cache := &fontCache{load: func() (*eink.Fonts, error) {
		loads++
		if missing {
			return nil, errors.New("e-ink font: missing")
		}
		return &eink.Fonts{}, nil
	}, now: func() time.Time { return now }}
	if _, err := cache.get(); err == nil {
		t.Fatal("missing fonts were found")
	}
	missing = false
	// Within the minute the failure answers: the screens asking meanwhile do
	// not read the fonts again.
	if _, err := cache.get(); err == nil || loads != 1 {
		t.Fatalf("within the minute: %v after %d loads", err, loads)
	}
	now = now.Add(fontRetry)
	for range 2 {
		if f, err := cache.get(); f == nil || err != nil {
			t.Fatalf("fonts back in place: %v, %v", f, err)
		}
	}
	if loads != 2 {
		t.Errorf("the fonts were read %d times, want 2", loads)
	}
}
