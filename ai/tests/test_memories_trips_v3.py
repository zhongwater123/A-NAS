"""R5 v3 trips on synthetic libraries (no real place in any of them).

Scenarios follow the names of Ente's v3 tests (rust/crates/photos/src/memories/trips/v3/mod.rs at
81fc8d4c), plus the two review points Ente left open and our rule for a library with no home.
"""

import dataclasses
import unittest
from datetime import datetime, timedelta

try:
    import numpy  # noqa: F401
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_trips_v3 as v3
from eval.memories_types import Photo

HOME = (30.0, 120.0)
START = datetime(2025, 1, 1, 10)


@dataclasses.dataclass(frozen=True)
class FakePlace:
    id: int
    lat: float
    lon: float
    country: str = "CN"


class FakeIndex:
    """A place every 0.25 degrees; each is its own city."""

    def nearest(self, lat, lon, max_km=50, country=None):
        glat, glon = round(lat * 4) / 4, round(lon * 4) / 4
        return FakePlace(int((glat + 90) * 4) * 10000 + int((glon + 180) * 4), glat, glon), 0.1


def offset(point, north_km, east_km=0.0):
    return (point[0] + north_km / 111.0, point[1] + east_km / 96.0)


class Library:
    def __init__(self):
        self.photos = []

    def add(self, day, where, count=2, hour=10):
        for i in range(count):
            when = START + timedelta(days=day, hours=hour, minutes=5 * i)
            lat, lon = where if where else (None, None)
            self.photos.append(Photo(key=f"p{len(self.photos)}", library="L", taken_at=when, lat=lat, lon=lon))

    def live_at_home(self, days=400, every=4, away=()):
        """Photos at home every few days, except on the days given (when the member is away)."""
        skip = set(away)
        for day in range(0, days, every):
            if day not in skip:
                self.add(day, HOME)

    def records(self, homes=None):
        found, _ = v3.library_trips(self.photos, FakeIndex(), {}, group=lambda place: place.id, homes=homes)
        return found


def kinds(records):
    return [r["kind"] for r in records]


