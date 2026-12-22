"""R5 trips on synthetic libraries."""

import unittest
from datetime import date, datetime, timedelta

try:
    import numpy  # noqa: F401
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_signals as signals, memories_trips as trips
from eval.memories_types import Photo

HOME = signals.Place(1, "Home", 31.0, 121.0, "CN", "23", "")
SUBURB = signals.Place(2, "Suburb", 31.05, 121.0, "CN", "23", "")  # about 5.6 km from HOME
FAR = signals.Place(3, "Far", 25.0, 102.0, "CN", "25", "")
NEW = signals.Place(4, "New", 39.9, 116.4, "CN", "22", "")
INDEX = signals.PlaceIndex([HOME, SUBURB, FAR, NEW])


class Library:
    def __init__(self):
        self.photos = []

    def add(self, when, place=None, count=1):
        for i in range(count):
            lat, lon = (place.lat, place.lon) if place else (None, None)
            key = f"lib/{len(self.photos)}"
            self.photos.append(Photo(key=key, library="lib", taken_at=when + timedelta(minutes=i), lat=lat, lon=lon))

    def daily(self, place, first, last, every=2):
        day = first
        while day <= last:
            self.add(datetime(day.year, day.month, day.day, 18), place)
            day += timedelta(days=every)

    def home_year(self, year=2023):
        """Home every other evening, except in May, when the trips below happen."""
        self.daily(HOME, date(year, 1, 1), date(year, 4, 30))
        self.daily(HOME, date(year, 6, 1), date(year, 12, 31))


class TripsTest(unittest.TestCase):
    def test_a_trip_with_unlocated_photos_inside_and_out(self):
        lib = Library()
        lib.home_year()
        lib.daily(SUBURB, date(2023, 3, 2), date(2023, 3, 30), every=7)  # near home: not away
        lib.add(datetime(2023, 5, 3, 7), None)  # before the first away photo: stays out
        lib.add(datetime(2023, 5, 3, 9), FAR, 10)
        lib.add(datetime(2023, 5, 4, 9), None, 3)  # between away photos: in
        lib.add(datetime(2023, 5, 5, 9), FAR, 10)
        lib.add(datetime(2023, 5, 5, 20), None)  # after the last away photo: out
        (trip,) = trips.library_trips(lib.photos, INDEX)
        self.assertEqual(trip["key"], "trip:2023-05-03")
        self.assertEqual((trip["start"], trip["end"].date()), (datetime(2023, 5, 3, 9), date(2023, 5, 5)))
        self.assertEqual(len(trip["photos"]), 23)
        self.assertEqual(trip["days"], 3)
        self.assertEqual(trip["destinations"], [{"place": 3, "name": None, "level": "place", "days": 2, "local": 3, "country": "CN"}])

    def test_small_or_same_day_runs_are_not_trips(self):
        lib = Library()
        lib.home_year()
        lib.add(datetime(2023, 5, 3, 9), FAR, 40)  # one day only
        lib.add(datetime(2023, 5, 10, 9), FAR, 5)
        lib.add(datetime(2023, 5, 11, 9), FAR, 5)  # two days, ten photos
        self.assertEqual(trips.library_trips(lib.photos, INDEX), [])

    def test_three_empty_days_cut_a_trip(self):
        lib = Library()
        lib.home_year()
        lib.add(datetime(2023, 5, 3, 9), FAR, 10)
        lib.add(datetime(2023, 5, 4, 9), FAR, 10)
        lib.add(datetime(2023, 5, 8, 9), FAR, 10)  # 5, 6, 7 empty: a new run
        lib.add(datetime(2023, 5, 9, 9), FAR, 10)
        found = trips.library_trips(lib.photos, INDEX)
        self.assertEqual([t["key"] for t in found], ["trip:2023-05-03", "trip:2023-05-08"])
        lib.add(datetime(2023, 5, 6, 9), None)  # any photo on a gap day joins them
        self.assertEqual([t["days"] for t in trips.library_trips(lib.photos, INDEX)], [7])

    def test_a_move_does_not_make_the_new_town_a_trip(self):
        lib = Library()
        lib.daily(HOME, date(2022, 1, 1), date(2022, 12, 31))
        lib.daily(NEW, date(2023, 1, 1), date(2024, 12, 31))
        lib.add(datetime(2023, 3, 1, 9), HOME, 15)  # back in the old town soon after: still home
        lib.add(datetime(2023, 3, 2, 9), HOME, 15)
        lib.add(datetime(2024, 9, 1, 9), HOME, 15)  # a year and a half later: a trip
        lib.add(datetime(2024, 9, 2, 9), HOME, 15)
        found = trips.library_trips(lib.photos, INDEX)
        self.assertEqual([t["key"] for t in found], ["trip:2024-09-01"])

    def test_home_cities_need_enough_days_and_share(self):
        days = {1: {date(2023, 1, d) for d in range(1, 21)}, 2: {date(2023, 1, 25), date(2023, 1, 26)}}
        homes = trips.home_cities(days)
        self.assertEqual(homes[trips.month_index(date(2023, 1, 1))], frozenset({1}))
        self.assertEqual(trips.home_cities({1: {date(2023, 1, 1)}}), {trips.month_index(date(2023, 1, 1)): frozenset()})
        lib = Library()  # too few located days: no home, no trip
        lib.add(datetime(2023, 5, 3, 9), FAR, 15)
        lib.add(datetime(2023, 5, 4, 9), FAR, 15)
        self.assertEqual(trips.library_trips(lib.photos, INDEX), [])

    def test_trips_split_by_library(self):
        lib = Library()
        lib.home_year()
        lib.add(datetime(2023, 5, 3, 9), FAR, 10)
        lib.add(datetime(2023, 5, 4, 9), FAR, 10)
        found = trips.trips(lib.photos, INDEX, {3: "远方"})
        self.assertEqual(list(found), ["lib"])
        self.assertEqual(found["lib"][0]["destinations"][0]["name"], "远方")


