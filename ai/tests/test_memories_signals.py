"""Signals S1-S7 of the album-memories experiment (NumPy and Pillow, no datasets)."""

import contextlib
import io
import json
import os
import tempfile
import unittest
import zipfile
from datetime import datetime, timedelta
from unittest import mock

try:
    import numpy as np
    from PIL import Image
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import datasets, memories_data, memories_signals as signals
from eval.memories_types import Face, Photo


def encoded(array):
    out = io.BytesIO()
    Image.fromarray(np.asarray(array, dtype=np.uint8)).save(out, format="PNG")
    return out.getvalue()


def striped():
    """80 x 40, white with a black left quarter: the only edge lies between columns 19 and 20."""
    array = np.full((40, 80), 255)
    array[:, :20] = 0
    return encoded(array)


# The Laplacian is +255 and -255 in the two columns at the edge, 0 elsewhere; each lies in a tile 20 columns wide.
STRIPED = {"sharpness": 255 ** 2 * 2 / 80, "sharpness_tiles": 255 ** 2 * 19 / 400, "brightness": 191.25,
           "clipped_high": 0.75, "clipped_low": 0.25}


def unit(*values):
    vector = np.asarray(values, dtype=np.float32)
    return vector / np.linalg.norm(vector)


class PictureTest(unittest.TestCase):
    def test_laplacian_is_opencvs_with_reflect_101(self):
        # At the border the pixel one further in stands in: corner (0, 0) sees 4 and 2 twice each.
        found = signals.laplacian(np.array([[1, 2, 3], [4, 9, 6], [7, 8, 5]], dtype=np.float64))
        self.assertEqual(found.tolist(), [[8, 14, 4], [10, -16, 2], [-4, -2, 8]])

    def test_s1_measures_sharpness_and_exposure_at_the_size_asked_for(self):
        self.assertEqual({name: round(value, 6) for name, value in signals.s1(striped(), edge=80).items()}, STRIPED)
        self.assertEqual(signals.grey(striped(), edge=40).shape, (20, 40))
        self.assertEqual(signals.exposure(np.array([[250, 249], [5, 6]])),
                         {"brightness": 127.5, "clipped_high": 0.25, "clipped_low": 0.25})


def photo(key, seconds, vector, library="lib"):
    return Photo(key=key, library=library, taken_at=datetime(2024, 1, 1, 12) + timedelta(seconds=seconds),
                 vector=None if vector is None else unit(*vector))


class StackTest(unittest.TestCase):
    def test_bursts_link_within_the_window_and_one_library(self):
        def across(cosine):
            return (cosine, (1 - cosine ** 2) ** 0.5, 0)

        a, b = photo("a", 0, (1, 0, 0)), photo("b", 30, (1, 0, 0))
        for name, photos, expected in (
                ("30 seconds", [b, a], [["a", "b"]]), ("31 seconds", [a, photo("b", 31, (1, 0, 0))], []),
                ("cosine .971", [a, photo("b", 1, across(0.971))], [["a", "b"]]),
                ("cosine .969", [a, photo("b", 1, across(0.969))], []),
                ("another library", [a, photo("b", 1, (1, 0, 0), "other")], []),
                ("no vector", [a, photo("b", 1, None)], []),
                # a and c are neither near nor alike enough: b joins them.
                ("a chain", [a, photo("b", 20, (1, 0.2, 0)), photo("c", 40, (1, 0.45, 0))], [["a", "b", "c"]]),
                ("two stacks", [photo("d", 99, (0, 1, 0)), photo("c", 98, (0, 1, 0)), a, b], [["a", "b"], ["c", "d"]])):
            with self.subTest(name):
                self.assertEqual(signals.stacks(photos), expected)

    def test_pairs_to_judge_are_neighbours_in_one_library(self):
        photos = [photo("a", 0, (1, 0)), photo("b", 120, (3, 4)), photo("c", 241, (1, 0)),
                  photo("x", 1, (1, 0), "other"), photo("y", 2, None)]
        self.assertEqual([(a, b, round(cosine, 4)) for a, b, cosine in signals.neighbour_pairs(photos)],
                         [("a", "b", 0.6)])


