package files

import "os"

// OpenSQLiteWithDriver opens a catalog through the named database/sql driver.
var OpenSQLiteWithDriver = openSQLite

// SetSyncFile replaces how a service writes files to the disk.
func SetSyncFile(s *Service, sync func(*os.File) error) { s.syncFile = sync }