class PrefectureTest(unittest.TestCase):
    def test_two_counties_of_one_city_are_one_destination(self):
        # Made-up places (PhotoBench is private; its places stay out of the code).
        west = signals.Place(11, "Westcounty", 34.40, 109.20, "CN", "41", "4102")
        east = signals.Place(12, "Eastcounty", 34.14, 109.28, "CN", "41", "4102")
        seaport = signals.Place(13, "Seaport", 10.0, 99.0, "TH", "40", "")
        index = signals.PlaceIndex([HOME, west, east, seaport])
        lib = Library()
        lib.home_year()
        lib.add(datetime(2023, 5, 3, 9), west, 12)
        lib.add(datetime(2023, 5, 4, 9), east, 12)
        lib.add(datetime(2023, 5, 20, 9), seaport, 12)
        lib.add(datetime(2023, 5, 21, 9), seaport, 12)
        first, second = trips.library_trips(lib.photos, index)
        self.assertEqual(first["destinations"], [{"place": "admin2:CN.41.4102", "name": None, "level": "admin2", "days": 2, "local": 11, "country": "CN"}])
        self.assertEqual(first["countries"], [{"country": "CN", "days": 2}])
        self.assertEqual(second["destinations"], [{"place": 13, "name": None, "level": "place", "days": 2, "local": 13, "country": "TH"}])
        # Per place, as before: both counties stay separate destinations.
        first, _ = trips.library_trips(lib.photos, index, group=None)
        self.assertEqual(len(first["destinations"]), 2)

    def test_admin2_names_drop_the_shi(self):
        import os
        import tempfile
        rows = [("CN.41.4102", "Xiyuan Shi", "1000011"), ("CN.41.4104", "Dongyuan Shi", "1000012"),
                ("US.CA.001", "Alameda County", "5322745")]
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "admin2Codes.txt")
            with open(path, "w", encoding="utf-8") as file:
                for code, name, geonameid in rows:
                    file.write(chr(9).join((code, name, name, geonameid)) + chr(10))
            names = trips.admin2_names(path, lambda ids: {1000011: "西原市"})
        self.assertEqual(names, {"admin2:CN.41.4102": "西原", "admin2:CN.41.4104": "Dongyuan"})


