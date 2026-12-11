package photos

import (
	"context"
	"database/sql"
	"errors"
	"io/fs"
)

// LocationBatch is how many photos imported before migration 26 the hourly
// maintenance reads the location of. Only the EXIF header is read, a few
// milliseconds a photo on the NAS's disks, so 2,000 an hour finishes a
// 50,000-photo library in a day without keeping the disks busy.
const LocationBatch = 2000

// nullableCoordinate is a coordinate for the Catalog: NULL when the photo
// has no location.
func nullableCoordinate(located bool, value float64) any {
	if !located {
		return nil
	}
	return value
}

// BackfillLocations reads where up to limit photos were taken, for the photos
// imported before the Catalog kept it (migration 26), and returns how many it
// read. An original that is missing or unreadable is marked read without a
// location: Reconcile deals with missing originals, and reading a broken
// header again would fail again.
func (s *Service) BackfillLocations(ctx context.Context, limit int) (int, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT id FROM objects WHERE location_read = 0 AND media_type LIKE 'image/%' ORDER BY id LIMIT ?`, limit)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return 0, err
		}
		ids = append(ids, id)
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return 0, err
	}
	read := 0
	for _, id := range ids {
		if err := ctx.Err(); err != nil {
			return read, err
		}
		located, latitude, longitude, err := s.readLocation(id)
		if err != nil {
			return read, err
		}
		if _, err := s.db.ExecContext(ctx,
			`UPDATE objects SET latitude = ?, longitude = ?, location_read = 1 WHERE id = ? AND location_read = 0`,
			nullableCoordinate(located, latitude), nullableCoordinate(located, longitude), id); err != nil {
			return read, err
		}
		read++
	}
	return read, nil
}

// readLocation reads an original's GPS position from its EXIF header.
func (s *Service) readLocation(id string) (located bool, latitude, longitude float64, err error) {
	original, err := s.openObject(id)
	if errors.Is(err, fs.ErrNotExist) {
		return false, 0, 0, nil
	}
	if err != nil {
		return false, 0, 0, err
	}
	defer func() { _ = original.Close() }()
	exif := readPictureEXIF(original, s.location)
	return exif.Located, exif.Latitude, exif.Longitude, nil
}

// photoLocation is where a photo was taken, from the Catalog.
type photoLocation struct {
	Latitude, Longitude float64
}

// objectLocation returns the stored location of an original, if it has one.
func (s *Service) objectLocation(ctx context.Context, q queryer, objectID string) (photoLocation, bool, error) {
	var latitude, longitude sql.NullFloat64
	if err := q.QueryRowContext(ctx, `SELECT latitude, longitude FROM objects WHERE id = ?`, objectID).
		Scan(&latitude, &longitude); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return photoLocation{}, false, nil
		}
		return photoLocation{}, false, err
	}
	if !latitude.Valid || !longitude.Valid {
		return photoLocation{}, false, nil
	}
	return photoLocation{latitude.Float64, longitude.Float64}, true, nil
}