class TripsV3Test(unittest.TestCase):
    def test_weekends_far_day_trips_and_light_trips_count_but_nearby_towns_do_not(self):
        lib = Library()
        lib.live_at_home(away=(100, 200, 300, 352))
        lib.add(100, offset(HOME, 150), count=6)  # a weekend 150 km away, 12 photos
        lib.add(101, offset(HOME, 150), count=6)
        lib.add(200, offset(HOME, 80), count=16)  # a day trip 80 km away
        lib.add(300, offset(HOME, 80, 10), count=12)  # a day trip with too few photos
        lib.add(350, offset(HOME, 20), count=6)  # a town 20 km away, overnight
        lib.add(351, offset(HOME, 20), count=6)
        found = lib.records()
        trips = [r for r in found if r["kind"] == "trip"]
        self.assertEqual([t["start"].date() for t in trips],
                         [(START + timedelta(days=100)).date(), (START + timedelta(days=200)).date()])
        self.assertEqual(kinds([r for r in found if r["kind"] == "outing"]), ["outing"])

    def test_a_place_visited_every_few_weeks_is_no_trip_even_when_one_visit_is_heavy(self):
        lib = Library()
        lib.live_at_home(away=(100, 130, 160, 190, 191))
        place = offset(HOME, 120)
        for day in (100, 130, 160):  # three light visits within six months
            lib.add(day, place, count=3)
        lib.add(190, place, count=15)  # the fourth, heavy: Ente counted only visits of 10 photos
        lib.add(191, place, count=15)
        self.assertEqual([r for r in lib.records() if r["kind"] == "trip"], [])

    def test_a_place_visited_once_a_year_is_a_trip_each_time(self):
        lib = Library()
        lib.live_at_home(days=760, away=(100, 101, 465, 466))
        place = offset(HOME, 120)
        for day in (100, 465):
            lib.add(day, place, count=6)
            lib.add(day + 1, place, count=6)
        self.assertEqual(len([r for r in lib.records() if r["kind"] == "trip"]), 2)

    def test_days_without_location_count_against_a_place_becoming_home(self):
        # Home photos carry no GPS; a relative's house is photographed on a few days over months.
        lib = Library()
        for day in range(0, 300, 2):
            lib.add(day, None)
        relative = offset(HOME, 200)
        for day in (10, 11, 60, 61, 120, 121, 170):
            lib.add(day, relative)
        homes = v3.detect_homes([(p.taken_at.date(), (p.lat, p.lon)) for p in lib.photos if p.lat is not None],
                                {p.taken_at.date() for p in lib.photos})
        self.assertTrue(homes)
        self.assertTrue(all(not h.residence for h in homes))  # a regular place, not where they live

    def test_a_regular_place_alone_still_leaves_the_stays(self):
        lib = Library()
        for day in range(0, 300, 2):
            lib.add(day, None)
        relative = offset(HOME, 200)
        for day in (10, 11, 60, 61, 120, 121, 170):
            lib.add(day, relative)
        for day in (200, 201, 202):
            lib.add(day, offset(HOME, 900), count=12)
        found, homes = v3.library_trips(lib.photos, FakeIndex(), {}, group=lambda place: place.id)
        self.assertTrue(homes and all(not h.residence for h in homes))
        self.assertIn("stay", kinds(found))

    def test_a_library_of_one_journey_has_no_home_and_no_trip(self):
        lib = Library()
        for day in range(5):
            lib.add(day, offset(HOME, 900), count=12)
        found = lib.records()
        self.assertEqual(kinds(found), ["stay"])

    def test_photos_without_location_after_the_last_place_do_not_make_a_stay(self):
        lib = Library()
        lib.add(0, HOME, count=1)
        for day in range(1, 60):  # evidence of a place on one day only
            lib.add(day, None, count=1)
        self.assertEqual(lib.records(), [])
        lib.add(60, HOME, count=1)  # seen there again: the photos between stay in the run
        self.assertEqual([len(r["photos"]) for r in lib.records()], [61])

    def test_a_place_is_frequent_by_the_half_year_on_either_side_of_each_visit(self):
        place = offset(HOME, 120)
        visits = []
        for day in (0, 170, 180, 350):  # as Ente counts: no four of them within one half year
            lib = Library()
            lib.add(day, place)
            visits.append(lib.photos)
        self.assertEqual(v3.frequent(visits), {1, 2})

    def test_two_points_without_a_place_nearby_are_not_the_same_city(self):
        for north, expected in ((333, "away"), (20, "outing")):
            lib = Library()
            lib.add(0, offset(HOME, north), count=1)
            found = v3.state(lib.photos[0], [v3.Home(HOME, given=True)], lambda _point: None)
            self.assertEqual(found, expected)

    def test_a_shared_province_is_not_a_shared_city(self):
        far = offset(HOME, 333)
        for key, expected in (("admin1:US.AK", ["trip"]), ("admin2:CN.02.0201", [])):
            lib = Library()
            lib.live_at_home(away=range(200, 204))
            for day in range(200, 204):
                lib.add(day, far, count=12)
            found, _ = v3.library_trips(lib.photos, FakeIndex(), {}, group=lambda _place, key=key: key)
            self.assertEqual(kinds(found), expected, key)

    def test_a_home_the_member_gives_makes_that_journey_a_trip(self):
        lib = Library()
        for day in range(5):
            lib.add(day, offset(HOME, 900), count=12)
        self.assertEqual(kinds(lib.records(homes=[HOME])), ["trip"])

    def test_two_months_in_one_place_is_a_stay_not_a_trip(self):
        lib = Library()
        lib.live_at_home(days=500, away=range(100, 162))
        for day in range(100, 162, 2):
            lib.add(day, offset(HOME, 900), count=2)
        self.assertEqual(kinds(lib.records()), ["stay"])

    def test_stray_first_photos_of_a_long_trip_are_dropped(self):
        lib = Library()
        lib.live_at_home(away=range(100, 106))
        lib.add(100, offset(HOME, 300), count=1)  # on the way
        for day in range(101, 106):
            lib.add(day, offset(HOME, 900), count=10)
        trips = [r for r in lib.records() if r["kind"] == "trip"]
        self.assertEqual(len(trips), 1)
        self.assertEqual(trips[0]["start"].date(), (START + timedelta(days=101)).date())


if __name__ == "__main__":
    unittest.main()