class TripPlacesTest(unittest.TestCase):
    """The two corrections of a trip's destinations (the user, 2026-11-20). Made-up
    places, as above."""

    # Home and an outer town of the same prefecture, about 33 km apart; a city elsewhere.
    TOWN = signals.Place(51, "Hometown", 32.00, 118.00, "CN", "41", "4101")
    OUTER = signals.Place(52, "Outertown", 32.30, 118.00, "CN", "41", "4101")
    CITY = signals.Place(53, "Farcity", 26.00, 106.00, "CN", "42", "4201")
    # A port city and, about 10 km east across the water, a village of another country.
    PORT = signals.Place(61, "Mainport", 20.00, 110.00, "CN", "43", "", "PPLA2", 4_000_000)
    ISLET = signals.Place(62, "Islet", 20.00, 110.10, "TW", "01", "", "PPL", 3_000)

    def library(self):
        lib = Library()
        lib.daily(self.TOWN, date(2023, 1, 1), date(2023, 4, 30))
        lib.daily(self.TOWN, date(2023, 6, 1), date(2023, 12, 31))
        return lib

    def test_the_home_prefecture_is_the_way_back_not_a_destination(self):
        index = signals.PlaceIndex([self.TOWN, self.OUTER, self.CITY])
        lib = self.library()
        lib.add(datetime(2023, 5, 3, 9), self.CITY, 10)
        lib.add(datetime(2023, 5, 4, 9), self.CITY, 10)
        lib.add(datetime(2023, 5, 5, 1), self.OUTER, 6)  # driving home from the station at night
        lib.add(datetime(2023, 5, 20, 9), self.OUTER, 12)  # a trip to the outer town alone keeps it
        lib.add(datetime(2023, 5, 21, 9), self.OUTER, 12)
        first, second = trips.library_trips(lib.photos, index)
        self.assertEqual((len(first["photos"]), first["days"]), (26, 3))  # the trip itself is unchanged
        self.assertEqual([(d["place"], d["days"]) for d in first["destinations"]], [("admin2:CN.42.4201", 2)])
        self.assertEqual([(d["place"], d["days"]) for d in second["destinations"]], [("admin2:CN.41.4101", 2)])

    def test_a_home_named_by_its_province_excludes_nothing(self):
        def group(place):
            return "admin1:XX.01" if place.id in (51, 52) else place.id
        index = signals.PlaceIndex([self.TOWN, self.OUTER, self.CITY])
        lib = self.library()
        lib.add(datetime(2023, 5, 3, 9), self.CITY, 10)
        lib.add(datetime(2023, 5, 4, 9), self.CITY, 10)
        lib.add(datetime(2023, 5, 5, 1), self.OUTER, 6)
        (trip,) = trips.library_trips(lib.photos, index, group=group)
        self.assertEqual([(d["place"], d["days"]) for d in trip["destinations"]], [(53, 2), ("admin1:XX.01", 1)])

    def test_a_place_barely_nearer_across_a_border_gives_way(self):
        index = signals.PlaceIndex([self.TOWN, self.PORT, self.ISLET])
        shore = signals.Place(0, "", 20.00, 110.055, "", "", "")  # about 4.7 km from the islet, 5.7 km from the port
        lib = self.library()
        lib.add(datetime(2023, 5, 3, 9), self.PORT, 10)
        lib.add(datetime(2023, 5, 3, 20), shore, 5)
        lib.add(datetime(2023, 5, 4, 9), self.PORT, 10)
        lib.add(datetime(2023, 5, 5, 9), self.PORT, 10)
        lib.add(datetime(2023, 5, 5, 20), shore, 5)
        (trip,) = trips.library_trips(lib.photos, index)
        self.assertEqual([(d["place"], d["days"], d["country"]) for d in trip["destinations"]], [(61, 3, "CN")])
        self.assertEqual(index.nearest(20.00, 110.055)[0].id, 62)  # the photos' own place is unchanged
        self.assertEqual(index.nearest(20.00, 110.055, country="CN")[0].id, 61)
        # On the islet itself: a destination of its own. Its country now has as many days
        # (two of them the shore's), so the photos decide which country the trip was in.
        lib.add(datetime(2023, 5, 4, 14), self.ISLET, 5)
        (trip,) = trips.library_trips(lib.photos, index)
        self.assertEqual([(d["place"], d["days"], d["country"]) for d in trip["destinations"]], [(61, 3, "CN"), (62, 1, "TW")])
        self.assertEqual(trip["countries"], [{"country": "CN", "days": 3}, {"country": "TW", "days": 1}])
        far = signals.Place(0, "", 20.00, 110.09, "", "", "")  # 1 km from the islet, 9.4 km from the port: no tie
        lib.add(datetime(2023, 5, 4, 16), far, 5)
        (trip,) = trips.library_trips(lib.photos, index)
        self.assertEqual([(d["place"], d["days"]) for d in trip["destinations"]], [(61, 3), (62, 1)])
        self.assertEqual(len(trip["photos"]), 50)

    def test_a_country_counts_each_day_once(self):
        nextcity = signals.Place(54, "Nextcity", 27.00, 107.00, "CN", "42", "4202")
        index = signals.PlaceIndex([self.TOWN, self.CITY, nextcity, self.PORT, self.ISLET])
        lib = self.library()
        for day in (3, 4):  # two cities a day, both days
            lib.add(datetime(2023, 5, day, 9), self.CITY, 10)
            lib.add(datetime(2023, 5, day, 16), nextcity, 10)
        lib.add(datetime(2023, 5, 5, 9), self.ISLET, 10)
        lib.add(datetime(2023, 5, 6, 9), self.ISLET, 10)
        lib.add(datetime(2023, 5, 7, 9), self.ISLET, 10)
        (trip,) = trips.library_trips(lib.photos, index)
        self.assertEqual([d["days"] for d in trip["destinations"] if d["country"] == "CN"], [2, 2])
        # Summed over destinations the first country would have 4 days and come first.
        self.assertEqual(trip["countries"], [{"country": "TW", "days": 3}, {"country": "CN", "days": 2}])

    def test_two_countries_with_as_many_days_and_photos_correct_nothing(self):
        index = signals.PlaceIndex([self.TOWN, self.PORT, self.ISLET])
        shore = signals.Place(0, "", 20.00, 110.055, "", "", "")
        lib = self.library()
        lib.add(datetime(2023, 5, 3, 9), self.PORT, 10)
        lib.add(datetime(2023, 5, 4, 9), shore, 10)
        (trip,) = trips.library_trips(lib.photos, index)
        self.assertEqual(sorted((d["place"], d["days"]) for d in trip["destinations"]), [(61, 1), (62, 1)])