class RulesTest(unittest.TestCase):
    def test_screenshots_and_the_documents_worth_remembering(self):
        when = datetime(2024, 1, 1)
        for name, kind, taken, size, expected in (
                ("Screenshot_2024.jpg", "image/jpeg", when, (0, 0), True), ("屏幕截图 1.jpg", None, when, (0, 0), True),
                # A phone's camera never saves PNG, and an iPhone's screenshot has a capture time.
                ("IMG_5889.png", "image/png", when, (1179, 2556), True),
                ("teamlib:P1/IMG_2.PNG", None, when, (0, 0), True),
                ("camroll:u/1", "image/png", when, (0, 0), True), ("a.png", "image/jpeg", when, (0, 0), False),
                ("a.jpg", "image/jpeg", None, (1080, 2160), True), ("a.jpg", "image/jpeg", None, (1080, 2159), False),
                ("a.jpg", "image/jpeg", when, (1080, 2400), False)):
            with self.subTest(name=name, kind=kind, taken=taken, size=size):
                self.assertIs(signals.screenshot(name, kind, taken, *size), expected)
        found = signals.document_queries()
        self.assertLessEqual({"身份证", "截图"}, set(found))
        self.assertFalse(signals.KEPT_FROM_ROUTE & set(found))

    def test_closed_eyes_over_the_faces_that_count(self):
        faces = [Face(box=(0, 0, 64, 80), blink=0.5), Face(box=(0, 0, 80, 80), blink=0.49),  # these two
                 Face(box=(0, 0, 63, 80), blink=0.9), Face(box=(0, 0, 90, 90), blink=None),
                 Face(box=(0, 0, 90, 90), blink=0.9, kind="cat")]
        self.assertEqual(signals.s4(faces), {"countable_faces": 2, "closed_share": 0.5, "any_closed": 1.0})
        self.assertEqual(signals.s4(faces[2:]), {"countable_faces": 0, "closed_share": None, "any_closed": None})

    def test_vector_scores_are_best_matches(self):
        matrices = {"document": np.stack([unit(1, 0, 0), unit(3, 4, 0)]),
                    "aesthetic_positive": np.stack([unit(0, 1, 0)]),
                    "aesthetic_negative": np.stack([unit(0, 3, 4)]), "nudity": np.stack([unit(0, 0, 1)]),
                    "injury": np.stack([unit(4, 3, 0)])}
        found = signals.vector_signals(unit(0, 1, 0), matrices)
        self.assertEqual({name: round(value, 4) for name, value in found.items()},
                         {"document": 0.8, "aesthetic": 0.4, "nudity": 0, "injury": 0.6})
        self.assertEqual(set(signals.vector_signals(None, matrices).values()), {None})
        vectors = {text: unit(1, n) for n, text in enumerate(signals.NUDITY)}
        self.assertEqual(signals.query_matrix("nudity", vectors).tolist(),
                         [vectors[text].tolist() for text in signals.NUDITY])
        with self.assertRaises(KeyError):
            signals.query_matrix("nudity", dict.fromkeys(signals.NUDITY[1:], unit(1, 0)))


