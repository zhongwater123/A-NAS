package imagerender

import (
	"math"
	"testing"
)

func TestValidLocation(t *testing.T) {
	for _, tc := range []struct {
		lat, lon float64
		want     bool
	}{
		{36.07, 120.38, true},
		{-33.85, 151.21, true},
		{0, 0, false}, // a camera that wrote GPS tags without a fix
		{0, 12.5, true},
		{90.5, 10, false},
		{10, 180.5, false},
		{math.NaN(), 10, false},
		{10, math.Inf(1), false},
	} {
		if got := ValidLocation(tc.lat, tc.lon); got != tc.want {
			t.Errorf("ValidLocation(%v, %v) = %v, want %v", tc.lat, tc.lon, got, tc.want)
		}
	}
}
