import gzip
import json
import os
import tempfile
import unittest

try:
    import numpy  # noqa: F401
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_places_export as export, memories_signals as signals, memories_trips as trips

# Made-up places: a city with a section, a district without a prefecture of its own, a village.
CITY = signals.Place(1, "Lakeview", 30.0, 120.0, "CN", "02", "0201", "PPLA2", 2_000_000)
SECTION = signals.Place(2, "Lakeview Old Town", 30.02, 120.02, "CN", "02", "0201", "PPLX", 0)
TOWN = signals.Place(3, "Reedford", 30.1, 120.1, "CN", "02", "", "PPL", 5_000)
ABROAD = signals.Place(4, "Hillmouth", 48.0, 10.0, "DE", "01", "", "PPL", 800)


class ExportTest(unittest.TestCase):
    def setUp(self):
        places = [CITY, SECTION, TOWN, ABROAD]
        chinese = {1: "湖景市", 3: "芦渡镇"}
        self.destinations = trips.Destinations(places, chinese, {"DE.01": ("Upland", 99)},
                                               {"admin2:CN.02.0201": "湖景"})
        self.index = signals.PlaceIndex(places)
        self.table = {row[0]: row for row in export.rows(places, self.destinations, self.index)}

    def test_each_place_gets_its_city_and_name(self):
        self.assertEqual(self.table[2][6], 1)  # the section rolls up to its city
        self.assertEqual(self.table[3][7:], ("admin2:CN.02.0201", "湖景", "湖景"))  # a village reads as its city
        self.assertEqual(self.table[4][7:9], ("admin1:DE.01", "Upland"))  # no Chinese name: its state

    def test_the_file_round_trips(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "places.tsv.gz")
            export.write(path, [(*self.table[1][:9], "湖\t景")])
            with gzip.open(path, "rt", encoding="utf-8") as file:
                lines = file.read().splitlines()
        self.assertEqual(lines[0].split("\t"), list(export.HEADER))
        self.assertEqual(lines[1].split("\t")[-1], "湖 景")

    def test_the_same_table_is_the_same_bytes(self):
        with tempfile.TemporaryDirectory() as folder:
            files = []
            for name in ("a.tsv.gz", "b.tsv.gz"):
                path = os.path.join(folder, name)
                export.write(path, [self.table[1]])
                with open(path, "rb") as file:
                    files.append(file.read())
        self.assertEqual(files[0], files[1])
        self.assertEqual(files[0][4:8], bytes(4))  # no time in the header


if __name__ == "__main__":
    unittest.main()


FIXTURE = os.path.join(os.path.dirname(__file__), "..", "..", "internal", "photos", "places", "testdata")


class SharedFixtureTest(unittest.TestCase):
    """internal/photos/places reads the same table and queries (docs/development/testing.md#跨进程契约)."""

    def test_the_go_fixture_matches_the_offline_rules(self):
        with open(os.path.join(FIXTURE, "places.tsv"), encoding="utf-8") as file:
            lines = file.read().splitlines()
        self.assertEqual(lines[0].split("\t"), list(export.HEADER))
        rows = [line.split("\t") for line in lines[1:]]
        places = [signals.Place(int(r[0]), f"p{r[0]}", float(r[1]), float(r[2]), r[3], "", "", r[4], int(r[5]))
                  for r in rows]
        index = signals.PlaceIndex(places, roll_up=False)
        parent = {int(r[0]): int(r[6]) for r in rows if r[6]}
        with open(os.path.join(FIXTURE, "nearest.json"), encoding="utf-8") as file:
            fixture = json.load(file)
        for query in fixture["queries"]:
            place, km = index.nearest(query["lat"], query["lon"], fixture["radius_km"], query["country"] or None)
            got = None if place is None else parent.get(place.id, place.id)
            self.assertEqual(got, query["id"], query)
            if km is not None:
                self.assertAlmostEqual(km, query["km"], places=3)