class DestinationsTest(unittest.TestCase):
    """Names for places without a prefecture or a Chinese name (A for B, 2026-11-19).
    The places are made up: PhotoBench's albums are private, so its places stay
    out of the code."""

    DONGGANG = signals.Place(21, "Donggang", 35.94, 113.60, "CN", "41", "4101", "PPLA2", 759718)
    BEIWAN = signals.Place(22, "Beiwan", 35.83, 113.52, "CN", "41", "", "PPLA3", 0)
    XIYUAN = signals.Place(23, "Xiyuan", 34.09, 108.32, "CN", "41", "4102", "PPLA3", 0)
    MISFILED = signals.Place(24, "Misfiled", 34.07, 108.27, "CN", "42", "", "PPLA4", 7779)
    NANYU = signals.Place(25, "Nanyu", 20.48, 112.08, "CN", "43", "", "PPLA2", 4617251)
    NANYU_TOWN = signals.Place(26, "Nanyu Town", 20.66, 112.22, "CN", "43", "4301", "PPLA4", 8145)
    PALM_ISLAND = signals.Place(31, "Palm Island", 12.89, 103.40, "TH", "62", "8301", "PPLA", 79308)
    BEACH_TOWN = signals.Place(32, "Beach Town", 12.90, 103.30, "TH", "62", "8302", "PPL", 14797)
    HILL_TOWN = signals.Place(33, "Hill Town", 12.91, 103.33, "TH", "62", "8302", "PPLA2", 9000)  # no Chinese name
    NORTH_TOWN = signals.Place(34, "North Town", 23.91, 103.95, "TH", "02", "5008", "PPLA2", 9000)
    BORDER_VILLAGE = signals.Place(41, "Border Village", 22.30, 114.17, "HK", "NNO", "", "PPL", 5001)
    BUSAN = signals.Place(42, "Busan", 35.10, 129.04, "KR", "10", "", "PPLA", 3400000)
    PLACES = [DONGGANG, BEIWAN, XIYUAN, MISFILED, NANYU, NANYU_TOWN, PALM_ISLAND, BEACH_TOWN, HILL_TOWN,  # noqa: RUF012  a fixture no test changes
              NORTH_TOWN, BORDER_VILLAGE, BUSAN]
    CHINESE = {21: "东港市", 22: "北湾区", 25: "南屿市", 31: "椰岛", 41: "边村", 42: "釜山广域市", 1000001: "北岭府"}  # noqa: RUF012  a fixture no test changes

    def destinations(self):
        admin1 = {"TH.02": ("North Ridge", 1000001), "TH.62": ("Palm Island", 1000002)}
        admin2 = {"admin2:CN.41.4101": "东港", "admin2:CN.41.4102": "西原", "admin2:CN.43.4301": "南屿"}
        return trips.Destinations(self.PLACES, self.CHINESE, admin1, admin2)

    def test_chinese_places_without_a_prefecture(self):
        d = self.destinations()
        self.assertEqual(d(self.BEIWAN), "admin2:CN.41.4101")  # 14 km from 东港
        self.assertEqual(d(self.MISFILED), "admin2:CN.41.4102")  # filed in province 42, 5 km from a 41 place
        self.assertEqual(d(self.NANYU), 25)  # a seat is its own
        self.assertEqual((d.get(d(self.BEIWAN)), d.get(d(self.NANYU))), ("东港", "南屿"))

    def test_own_province_first(self):
        near_other = signals.Place(27, "Over the border", 34.08, 108.28, "CN", "44", "4401", "PPL", 100)
        d = trips.Destinations([*self.PLACES, near_other], self.CHINESE, {}, {})
        self.assertEqual(d(self.BEIWAN), "admin2:CN.41.4101")
        self.assertEqual(d(self.MISFILED), "admin2:CN.44.4401")  # none of province 42 near: the nearest of any

    def test_places_abroad_without_a_chinese_name(self):
        d = self.destinations()
        self.assertEqual(d(self.BEACH_TOWN), 31)  # Hill Town is nearer but has no Chinese name
        self.assertEqual(d.get(31), "椰岛")
        self.assertEqual(d(self.NORTH_TOWN), "admin1:TH.02")  # no named place near: its province
        self.assertEqual(d.get("admin1:TH.02"), "北岭府")
        self.assertEqual([trips.level(k) for k in (31, "admin1:TH.02", "region:HK", "admin2:CN.41.4101")],
                         ["place", "admin1", "region", "admin2"])
        self.assertEqual(d(self.BORDER_VILLAGE), "region:HK")
        self.assertEqual(d.get("region:HK"), "香港")
        self.assertEqual((d(self.BUSAN), d.get(42)), (42, "釜山"))
        self.assertEqual(d.local_name(32), None)
        # An event's place: its own Chinese name, else its destination's.
        self.assertEqual([d.display(p) for p in (self.BEIWAN, self.BEACH_TOWN, self.NORTH_TOWN, self.BUSAN)],
                         ["北湾区", "椰岛", "北岭府", "釜山"])

    def test_a_village_or_subdistrict_in_china_shows_as_its_city(self):
        village = signals.Place(28, "Hill Village", 35.95, 113.61, "CN", "41", "4101", "PPL", 5001)
        street = signals.Place(29, "River Road", 35.93, 113.59, "CN", "41", "4101", "PPLA3", 0)
        big_town = signals.Place(30, "Big Town", 35.96, 113.62, "CN", "41", "4101", "PPL", 300000)
        chinese = {**self.CHINESE, 28: "岭村", 29: "河路街道", 30: "大镇"}
        admin2 = {"admin2:CN.41.4101": "东港"}
        d = trips.Destinations([*self.PLACES, village, street, big_town], chinese, {}, admin2)
        self.assertEqual([d.display(p) for p in (village, street, big_town, self.BEIWAN, self.DONGGANG)],
                         ["东港", "东港", "大镇", "北湾区", "东港"])
        self.assertEqual(d.local_name(28), "岭村")  # a trip's most specific place keeps it

    def test_hong_kong_and_macao_spell_their_own_way(self):
        point = signals.Place(43, "Sandy Point", 22.30, 114.17, "HK", "KKC", "", "PPL", 24557)
        d = trips.Destinations([*self.PLACES, point], {**self.CHINESE, 43: "沙嘴"}, {}, {})
        self.assertEqual((d.display(point), d.get(d(point))), ("沙咀", "香港"))
        self.assertEqual(d.display(self.BORDER_VILLAGE), "边村")  # a small place there keeps its name

    def test_a_big_city_near_by_beats_a_small_town_nearer(self):
        washington = signals.Place(61, "Washington", 38.90, -77.04, "US", "DC", "001", "PPLC", 700000)
        adams_morgan = signals.Place(62, "Adams Morgan", 38.92, -77.04, "US", "DC", "001", "PPL", 20000)
        rosslyn = signals.Place(63, "Rosslyn", 38.90, -77.07, "US", "VA", "013", "PPL", 16000)
        cleveland_park = signals.Place(64, "Cleveland Park", 38.94, -77.06, "US", "DC", "001", "PPL", 10000)
        glover_park = signals.Place(65, "Glover Park", 38.92, -77.075, "US", "DC", "001", "PPL", 9000)
        chinese = {61: "华盛顿", 62: "亚当斯摩根", 63: "罗斯林"}
        d = trips.Destinations([washington, adams_morgan, rosslyn, cleveland_park, glover_park], chinese, {}, {})
        self.assertEqual(d(cleveland_park), 61)
        self.assertEqual(d(glover_park), 61)  # Rosslyn is nearer, but small

    def test_taiwan_by_county(self):
        upper = signals.Place(51, "Upper Village", 23.98, 121.60, "TW", "02", "HUA", "PPLF", 3113)
        lake = signals.Place(52, "Lake Village", 24.00, 121.63, "TW", "02", "HUA", "PPLF", 3663)
        d = trips.Destinations([upper, lake], {52: "湖村"}, {}, {"admin2:TW.02.HUA": "花莲县"})
        self.assertEqual((d(upper), d(lake)), ("admin2:TW.02.HUA", "admin2:TW.02.HUA"))
        self.assertEqual(d.get("admin2:TW.02.HUA"), "花莲县")

    def test_short_names(self):
        self.assertEqual([trips.short_name(n) for n in ("西安市", "临江特别市", "世宗特别自治市", "釜山广域市", "沙市", "北岭府")],
                         ["西安", "临江", "世宗", "釜山", "沙市", "北岭府"])
        self.assertEqual([trips.short_name("泽西市", "US", "Jersey City"), trips.short_name("名古屋市", "JP", "Nagoya"),
                          trips.short_name("芭提雅市", "TH", "Pattaya"), trips.short_name("纽约市", "US", "New York City")],
                         ["泽西市", "名古屋", "芭提雅", "纽约市"])

    def test_one_name_is_one_destination(self):
        d = self.destinations()
        index = signals.PlaceIndex([HOME, *self.PLACES])
        lib = Library()
        lib.home_year()
        lib.add(datetime(2023, 5, 3, 9), self.NANYU, 12)
        lib.add(datetime(2023, 5, 4, 9), self.NANYU_TOWN, 12)
        lib.add(datetime(2023, 5, 5, 9), self.NANYU, 2)
        lib.add(datetime(2023, 5, 20, 9), self.BEACH_TOWN, 12)
        lib.add(datetime(2023, 5, 21, 9), self.PALM_ISLAND, 12)
        first, second = trips.library_trips(lib.photos, index, d, group=d)
        self.assertEqual(first["destinations"], [{"place": 25, "name": "南屿", "level": "place", "days": 3, "local": 25, "country": "CN"}])
        self.assertEqual(second["destinations"], [{"place": 31, "name": "椰岛", "level": "place", "days": 2, "local": 31, "country": "TH"}])


