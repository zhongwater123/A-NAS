package domain

import (
	"cmp"
	"math"
	"slices"
)

// overlapsFootage compares the source windows actually rendered. Distinct
// catalog beats can render overlapping frames when a slot outlasts a beat.
func overlapsFootage(shot VenusShot, film []VenusShot) bool {
	for _, other := range film {
		if shot.AssetID == other.AssetID && shot.From < other.To && other.From < shot.To {
			return true
		}
	}
	return false
}

// freeWindow places a shot in the nearest gap in [start, end], preserving
// its duration and speed. Use the same millisecond grid as persisted edits.
func freeWindow(shot VenusShot, start, end float64, film []VenusShot) (VenusShot, bool) {
	ms := func(t float64) int { return int(math.Round(t * 1000)) }
	lo, hi := ms(max(0, start)), ms(min(end, shot.SourceDuration))
	from, length := ms(shot.From), ms(shot.To)-ms(shot.From)
	if length <= 0 || lo+length > hi {
		return shot, false
	}
	if lo <= from && from+length <= hi && !overlapsFootage(shot, film) {
		return shot, true
	}
	var used [][2]int
	for _, other := range film {
		if other.AssetID == shot.AssetID && other.To > start && other.From < end {
			used = append(used, [2]int{ms(other.From), ms(other.To)})
		}
	}
	slices.SortFunc(used, func(a, b [2]int) int { return cmp.Compare(a[0], b[0]) })
	best, distance := 0, math.MaxInt
	gap := func(right int) {
		if right-lo < length {
			return
		}
		at := min(max(from, lo), right-length)
		delta := max(at-from, from-at)
		if delta < distance {
			best, distance = at, delta
		}
	}
	for _, span := range used {
		gap(min(hi, span[0]))
		lo = max(lo, span[1])
	}
	gap(hi)
	if distance == math.MaxInt {
		return shot, false
	}
	shot.From, shot.To = float64(best)/1000, float64(best+length)/1000
	return shot, true
}
