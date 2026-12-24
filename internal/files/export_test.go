package files

import (
	"os"
	"time"
)

// OpenSQLiteWithDriver opens a catalog through the named database/sql driver.
var OpenSQLiteWithDriver = openSQLite

// SetSyncFile replaces how a service writes files to the disk.
func SetSyncFile(s *Service, sync func(*os.File) error) { s.syncFile = sync }

// SetTrashUndoWithin replaces how long undoing a move to the recycle bin may take.
func SetTrashUndoWithin(s *Service, within time.Duration) { s.trashUndoWithin = within }
