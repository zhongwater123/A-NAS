package photos

// CreateFixtureCatalog prepares a migrated but otherwise empty catalog for
// behavior tests. Opening a copy still creates that service's own libraries.
func CreateFixtureCatalog(path string) error {
	db, err := openCatalog(path)
	if err != nil {
		return err
	}
	return db.Close()
}
