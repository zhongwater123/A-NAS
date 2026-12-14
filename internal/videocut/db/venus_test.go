package db

import (
	"slices"
	"testing"
	"time"
)

// A pending project with every file read needs no 报到, so the sweep is
// not handed it again and again; one with a file not read yet is.
func TestOnlyProjectsWaitingForAReportAreUnreported(t *testing.T) {
	d, err := Open(t.Context(), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = d.Close() })
	at := time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)
	put := func(id, state string, read ...bool) {
		t.Helper()
		var files []VenusFileRow
		for i, done := range read {
			files = append(files, VenusFileRow{ID: id + string(rune('a'+i)), Name: string(rune('a' + i)), Size: 1, ModifiedAt: at,
				Read: done, Analysis: "none"})
		}
		row := VenusProjectRow{ID: id, Owner: "user:alice", Name: id, State: state, Settings: "{}", Reported: at, Created: at, Updated: at}
		if err := d.Update(t.Context(), func(tx *Tx) error { return tx.PutVenusProject(t.Context(), row, nil, files) }); err != nil {
			t.Fatal(err)
		}
	}
	put("importing", "importing", true, false)
	put("all-read", "pending", true, true)
	put("adding", "pending", true, false)
	put("uploading", "uploading", true)
	put("ready", "ready", true)
	due, err := d.VenusUnreported(t.Context(), at)
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, pair := range due {
		ids = append(ids, pair[1])
	}
	slices.Sort(ids)
	if want := []string{"adding", "importing"}; !slices.Equal(ids, want) {
		t.Fatalf("unreported = %v, want %v", ids, want)
	}
	if err := d.Update(t.Context(), func(tx *Tx) error {
		expired, err := tx.ExpireVenusUploads(t.Context(), at)
		if err != nil {
			return err
		}
		if want := []string{"uploading"}; !slices.Equal(expired, want) {
			t.Fatalf("expired uploads = %v, want %v", expired, want)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}