class TeamlibPhotosTest(unittest.TestCase):
    """--source teamlib on a made-up two-person library, with this layer's modules only."""

    def test_the_trips_and_the_signals_read_a_library_through_one_function(self):
        # Two copies of a reader once gave one photo two capture times (#981 review).
        for name in ("teamlib_capture_time", "teamlib_photos", "photobench_photos", "teamlib_excluded"):
            self.assertFalse(hasattr(trips, name), name)
        self.assertFalse(hasattr(signals, "teamlib_excluded"))

    def test_manifest_duplicates_and_filled_times(self):
        import csv
        import os
        import tempfile

        base = tempfile.mkdtemp()
        fields = ["relpath", "kind", "exif_taken_at", "api_taken_at", "offset", "lat", "lon"]
        rows = {"P1": [{"relpath": "a.jpg", "kind": "photo", "exif_taken_at": "2026-08-05 10:00:00",
                        "api_taken_at": "", "offset": "", "lat": "30.5", "lon": "120.1"},
                       {"relpath": "a-copy.jpg", "kind": "photo", "exif_taken_at": "", "api_taken_at": "",
                        "offset": "", "lat": "", "lon": ""},
                       {"relpath": "b.jpg", "kind": "photo", "exif_taken_at": "", "api_taken_at": "0001-01-01T00:00:00Z",
                        "offset": "", "lat": "0", "lon": "0"},
                       {"relpath": "v.mov", "kind": "video", "exif_taken_at": "2026-08-05 10:01:00",
                        "api_taken_at": "", "offset": "", "lat": "", "lon": ""}],
                "P2": [{"relpath": "c.jpg", "kind": "photo", "exif_taken_at": "", "api_taken_at": "2026-08-06T02:00:00Z",
                        "offset": "+08:00", "lat": "nan", "lon": "nan"}]}
        for person, person_rows in rows.items():
            os.makedirs(os.path.join(base, "teamlib", person))
            with open(os.path.join(base, "teamlib", person, "manifest.csv"), "w", encoding="utf-8", newline="") as file:
                writer = csv.DictWriter(file, fields)
                writer.writeheader()
                writer.writerows(person_rows)
        runs = os.path.join(base, "runs", "memories")
        os.makedirs(runs)
        with open(os.path.join(runs, "teamlib-duplicates.csv"), "w", encoding="utf-8", newline="") as file:
            file.write("dropped,kept,cosine\nteamlib:P1/a-copy.jpg,teamlib:P1/a.jpg,0.99\n")
        with open(os.path.join(runs, "teamlib-filled.csv"), "w", encoding="utf-8", newline="") as file:
            file.write("key,taken_at,time_source,lat,lon,place_source\n"
                       "teamlib:P1/b.jpg,2026-08-05 11:00:00,file_name,30.6,120.2,time_neighbour\n")
        found = {p.key: (p.library, p.taken_at, p.lat, p.lon) for p in trips.placed(signals.teamlib_photos(base))}
        self.assertEqual(found, {
            "teamlib:P1/a.jpg": ("P1", datetime(2026, 8, 5, 10), 30.5, 120.1),
            "teamlib:P1/b.jpg": ("P1", datetime(2026, 8, 5, 11), 30.6, 120.2),
            "teamlib:P2/c.jpg": ("P2", datetime(2026, 8, 6, 10), None, None),
        })


if __name__ == "__main__":
    unittest.main()
