package family

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

// wantEqual fails unless got is want, compared whole; times read back from
// family.db are in UTC.
func wantEqual[T any](t *testing.T, what string, got, want T) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s:\n got %s\nwant %s", what, must(json.Marshal(got)), must(json.Marshal(want)))
	}
}

// value reads one value straight from family.db.
func (f *fixture) value(query string, args ...any) string {
	var value string
	if err := f.store.db.QueryRow(query, args...).Scan(&value); err != nil {
		panic(err)
	}
	return value
}

func photoIDs(record Record) string {
	ids := make([]string, len(record.Photos))
	for i, photo := range record.Photos {
		ids[i] = photo.AssetID
	}
	return strings.Join(ids, ",")
}
