package photos

import (
	"context"
	"database/sql"
	"errors"
	"slices"
	"time"
)

func timelineMonthsWhere(p Principal) string {
	return " FROM assets a WHERE a.library_id = ? AND " + listedAssets(p, "a")
}

// minTimelineRangeAssets is how many assets a library has before its months
// are counted in ranges. A range takes two queries, about 25 µs together, and
// earns them back once some 170 assets are in it: 10,000 assets break even at
// 60 months, 1,000 assets in 60 months take half as long again as the scan.
// Below this many the scan is done within about 15 ms anyway, and looking
// this far costs a library under 0.5 ms (BenchmarkTimelineMonthSummary on the
// development server, 2026-12-15). Tests lower it.
var minTimelineRangeAssets = 8192

// prefersTimelineMonthRanges reports whether the library is large enough.
func (s *Service) prefersTimelineMonthRanges(ctx context.Context, p Principal, libraryID string) (bool, error) {
	// The assistant's filter can leave very few qualifying photos in
	// a large video library. Avoid probing those hidden rows twice.
	if p.Assistant {
		return false, nil
	}
	var enough bool
	err := s.db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1"+timelineMonthsWhere(p)+" LIMIT 1 OFFSET ?)",
		libraryID, minTimelineRangeAssets-1).Scan(&enough)
	return enough, err
}

// Bound the number of count and seek pairs while the read transaction
// holds the catalog connection: 160 cover 13 years of months and take about
// 4 ms besides the rows they count. Beyond this budget, use the one-pass scan.
const maxTimelineMonthRanges = 160

type timelineMonthBand struct {
	month, lower, upper string
}

// timelineMonthsByRange counts visible assets in indexed time intervals
// without transferring a timestamp for each asset to Go. The bool is false
// when the range budget is exhausted or a catalog date needs the scan path.
func (s *Service) timelineMonthsByRange(ctx context.Context, p Principal, libraryID string) ([]TimelineMonth, bool, error) {
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, false, err
	}
	defer tx.Rollback()
	const key = "IFNULL(a.taken_at, a.imported_at)"
	where := timelineMonthsWhere(p)
	lastQuery := "SELECT " + key + ", typeof(" + key + ")" + where
	order := " ORDER BY " + key + " DESC LIMIT 1"
	var latest, clockType string
	err = tx.QueryRowContext(ctx, lastQuery+order, libraryID).Scan(&latest, &clockType)
	if errors.Is(err, sql.ErrNoRows) {
		return []TimelineMonth{}, true, nil
	} else if err != nil {
		return nil, false, err
	}
	nextStmt, err := tx.PrepareContext(ctx, lastQuery+" AND "+key+" < ?"+order)
	if err != nil {
		return nil, false, err
	}
	defer func() { _ = nextStmt.Close() }()
	// Discover all bands before counting any. A long catalog can exceed the
	// seek budget; in that case, don't aggregate part of it and then scan it again.
	bands := make([]timelineMonthBand, 0, 16)
	for {
		if len(bands) == maxTimelineMonthRanges {
			// Roll back the read transaction before the caller scans instead.
			return nil, false, nil
		}
		// SQLite sorts numbers before and blobs after every text clock, so
		// the counts, bounded by text clocks, would leave such rows out
		// without noticing. The seeks do meet them, first or last.
		if clockType != "text" {
			return nil, false, nil
		}
		at, err := parseTime(latest)
		if err != nil {
			return nil, false, err
		}
		local := at.In(s.location)
		zoneStart, _ := local.ZoneBounds()
		_, offset := local.Zone()
		// In this offset interval, the local month starts at this UTC
		// instant. A transition can make the real interval start later.
		first := time.Date(local.Year(), local.Month(), 1, 0, 0, 0, 0, time.UTC).
			Add(-time.Duration(offset) * time.Second)
		if !zoneStart.IsZero() && zoneStart.After(first) {
			first = zoneStart
		}
		// Catalog times sort lexically in fixed-width UTC form. Keep the
		// scan path for extreme or noncanonical date boundaries.
		if first.After(at) || first.UTC().Year() < 0 || first.UTC().Year() > 9999 || formatTime(at) != latest {
			return nil, false, nil
		}
		utcFirst := time.Date(at.Year(), at.Month(), 1, 0, 0, 0, 0, time.UTC)
		if utcFirst.After(first) {
			first = utcFirst
		}
		lower := formatTime(first)
		bands = append(bands, timelineMonthBand{month: local.Format(monthLayout), lower: lower, upper: latest})
		if err := nextStmt.QueryRowContext(ctx, libraryID, lower).Scan(&latest, &clockType); errors.Is(err, sql.ErrNoRows) {
			break
		} else if err != nil {
			return nil, false, err
		}
	}

	// Each band is also inside one UTC month, between two valid catalog
	// times. Thus its UTC year, month and day bounds are already known.
	// Spot noncanonical clocks and preserve the scan's handling of them.
	const digit = "[0-9]"
	const fraction = digit + digit + digit + digit + digit + digit + digit + digit + digit
	const canonical = "length(CAST(" + key + " AS BLOB)) = 30 AND " + key +
		" GLOB '????-??-" + digit + digit + "T[0-2]" + digit + ":[0-5]" + digit + ":[0-5]" + digit + "." + fraction + "Z' AND " +
		"substr(" + key + ",12,2) <= '23'"
	count := "SELECT COUNT(*), COALESCE(SUM(NOT " + notVideo("a.object_id") + "), 0), " +
		"COUNT(CASE WHEN " + canonical + " THEN 1 END)"
	countStmt, err := tx.PrepareContext(ctx, count+where+" AND "+key+" >= ? AND "+key+" <= ?")
	if err != nil {
		return nil, false, err
	}
	defer func() { _ = countStmt.Close() }()
	months := make([]TimelineMonth, 0, len(bands))
	for _, band := range bands {
		month := TimelineMonth{Month: band.month}
		var canonicalCount int
		if err := countStmt.QueryRowContext(ctx, libraryID, band.lower, band.upper).Scan(&month.Photos, &month.Videos, &canonicalCount); err != nil {
			return nil, false, err
		}
		if month.Photos == 0 || canonicalCount != month.Photos {
			return nil, false, nil
		}
		months = appendTimelineMonth(months, month)
	}
	return months, true, nil
}

