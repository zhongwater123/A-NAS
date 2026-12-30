"""R5 trips on synthetic libraries. Every place is made up or public: PhotoBench's albums are
private, so its places stay out of the code."""

import os
import tempfile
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
SUBURB = signals.Place(2, "Suburb", 31.085, 121.0, "CN", "23", "")  # 9.5 km from HOME
FAR = signals.Place(3, "Far", 25.0, 102.0, "CN", "25", "")
NEXT_TOWN = signals.Place(5, "Next town", 31.095, 121.0, "CN", "23", "")  # 10.6 km from HOME


def visit(first, place, count=10):
    """count photos a minute apart from `first` on; place None: without a location."""
    lat, lon = (place.lat, place.lon) if place else (None, None)
    return [Photo(key=f"{first + timedelta(minutes=i):%Y%m%d%H%M}", library="lib",
                  taken_at=first + timedelta(minutes=i),
                  lat=lat, lon=lon) for i in range(count)]


def evenings(place, first, last):
    """A photo every other evening."""
    days = range(0, (last - first).days + 1, 2)
    return [photo for day in days
            for photo in visit(datetime(first.year, first.month, first.day, 18) + timedelta(day), place, 1)]


def may(*visits, home=HOME):
    """A year at home, except in May: its visits are (day, hour, place, photos)."""
    around = evenings(home, date(2023, 1, 1), date(2023, 4, 30)) + evenings(home, date(2023, 6, 1), date(2023, 12, 31))
    return around + [photo for day, hour, place, count in visits
                     for photo in visit(datetime(2023, 5, day, hour), place, count)]


class TripsTest(unittest.TestCase):
    def test_what_makes_a_trip(self):
        index = signals.PlaceIndex([HOME, SUBURB, FAR, NEXT_TOWN])
        two_days = [(3, 9, FAR, 10), (4, 9, FAR, 10)]
        for name, visits, expected in (
                ("two days, twenty photos", two_days, [("trip:2023-05-03", 20, 2)]),
                ("nineteen photos", [(3, 9, FAR, 10), (4, 9, FAR, 9)], []),
                ("one day", [(3, 9, FAR, 40)], []),
                ("photos without a place count between away photos only",
                 [(3, 7, None, 1), (3, 9, FAR, 10), (4, 9, None, 3), (5, 9, FAR, 10), (5, 20, None, 1)],
                 [("trip:2023-05-03", 23, 3)]),
                ("less than 10 km from home", [(3, 9, SUBURB, 10), (4, 9, SUBURB, 10)], []),
                ("more than 10 km from home", [(3, 9, NEXT_TOWN, 10), (4, 9, NEXT_TOWN, 10)],
                 [("trip:2023-05-03", 20, 2)]),
                ("a night at home between", [(3, 9, FAR, 10), (3, 20, HOME, 1), (4, 9, FAR, 10)], []),
                ("two empty days", [(3, 9, FAR, 10), (6, 9, FAR, 10)], [("trip:2023-05-03", 20, 4)]),
                ("three empty days cut it", [*two_days, (8, 9, FAR, 10), (9, 9, FAR, 10)],
                 [("trip:2023-05-03", 20, 2), ("trip:2023-05-08", 20, 2)]),
                ("any photo on a gap day joins the two", [*two_days, (6, 9, None, 1), (8, 9, FAR, 10), (9, 9, FAR, 10)],
                 [("trip:2023-05-03", 41, 7)])):
            with self.subTest(name):
                found = trips.library_trips(may(*visits), index)
                self.assertEqual([(trip["key"], len(trip["photos"]), trip["days"]) for trip in found], expected)

    def test_trips_split_by_library(self):
        photos = may((3, 9, FAR, 10), (4, 9, FAR, 10))
        other = Photo(key="other", library="other", taken_at=datetime(2023, 5, 3, 20), lat=HOME.lat, lon=HOME.lon)
        self.assertEqual(trips.trips([*photos, other], signals.PlaceIndex([HOME, FAR]), {3: "远方"}),
                         {"other": [], "lib": [{
            "key": "trip:2023-05-03", "start": datetime(2023, 5, 3, 9), "end": datetime(2023, 5, 4, 9, 9), "days": 2,
            "photos": [photo.key for photo in photos[-20:]], "countries": [{"country": "CN", "days": 2}],
            "destinations": [{"place": 3, "name": "远方", "level": "place", "days": 2, "local": 3, "country": "CN"}]}]})

    def test_home_is_where_enough_days_within_half_a_year_were(self):
        def january(first, last):
            return {date(2023, 1, day) for day in range(first, last + 1)}

        for name, days, expected in (
                ("ten days", {1: january(1, 10)}, {1: {1}}), ("nine days", {1: january(1, 9)}, {1: set()}),
                ("3 days of 20 is a second home", {1: january(1, 17), 2: january(18, 20)}, {1: {1, 2}}),
                ("2 days of 20 is not", {1: january(1, 18), 2: january(19, 20)}, {1: {1}}),
                ("six months later, not seven", {1: january(1, 10) | {date(2023, 8, 1)}},
                 {**{month: {1} for month in range(1, 8)}, 8: set()})):
            with self.subTest(name):
                self.assertEqual({month % 12 + 1: set(homes) for month, homes in trips.home_cities(days).items()},
                                 expected)

    def test_a_move_does_not_make_the_new_town_a_trip(self):
        new = signals.Place(4, "New", 39.9, 116.4, "CN", "22", "")
        photos = evenings(HOME, date(2022, 1, 1),
                          date(2022, 12, 31)) + evenings(new, date(2023, 1, 1), date(2024, 12, 31))
        # Back in the old town soon after it is still home; a year and a half later it is a trip.
        for month in (datetime(2023, 3, 1, 9), datetime(2024, 9, 1, 9)):
            photos += visit(month, HOME) + visit(month + timedelta(days=1), HOME)
        self.assertEqual([trip["key"] for trip in trips.library_trips(photos, signals.PlaceIndex([HOME, new]))],
                         ["trip:2024-09-01"])