class PlaceTest(unittest.TestCase):
    def test_nearest_place(self):
        def place(number, lat, lon, name="", country="CN", admin1="23", feature="", population=0):
            return signals.Place(number, name, lat, lon, country, admin1, "", feature, population)

        town, edge, east = place(1, 20.22222, 140.45806), place(2, 20.99, 140.99), place(3, 0.0, -179.9)
        berlin = place(10, 52.52437, 13.41053, "Berlin", "DE", "16", "PPLC", 3426354)
        potsdam = place(11, 52.39886, 13.06566, "Potsdam", "DE", "11", "PPLA", 140000)
        mitte = place(12, 52.52003, 13.40489, "Mitte", "DE", "16", "PPLX", 0)
        babelsberg = place(13, 52.3913, 13.093, "Babelsberg", "DE", "11", "PPLX", 0)
        lonely = place(14, 10.0, 10.0, "Lonely Quarter", "XX", "01", "PPLX", 500)
        paris = place(20, 48.85341, 2.3488, "Paris", "FR", "11", "PPLC", 2138551)
        louvre = place(21, 48.86, 2.34, "Paris 01 Louvre", "FR", "11", "PPL", 15114)
        texas = place(22, 33.66, -95.55, "Paris Texas", "US", "TX", "PPL", 25000)
        index = signals.PlaceIndex([town, edge, east, berlin, potsdam, mitte, babelsberg, lonely, paris, louvre, texas])
        for name, at, expected, km in (
                ("in the cell", (20.23, 140.47), town, 1.52), ("in the next cell", (21.01, 141.01), edge, 3.04),
                ("across the date line", (0.0, 179.9), east, 22.24), ("49 km away", (0.0, -179.46), east, 48.93),
                ("51 km away", (0.0, -179.44), None, None),
                # A section answers as the largest city near by in its state, with the way to the section.
                ("a section", (52.5201, 13.4049), berlin, 0.01),
                ("near a larger city of another state", (52.3914, 13.093), potsdam, 0.01),
                ("no city near", (10.0, 10.0), lonely, 0.0), ("named after its city", (48.86, 2.34), paris, 0.0),
                ("named after a far city", (33.66, -95.55), texas, 0.0)):
            with self.subTest(name):
                found, distance = index.nearest(*at)
                self.assertEqual((found, None if km is None else round(distance, 2)), (expected, km))
        self.assertEqual(signals.PlaceIndex([berlin, mitte], roll_up=False).nearest(52.5201, 13.4049)[0], mitte)
        self.assertEqual(index.nearest(52.4192, 13.1554, country="FR"), (None, None))
        self.assertEqual({at: signals.s5(index, *at)["place"] for at in ((20.23, 140.47), (0.0, 0.0), (None, None))},
                         {(20.23, 140.47): 1, (0.0, 0.0): None, (None, None): None})


CITY = ("9990001\tQingshi\tQingshi\t\t20.22222\t140.45806\tP\tPPLA\tCN\t\t23\t2301\t\t\t2400000\t\t10\tAsia/Shanghai\t"
        "2023-01-01\n")
# GeoNames files this parish of Macao under a prefecture of its neighbour.
PARISH = "13527318\tParish\tParish\t\t20.18851\t140.53488\tP\tPPLA2\tCN\t\t30\t9901\t\t\t0\n"
NAME = "1\t9990001\tzh\t青石市\t\t\t\t\t\t\n2\t9990001\tzh\t青石\t1\t\t\t\t\t\n"


def geonames(folder, cities=CITY, names=NAME):
    """GeoNames' files as it publishes them: a .zip that holds the .txt of the same name."""
    os.makedirs(folder, exist_ok=True)
    for name, text in (("cities1000", cities), ("alternateNamesV2", names)):
        with zipfile.ZipFile(os.path.join(folder, name + ".zip"), "w") as archive:
            archive.writestr(name + ".txt", text)
    for name, text in (("admin1CodesASCII", "CN.23\tQingshi\tQingshi\t9990003\n"), ("admin2Codes", "")):
        with open(os.path.join(folder, name + ".txt"), "w", encoding="utf-8") as file:
            file.write(text)
    return folder