// A clock change can cross back into the preceding month. The grid has
// one row per month key even when that month occupies two UTC spans.
func appendTimelineMonth(months []TimelineMonth, part TimelineMonth) []TimelineMonth {
	i := len(months)
	for i > 0 && months[i-1].Month < part.Month {
		i--
	}
	if i > 0 && months[i-1].Month == part.Month {
		months[i-1].Photos += part.Photos
		months[i-1].Videos += part.Videos
		return months
	}
	return slices.Insert(months, i, part)
}

type monthSpan struct{ start, end time.Time }

// localMonthSpans takes the requested calendar month as a UTC label. In
// each constant-offset zone interval, intersect it with the shifted month.
// Look one day either side for IANA offsets. Merge touching spans so even
// a normal DST month still takes one indexed range.
func localMonthSpans(start time.Time, loc *time.Location) []monthSpan {
	end := start.AddDate(0, 1, 0)
	lower := start.Add(-24 * time.Hour)
	upper := end.Add(24 * time.Hour)
	var spans []monthSpan
	for upper.After(lower) {
		at := upper.Add(-time.Nanosecond).In(loc)
		zoneStart, _ := at.ZoneBounds()
		_, offset := at.Zone()
		if zoneStart.IsZero() || zoneStart.Before(lower) {
			zoneStart = lower
		}
		from := start.Add(-time.Duration(offset) * time.Second)
		if zoneStart.After(from) {
			from = zoneStart
		}
		to := end.Add(-time.Duration(offset) * time.Second)
		if upper.Before(to) {
			to = upper
		}
		if from.Before(to) {
			if n := len(spans); n > 0 && spans[n-1].start.Equal(to) {
				spans[n-1].start = from
			} else {
				spans = append(spans, monthSpan{from, to})
			}
		}
		upper = zoneStart
	}
	return spans
}