class DestinationsOfATripTest(unittest.TestCase):
    def test_what_a_trip_went_to(self):
        west = signals.Place(11, "Westcounty", 34.40, 109.20, "CN", "41", "4102")
        east = signals.Place(12, "Eastcounty", 34.14, 109.28, "CN", "41", "4102")
        seaport = signals.Place(13, "Seaport", 10.0, 99.0, "TH", "40", "4001")
        # Home and an outer town of the same prefecture, about 33 km apart; two cities elsewhere.
        town = signals.Place(51, "Hometown", 32.00, 118.00, "CN", "41", "4101")
        outer = signals.Place(52, "Outertown", 32.30, 118.00, "CN", "41", "4101")
        city = signals.Place(53, "Farcity", 26.00, 106.00, "CN", "42", "4201")
        next_city = signals.Place(54, "Nextcity", 27.00, 107.00, "CN", "42", "4202")
        # A port city and, about 10 km east across the water, a village of another country. Seen
        # from the shore the port is 1.22 times as far as the islet, from the boat 1.33 times.
        port = signals.Place(61, "Mainport", 20.00, 110.00, "CN", "43", "", "PPLA2", 4_000_000)
        islet = signals.Place(62, "Islet", 20.00, 110.10, "TW", "01", "", "PPL", 3_000)
        shore, boat = (signals.Place(0, "", 20.00, lon, "", "", "") for lon in (110.055, 110.057))
        index = signals.PlaceIndex([west, east, seaport, town, outer, city, next_city, port, islet])

        def by_province(place):
            return "admin1:XX.01" if place.id in (51, 52) else place.id

        at_port = [(3, 9, port, 10), (4, 9, port, 10), (5, 9, port, 10)]
        at_shore = [(3, 20, shore, 5), (5, 20, shore, 5)]
        both_cities = [(day, hour, place, 10) for day in (3, 4) for hour, place in ((9, city), (16, next_city))]
        for name, group, visits, expected, countries in (
                ("two counties of one city are one destination", trips.prefecture, [(3, 9, west, 10), (4, 9, east, 10)],
                 [("admin2:CN.41.4102", 2)], [("CN", 2)]),
                ("or two, by place", None, [(3, 9, west, 10), (4, 9, east, 10)], [(11, 1), (12, 1)], [("CN", 2)]),
                ("abroad the place itself", trips.prefecture, [(3, 9, seaport, 10), (4, 9, seaport, 10)], [(13, 2)],
                 [("TH", 2)]),
                # The home city's prefecture is the way back, unless the trip went nowhere else or the
                # home is named by its province only, which is too large to call home.
                ("driving home at night", trips.prefecture, [(3, 9, city, 10), (4, 9, city, 10), (5, 1, outer, 6)],
                 [("admin2:CN.42.4201", 2)], [("CN", 2)]),
                ("nowhere else", trips.prefecture, [(3, 9, outer, 10), (4, 9, outer, 10)], [("admin2:CN.41.4101", 2)],
                 [("CN", 2)]),
                ("a home named by its province", by_province, [(3, 9, city, 10), (4, 9, city, 10), (5, 1, outer, 6)],
                 [(53, 2), ("admin1:XX.01", 1)], [("CN", 3)]),
                # Near a border a place of the trip's own country wins, up to 1.25 times as far.
                ("the shore is the port's", trips.prefecture, at_port + at_shore, [(61, 3)], [("CN", 3)]),
                ("the boat is the islet's", trips.prefecture, [*at_port, (4, 20, boat, 5)], [(61, 3), (62, 1)],
                 [("CN", 3), ("TW", 1)]),
                # Both countries have three days, two of the islet's from the shore: the photos decide.
                ("as many days in both", trips.prefecture, [*at_port, *at_shore, (4, 20, islet, 5)], [(61, 3), (62, 1)],
                 [("CN", 3), ("TW", 1)]),
                ("as many days and photos in both", trips.prefecture, [(3, 9, port, 10), (4, 9, shore, 10)],
                 [(61, 1), (62, 1)],
                 [("CN", 1), ("TW", 1)]),
                # Summed over its two destinations the first country would have four days and come first.
                ("a country counts each day once", trips.prefecture,
                 both_cities + [(day, 9, islet, 10) for day in (5, 6, 7)],
                 [(62, 3), ("admin2:CN.42.4201", 2), ("admin2:CN.42.4202", 2)], [("TW", 3), ("CN", 2)])):
            with self.subTest(name):
                (trip,) = trips.library_trips(may(*visits, home=town), index, group=group)
                self.assertEqual([(found["place"], found["days"]) for found in trip["destinations"]], expected)
                self.assertEqual([(found["country"], found["days"]) for found in trip["countries"]], countries)
                # no photo leaves the trip
                self.assertEqual(len(trip["photos"]), sum(count for *_when, count in visits))