class GeonamesTest(unittest.TestCase):
    def names(self, *rows, ids=None):
        with tempfile.TemporaryDirectory() as base:
            path = os.path.join(base, "alternateNamesV2.txt")
            with open(path, "w", encoding="utf-8") as file:
                file.writelines("\t".join((str(n), *row, "", "")) + "\n" for n, row in enumerate(rows))
            return signals.load_chinese_names(path, ids)

    def test_loads_places_and_corrects_the_ones_filed_in_the_wrong_country(self):
        with tempfile.TemporaryDirectory() as base:
            places = signals.load_places(os.path.join(geonames(base, CITY + PARISH), "cities1000.zip"))
        self.assertEqual(places, [signals.Place(9990001, "Qingshi", 20.22222, 140.45806, "CN", "23", "2301", "PPLA",
                                                2400000),
                                  signals.Place(13527318, "Parish", 20.18851, 140.53488, "MO", "", "", "PPLA2", 0)])

    def test_the_chinese_name_a_reader_knows(self):
        # Place, language, name, then preferred, short, colloquial and historic. Simplified tags beat plain zh (often
        # traditional in GeoNames), which beats traditional tags even when those are marked preferred.
        rows = [("1", "zh", "青石市", "", "", "", ""), ("1", "zh", "青石", "1", "", "", ""),
                ("1", "en", "Qingshi", "1", "", "", ""),
                ("1", "zh-CN", "青", "1", "", "1", ""), ("1", "zh-CN", "古青", "1", "", "", "1"),
                ("2", "zh", "法蘭克福", "1", "", "", ""), ("2", "zh-CN", "法兰克福", "", "", "", ""),
                ("3", "zh-TW", "臺北", "1", "", "", ""), ("3", "zh", "台北", "", "", "", "")]
        self.assertEqual(self.names(*rows), {1: "青石", 2: "法兰克福", 3: "台北"})
        self.assertEqual(self.names(*rows, ids={3}), {3: "台北"})

    def test_traditional_only_names_become_simplified(self):
        try:
            import opencc  # noqa: F401
        except ImportError:
            self.skipTest("OpenCC is not installed")
        self.assertEqual(self.names(("1", "zh", "紐約市", "", "", "", ""), ("2", "zh", "西雅圖", "", "", "", "")),
                         {1: "纽约市", 2: "西雅图"})


class TableTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.base = folder.name

    def write(self, path, data):
        path = os.path.join(self.base, path)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as file:
            file.write(data if isinstance(data, bytes) else data.encode())

    def run_set(self, name, vectors):
        """The command's table as the later stages read it, floats rounded, and its stacks."""
        self.write(f"cache/m-e512/{name}.npz", b"")
        model, out = os.path.join(self.base, "cache", "m-e512"), os.path.join(self.base, "out", f"{name}-signals.csv")
        memories_data.save_npz(os.path.join(model, f"{name}.npz"), vectors)
        memories_data.save_npz(os.path.join(model, "queries.npz"),
                               {text: unit(0, 1, 0) for group in signals.queries().values() for text in group})
        command = ["signals", "--set", name, "--model-dir", model, "--geonames",
                   geonames(os.path.join(self.base, "geonames")), "--out", out]
        with (mock.patch.object(datasets, "ROOT", self.base), mock.patch("sys.argv", command),
              contextlib.redirect_stdout(io.StringIO())):
            signals.main()
        table = {key: {field: round(value, 4) if isinstance(value, float) else value for field, value in row.items()}
                 for key, row in signals.read_table(out).items()}
        with open(os.path.join(self.base, "out", f"{name}-stacks.json"), encoding="utf-8") as file:
            return table, json.load(file)

    EMPTY = {**dict.fromkeys(signals.TABLE_FIELDS[1:]),  # noqa: RUF012  a fixture no test changes
             **dict.fromkeys(("library", "taken_at", "place_name", "country", "admin1", "place_display", "media_type"),
                             "")}
    PLACED = {"lat": 20.23, "lon": 140.47, "place": 9990001.0, "place_name": "青石", "country": "CN", "admin1": "23",  # noqa: RUF012
              "place_km": 1.5167}

    def scores(self, cosine):
        return {"document": cosine, "nudity": cosine, "injury": cosine, "aesthetic": 0.0}

    def test_camroll_from_archives_vectors_and_locations(self):
        user = f"{memories_data.CAMROLL}/1_N01"
        self.write(f"{user}/metadata.csv",
                   "image,datetaken\n10.jpg,2010-01-01 10:00:00.0\n11.png,2010-01-01 10:00:03.0\n")
        self.write(f"{memories_data.CAMROLL}/geo.csv",
                   "photoid,uid,latitude,longitude,accuracy\n10,1@N01,20.23,140.47,16\n11,1@N01,,,\n")
        with zipfile.ZipFile(os.path.join(self.base, user, "images.zip"), "w") as archive:
            for name in ("10", "11"):
                archive.writestr(f"images/{name}.jpg", striped())
        table, stacks = self.run_set("camroll",
                                     {"camroll:1_N01/10": unit(1, 0, 0), "camroll:1_N01/11": unit(1, 0.01, 0)})
        seen = {**self.EMPTY, **STRIPED, "library": "1_N01", "stack": 0.0}
        self.assertEqual(table, {
            "camroll:1_N01/10": {**seen, **self.PLACED, **self.scores(0.0), "taken_at": "2010-01-01 10:00:00",
                                 "media_type": "image/jpeg"},
            "camroll:1_N01/11": {**seen, **self.scores(0.01), "taken_at": "2010-01-01 10:00:03",
                                 "media_type": "image/png"}})
        self.assertEqual(stacks, [["camroll:1_N01/10", "camroll:1_N01/11"]])

    def test_photobench_from_its_metadata_and_the_originals_extracted_so_far(self):
        nowhere = {"latitude": None, "longitude": None}
        self.write("photobench/meta/protected/album1/images/metadata/metadata.json", json.dumps({
            "a.jpg": {"latitude": 20.23, "longitude": 140.47, "time": "2020-04-09T10:00:00"},
            "b.jpg": {**nowhere, "time": "2020-04-09T10:00:05"}, "c.jpg": {**nowhere, "time": ""}}))
        for name in ("a.jpg", "b.jpg"):
            self.write(f"photobench/raw/album1/{name}", striped())
        table, stacks = self.run_set("photobench",
                                     {"photobench:album1/a.jpg": unit(1, 0, 0),
                                      "photobench:album1/b.jpg": unit(1, 0.01, 0)})
        library = {**self.EMPTY, "library": "album1"}
        seen = {**library, **STRIPED, "stack": 0.0}
        # place_display is the name memories_trips gives the place, place_name S5's own.
        self.assertEqual(table, {
            "photobench:album1/a.jpg": {**seen, **self.PLACED, **self.scores(0.0), "taken_at": "2020-04-09 10:00:00",
                                        "place_display": "青石"},
            "photobench:album1/b.jpg": {**seen, **self.scores(0.01), "taken_at": "2020-04-09 10:00:05"},
            "photobench:album1/c.jpg": library})
        self.assertEqual(stacks, [["photobench:album1/a.jpg", "photobench:album1/b.jpg"]])

    def test_a_picture_that_cannot_be_read_keeps_its_row_and_the_run_goes_on(self):
        files = {"a": b"not a picture", "b": striped()[:60], "d": striped()}

        def image(photo):
            if photo.key == "c":
                raise PermissionError("locked")
            return files[photo.key]

        with contextlib.redirect_stdout(io.StringIO()) as out:
            rows, _stacks = signals.signal_table([photo(key, 0, None) for key in "abcd"], image,
                                                 lambda _photo: (None, None))
        self.assertEqual({key: "sharpness" in row for key, row in rows.items()},
                         {"a": False, "b": False, "c": False, "d": True})
        self.assertIn("3 pictures could not be read", out.getvalue())


if __name__ == "__main__":
    unittest.main()
