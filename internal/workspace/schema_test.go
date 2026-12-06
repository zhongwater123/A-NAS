package workspace

import (
	"database/sql"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"testing"

	"github.com/zhongwater123/A-NAS/internal/sqlitedb"
	"github.com/zhongwater123/A-NAS/internal/sqlitedb/sqlitedbtest"
)

func TestEveryStepOfTheWorkspaceDatabaseGoesBack(t *testing.T) {
	sqlitedbtest.CheckReversible(t, databaseSchema, func(path string) (*sql.DB, error) {
		return sqlitedb.Open(path, sqlitedb.Options{})
	})
}

// The restore script accepts a backup at a schema version this build can
// open (scripts/restore-workspace.sh), so a new step raises its number too.
func TestTheRestoreScriptKnowsTheSchemaSteps(t *testing.T) {
	script, err := os.ReadFile(filepath.Join("..", "..", "scripts", "restore-workspace.sh"))
	if err != nil {
		t.Fatal(err)
	}
	found := regexp.MustCompile(`(?m)^schema_steps=(\d+)$`).FindSubmatch(script)
	if found == nil {
		t.Fatal("scripts/restore-workspace.sh has no schema_steps=N line")
	}
	if got, want := string(found[1]), strconv.Itoa(len(databaseSchema.Steps)); got != want {
		t.Fatalf("scripts/restore-workspace.sh has schema_steps=%s; workspace.db has %s steps", got, want)
	}
}