class NamesTest(unittest.TestCase):
    """A name a reader knows for every place, in Chinese where GeoNames has one (A for B, 2026-11-19)."""

    # A place as GeoNames has it: (id, name, lat, lon, country, admin1, admin2, feature, population),
    # then its destination, that destination's name, and the name of the place alone.
    EXPECTED = (
        ((21, "Donggang", 35.94, 113.60, "CN", "41", "4101", "PPLA2", 759718), "admin2:CN.41.4101", "东港", "东港"),
        # Filed without a prefecture it takes the nearest place's, 14 km away; filed in another province too, 5 km away.
        ((22, "Beiwan", 35.83, 113.52, "CN", "41", "", "PPLA3", 0), "admin2:CN.41.4101", "东港", "北湾区"),
        ((23, "Xiyuan", 34.09, 108.32, "CN", "41", "4102", "PPLA3", 0), "admin2:CN.41.4102", "西原", "西原"),
        ((24, "Misfiled", 34.07, 108.27, "CN", "42", "", "PPLA4", 7779), "admin2:CN.41.4102", "西原", "西原"),
        # A seat filed without one is its own.
        ((25, "Nanyu", 20.48, 112.08, "CN", "43", "", "PPLA2", 4617251), 25, "南屿", "南屿"),
        ((26, "Nanyu Town", 20.66, 112.22, "CN", "43", "4301", "PPLA4", 8145), "admin2:CN.43.4301", "南屿", "南屿"),
        # A village or subdistrict in China or Taiwan shows as its city or county, a big town by its own name.
        ((28, "Hill Village", 35.95, 113.61, "CN", "41", "4101", "PPL", 5001), "admin2:CN.41.4101", "东港", "东港"),
        ((29, "River Road", 35.93, 113.59, "CN", "41", "4101", "PPLA3", 0), "admin2:CN.41.4101", "东港", "东港"),
        ((30, "Big Town", 35.96, 113.62, "CN", "41", "4101", "PPL", 300000), "admin2:CN.41.4101", "东港", "大镇"),
        ((51, "Upper Village", 23.98, 121.60, "TW", "02", "HUA", "PPLF", 3113), "admin2:TW.02.HUA", "花莲县", "花莲县"),
        ((52, "Lake Village", 24.00, 121.63, "TW", "02", "HUA", "PPLF", 3663), "admin2:TW.02.HUA", "花莲县", "花莲县"),
        # Abroad a place without a Chinese name takes a named one's near by: for Beach Town not Hill Town's,
        # which is nearer but has none, and for Glover Park the big city's, not small Rosslyn's, which is nearer.
        ((31, "Palm Island", 12.89, 103.40, "TH", "62", "8301", "PPLA", 79308), 31, "椰岛", "椰岛"),
        ((32, "Beach Town", 12.90, 103.30, "TH", "62", "8302", "PPL", 14797), 31, "椰岛", "椰岛"),
        ((33, "Hill Town", 12.91, 103.33, "TH", "62", "8302", "PPLA2", 9000), 31, "椰岛", "椰岛"),
        ((61, "Washington", 38.90, -77.04, "US", "DC", "001", "PPLC", 700000), 61, "华盛顿", "华盛顿"),
        ((63, "Rosslyn", 38.90, -77.07, "US", "VA", "013", "PPL", 16000), 63, "罗斯林", "罗斯林"),
        ((65, "Glover Park", 38.92, -77.075, "US", "DC", "001", "PPL", 9000), 61, "华盛顿", "华盛顿"),
        # None near: its province's name, else its own.
        ((34, "North Town", 23.91, 103.95, "TH", "02", "5008", "PPLA2", 9000), "admin1:TH.02", "北岭府", "北岭府"),
        ((35, "Lone Town", 60.0, 60.0, "XX", "09", "", "PPL", 900), 35, "Lone Town", "Lone Town"),
        ((42, "Busan", 35.10, 129.04, "KR", "10", "", "PPLA", 3400000), 42, "釜山", "釜山"),
        # Hong Kong is one destination and has a spelling of its own.
        ((41, "Border Village", 22.30, 114.17, "HK", "NNO", "", "PPL", 5001), "region:HK", "香港", "边村"),
        ((43, "Sandy Point", 22.30, 114.17, "HK", "KKC", "", "PPL", 24557), "region:HK", "香港", "沙咀"))
    PLACES = {place[1]: signals.Place(*place) for place, *_rest in EXPECTED}  # noqa: RUF012  a fixture no test changes
    CHINESE = {21: "东港市", 22: "北湾区", 25: "南屿市", 28: "岭村", 29: "河路街道", 30: "大镇", 31: "椰岛",  # noqa: RUF012
               41: "边村", 42: "釜山广域市", 43: "沙嘴", 52: "湖村", 61: "华盛顿", 63: "罗斯林", 1000001: "北岭府"}

    def destinations(self, *more):
        return trips.Destinations([*self.PLACES.values(), *more], self.CHINESE, {"TH.02": ("North Ridge", 1000001)}, {
            "admin2:CN.41.4101": "东港", "admin2:CN.41.4102": "西原", "admin2:CN.43.4301": "南屿", "admin2:TW.02.HUA": "花莲县"})

    def test_destination_and_display_name_of_a_place(self):
        found = self.destinations()
        for (_id, name, *_rest), *expected in self.EXPECTED:
            with self.subTest(name):
                key = found(self.PLACES[name])
                self.assertEqual([key, found.get(key), found.display(self.PLACES[name])], expected)
        # A title may use the most specific place's own name.
        self.assertEqual([found.local_name(number) for number in (28, 32)], ["岭村", None])
        self.assertEqual([trips.level(key) for key in (31, "admin1:TH.02", "region:HK", "admin2:CN.41.4101")],
                         ["place", "admin1", "region", "admin2"])
        # A place of its own province comes first, then the nearest of any.
        nearer = [signals.Place(number, "", lat, lon, "CN", "44", "4401", "PPL", 100)
                  for number, lat, lon in ((71, 34.08, 108.28), (72, 35.84, 113.53))]
        found = self.destinations(*nearer)
        self.assertEqual([found(self.PLACES[name]) for name in ("Misfiled", "Beiwan")],
                         ["admin2:CN.44.4401", "admin2:CN.41.4101"])

    def test_one_name_is_one_destination(self):
        found, city, town = self.destinations(), self.PLACES["Nanyu"], self.PLACES["Nanyu Town"]
        (trip,) = trips.library_trips(may((3, 9, city, 12), (4, 9, town, 12), (5, 9, city, 2)),
                                      signals.PlaceIndex([HOME, city, town]), found, group=found)
        self.assertEqual(trip["destinations"],
                         [{"place": 25, "name": "南屿", "level": "place", "days": 3, "local": 25, "country": "CN"}])

    def test_short_names(self):
        for full, country, english, short in (
                ("西安市", "CN", None, "西安"), ("临江特别市", "CN", None, "临江"), ("世宗特别自治市", "CN", None, "世宗"),
                ("釜山广域市", "CN", None, "釜山"), ("沙市", "CN", None, "沙市"), ("北岭府", "CN", None, "北岭府"),
                ("名古屋市", "JP", "Nagoya", "名古屋"), ("芭提雅市", "TH", "Pattaya", "芭提雅"),
                ("泽西市", "US", "Jersey City", "泽西市"), ("纽约市", "US", "New York City", "纽约市")):  # it translates "City"
            with self.subTest(full):
                self.assertEqual(trips.short_name(full, country, english), short)

    def test_admin2_names(self):
        rows = [("CN.41.4102", "Xiyuan Shi", 11), ("CN.41.4104", "Dongyuan Shi", 12), ("TW.02.HUA", "Hualien", 13),
                ("US.CA.001", "Alameda", 14)]
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "admin2Codes.txt")
            with open(path, "w", encoding="utf-8") as file:
                file.writelines(f"{code}\t{name}\t{name}\t{number}\n" for code, name, number in rows)
            names = trips.admin2_names(path, lambda ids: {number: "西原市" for number in ids if number in (11, 14)})
        self.assertEqual(names, {"admin2:CN.41.4102": "西原", "admin2:CN.41.4104": "Dongyuan",
                                 "admin2:TW.02.HUA": "Hualien"})


if __name__ == "__main__":
    unittest.main()
