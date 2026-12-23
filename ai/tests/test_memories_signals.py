"""Signals S1-S7 of the album-memories experiment (NumPy and Pillow, no datasets)."""

import contextlib
import io
import os
import tempfile
import unittest
from datetime import datetime, timedelta

try:
    import numpy as np
    from PIL import Image, ImageFilter
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_signals as signals
from eval.memories_types import Face, Photo


def encoded(array):
    out = io.BytesIO()
    Image.fromarray(np.clip(array, 0, 255).astype(np.uint8)).save(out, format="PNG")
    return out.getvalue()


def unit(*values):
    vector = np.asarray(values, dtype=np.float64)
    return vector / np.linalg.norm(vector)


class SharpnessTest(unittest.TestCase):
    def test_laplacian_is_opencvs_with_reflect_101(self):
        image = np.array([[1, 2, 3], [4, 9, 6], [7, 8, 5]], dtype=np.float64)
        # Centre: 2 + 8 + 4 + 6 - 4*9. Corner (0,0) with BORDER_REFLECT_101: the
        # neighbours outside are image[1,0] above and image[0,1] to the left.
        response = signals.laplacian(image)
        self.assertEqual(response[1, 1], 2 + 8 + 4 + 6 - 36)
        self.assertEqual(response[0, 0], 4 + 4 + 2 + 2 - 4)

    def test_blur_lowers_sharpness_and_a_sharp_tile_survives_a_soft_background(self):
        rng = np.random.default_rng(1)
        texture = rng.uniform(0, 255, (128, 128))
        sharp = Image.fromarray(texture.astype(np.uint8))
        soft = np.asarray(sharp.filter(ImageFilter.GaussianBlur(4)), dtype=np.float64)
        self.assertGreater(signals.sharpness(texture), 10 * signals.sharpness(soft))
        portrait = soft.copy()
        portrait[:32, :32] = texture[:32, :32]  # one sharp tile: the subject
        self.assertLess(signals.sharpness(portrait), signals.sharpness(texture))
        self.assertAlmostEqual(signals.tile_sharpness(portrait) / signals.sharpness(texture[:32, :32]), 1, delta=0.35)

    def test_face_sharpness_only_counts_faces_wide_enough(self):
        image = np.zeros((200, 200))
        image[50:150, 50:150] = np.indices((100, 100)).sum(axis=0) % 2 * 255
        big = Face(box=(50, 50, 100, 100))
        small = Face(box=(0, 0, 20, 20))
        self.assertGreater(signals.face_sharpness(image, [big, small]), 0)
        self.assertIsNone(signals.face_sharpness(image, [small]))

    def test_s1_scales_to_the_edge_and_measures_exposure(self):
        array = np.full((40, 80), 255.0)
        array[:, :20] = 0
        exact = signals.s1(encoded(array), edge=80)  # not scaled
        self.assertEqual((exact["clipped_high"], exact["clipped_low"]), (0.75, 0.25))
        self.assertEqual(signals.grey(encoded(array), edge=40).shape, (20, 40))
        values = signals.s1(encoded(array), edge=40)  # Lanczos rings at the edge between black and white
        self.assertAlmostEqual(values["clipped_high"], 0.75, delta=0.05)
        self.assertAlmostEqual(values["clipped_low"], 0.25, delta=0.05)
        self.assertIsNone(values["sharpness_face"])
        self.assertEqual(signals.s1_version(1600), "s1/v1@1600")


def photo(key, seconds, vector, library="lib"):
    return Photo(key=key, library=library, taken_at=datetime(2024, 1, 1, 12) + timedelta(seconds=seconds),
                 vector=None if vector is None else unit(*vector))


class StackTest(unittest.TestCase):
    def setUp(self):
        self.photos = [
            photo("a", 0, (1, 0, 0)), photo("b", 2, (1, 0.1, 0)), photo("c", 4, (1, 0.15, 0)),  # a burst
            photo("d", 30, (1, 0.1, 0)),  # same scene, too late
            photo("e", 31, (0, 1, 0)),  # different scene, close in time
            photo("f", 1, (1, 0.05, 0), library="other"),  # another library
            photo("g", 3, None),  # no vector
        ]

    def test_bursts_link_within_the_window_and_one_library(self):
        self.assertEqual(signals.stacks(self.photos, timedelta(seconds=10), 0.95), [["a", "b", "c"]])

    def test_chains_join_through_a_middle_photo(self):
        # a~b and b~c pass, a~c alone would not: one stack all the same.
        chain = [photo("a", 0, (1, 0, 0)), photo("b", 2, (1, 0.35, 0)), photo("c", 4, (1, 0.75, 0))]
        self.assertEqual(signals.stacks(chain, timedelta(seconds=10), 0.94), [["a", "b", "c"]])

    def test_keep_prefers_the_signal_then_the_earliest(self):
        members = [photo("a", 0, (1, 0, 0)), photo("b", 1, (1, 0, 0)), photo("c", 2, (1, 0, 0))]
        members[1].signals["sharpness_tiles"] = 5.0
        self.assertEqual(signals.keep(members).key, "b")
        self.assertEqual(signals.keep(members[::2]).key, "a")

    def test_neighbour_pairs_and_stable_sampling(self):
        pairs = signals.neighbour_pairs(self.photos, timedelta(seconds=5))
        self.assertEqual([(a, b) for a, b, _ in pairs], [("a", "b"), ("b", "c"), ("d", "e")])
        self.assertEqual(signals.sample_pairs(pairs, 1), signals.sample_pairs(list(reversed(pairs)), 1))


class DocumentsTest(unittest.TestCase):
    def test_document_queries_leave_out_what_is_worth_remembering(self):
        found = signals.document_queries()
        self.assertIn("身份证", found)
        self.assertIn("截图", found)
        self.assertFalse(signals.KEPT_FROM_ROUTE & set(found))

    def test_screenshot_rule(self):
        when = datetime(2024, 1, 1)
        self.assertTrue(signals.screenshot("Screenshot_2024.png", "image/png", when, 1080, 2400))
        self.assertTrue(signals.screenshot("IMG_1.PNG", "image/png", None, 800, 600))
        self.assertTrue(signals.screenshot("a.jpg", "image/jpeg", None, 1080, 2400))
        self.assertFalse(signals.screenshot("a.jpg", "image/jpeg", when, 1080, 2400))
        self.assertFalse(signals.screenshot("a.jpg", "image/jpeg", None, 3000, 4000))
        # An iPhone screenshot has a capture time; a PNG is one all the same.
        self.assertTrue(signals.screenshot("IMG_5889.png", "image/png", when, 1179, 2556))
        self.assertTrue(signals.screenshot("teamlib:P1/IMG_2.PNG"))  # the type from the name alone
        self.assertFalse(signals.screenshot("teamlib:P1/IMG_3.jpeg", taken_at=when))

    def test_reason_order(self):
        self.assertEqual(signals.s3_reason(0.9, 0.7, "invoice", True), "ocr:invoice")
        self.assertEqual(signals.s3_reason(0.9, 0.7, "plain", True), "document")
        self.assertEqual(signals.s3_reason(0.5, 0.7, None, True), "screenshot")
        self.assertIsNone(signals.s3_reason(None, 0.7, "plain", False))


class EyesTest(unittest.TestCase):
    def test_closed_share_over_countable_faces(self):
        faces = [Face(box=(0, 0, 80, 80), blink=0.8), Face(box=(0, 0, 80, 80), blink=0.1),
                 Face(box=(0, 0, 30, 30), blink=0.9), Face(box=(0, 0, 90, 90), blink=None),
                 Face(box=(0, 0, 90, 90), blink=0.9, kind="cat")]
        self.assertEqual(signals.s4(faces), {"countable_faces": 2, "closed_share": 0.5, "any_closed": 1.0})
        self.assertEqual(signals.s4(faces[2:]), {"countable_faces": 0, "closed_share": None, "any_closed": None})


class PlaceTest(unittest.TestCase):
    def setUp(self):
        self.places = [signals.Place(9990001, "Qingshi", 20.22222, 140.45806, "CN", "23", ""),
                       signals.Place(9990002, "Bailu", 19.29365, 139.16142, "CN", "02", ""),
                       signals.Place(1, "Edge", 20.99, 140.99, "CN", "23", "")]

    def test_nearest_within_the_limit_across_cells(self):
        index = signals.PlaceIndex(self.places)
        place, km = index.nearest(20.23, 140.47)
        self.assertEqual(place.name, "Qingshi")
        self.assertLess(km, 2)
        place, _km = index.nearest(21.01, 141.01)  # the next cell over
        self.assertEqual(place.name, "Edge")
        self.assertEqual(index.nearest(0.0, 0.0), (None, None))
        self.assertIsNone(signals.s5(index, None, None)["place"])
        self.assertEqual(signals.s5(index, 19.3, 139.2)["place"], 9990002)

    def test_sections_of_a_city_answer_as_the_city(self):
        berlin = signals.Place(2950159, "Berlin", 52.52437, 13.41053, "DE", "16", "", "PPLC", 3426354)
        potsdam = signals.Place(2852458, "Potsdam", 52.39886, 13.06566, "DE", "11", "", "PPLA", 140000)
        mitte = signals.Place(2870912, "Mitte", 52.52003, 13.40489, "DE", "16", "", "PPLX", 0)
        # Close to Potsdam, but in the other state: it rolls up to Berlin, not Potsdam.
        wannsee = signals.Place(2814128, "Wannsee", 52.41915, 13.15531, "DE", "16", "", "PPLX", 0)
        lonely = signals.Place(9, "Lonely Quarter", 10.0, 10.0, "XX", "01", "", "PPLX", 500)
        index = signals.PlaceIndex([berlin, potsdam, mitte, wannsee, lonely])
        place, km = index.nearest(52.5201, 13.4049)
        self.assertEqual(place, berlin)
        self.assertLess(km, 0.1)  # the distance is to Mitte, the point found
        self.assertEqual(index.nearest(52.4192, 13.1554)[0], berlin)
        self.assertEqual(index.nearest(10.0, 10.0)[0], lonely)  # nothing larger near: itself
        self.assertEqual(signals.PlaceIndex([berlin, mitte], roll_up=False).nearest(52.5201, 13.4049)[0], mitte)

    def test_nearest_place_across_the_date_line(self):
        east = signals.Place(1, "East Point", 0.0, -179.9, "XX", "01", "", "PPL", 100)
        place, km = signals.PlaceIndex([east]).nearest(0.0, 179.9)
        self.assertEqual(place, east)
        self.assertAlmostEqual(km, 22.24, places=1)

    def test_arrondissements_named_after_their_city_roll_up(self):
        paris = signals.Place(2988507, "Paris", 48.85341, 2.3488, "FR", "11", "75", "PPLC", 2138551)
        louvre = signals.Place(6269531, "Paris 01 Louvre", 48.86, 2.34, "FR", "11", "75", "PPL", 15114)
        # Named like a city but far from it, or the city too small: kept.
        texas = signals.Place(4717560, "Paris Texas", 33.66, -95.55, "US", "TX", "", "PPL", 25000)
        index = signals.PlaceIndex([paris, louvre, texas])
        self.assertEqual(index.nearest(48.86, 2.34)[0], paris)
        self.assertEqual(index.nearest(33.66, -95.55)[0], texas)

    def test_haversine_between_two_made_up_cities(self):
        km = signals.haversine_km(20.22222, 140.45806, 19.29365, 139.16142)
        self.assertAlmostEqual(km, 170, delta=5)

    def test_loads_geonames_files(self):
        directory = tempfile.mkdtemp()
        cities = os.path.join(directory, "cities1000.txt")
        with open(cities, "w", encoding="utf-8") as file:
            file.write("9990001\tQingshi\tQingshi\t\t20.22222\t140.45806\tP\tPPLA\tCN\t\t23\t\t\t\t2400000\t\t10\tAsia/Shanghai\t2023-01-01\n")
        alternates = os.path.join(directory, "alternateNamesV2.txt")
        with open(alternates, "w", encoding="utf-8") as file:
            file.write("1\t9990001\tzh\t青石市\t\t\t\t\t\t\n2\t9990001\tzh\t青石\t1\t\t\t\t\t\n"
                       "3\t9990001\tzh\t青\t\t\t1\t\t\t\n4\t9990001\ten\tQingshi\t1\t\t\t\t\t\n")
        (place,) = signals.load_places(cities)
        self.assertEqual((place.id, place.country, place.admin1), (9990001, "CN", "23"))
        self.assertEqual(signals.load_chinese_names(alternates), {9990001: "青石"})
        # GeoNames publishes them zipped, the .txt of the same name inside.
        import zipfile
        for name in (cities, alternates):
            with zipfile.ZipFile(name[:-4] + ".zip", "w") as archive:
                archive.write(name, os.path.basename(name))
        self.assertEqual(signals.load_places(cities[:-4] + ".zip"), [place])
        self.assertEqual(signals.load_chinese_names(alternates[:-4] + ".zip"), {9990001: "青石"})

    def test_corrects_places_filed_in_the_wrong_country(self):
        # A Macao entry GeoNames files under a Guangdong prefecture loads as Macao,
        # without the CN codes; other places keep theirs.
        directory = tempfile.mkdtemp()
        cities = os.path.join(directory, "cities1000.txt")
        with open(cities, "w", encoding="utf-8") as file:
            file.write("13527318\tParish\tParish\t\t20.18851\t140.53488\tP\tPPLA2\tCN\t\t30\t9901\t\t\t0\n"
                       "9990001\tQingshi\tQingshi\t\t20.22222\t140.45806\tP\tPPLA\tCN\t\t23\t2301\t\t\t0\n")
        fixed, kept = signals.load_places(cities)
        self.assertEqual((fixed.country, fixed.admin1, fixed.admin2), ("MO", "", ""))
        self.assertEqual((kept.country, kept.admin1, kept.admin2), ("CN", "23", "2301"))

    def test_simplified_names_come_first(self):
        # Simplified tags beat plain zh (often traditional in GeoNames), which beats
        # traditional tags even when those are marked preferred.
        alternates = os.path.join(tempfile.mkdtemp(), "alternateNamesV2.txt")
        with open(alternates, "w", encoding="utf-8") as file:
            file.write("1\t2925533\tzh\t法蘭克福\t\t\t\t\t\t\n2\t2925533\tzh-TW\t法蘭克福\t1\t\t\t\t\t\n"
                       "3\t2925533\tzh-CN\t法兰克福\t\t\t\t\t\t\n4\t1668341\tzh-TW\t臺北\t1\t\t\t\t\t\n"
                       "5\t1668341\tzh\t台北\t\t\t\t\t\t\n")
        self.assertEqual(signals.load_chinese_names(alternates), {2925533: "法兰克福", 1668341: "台北"})
        self.assertEqual(signals.load_chinese_names(alternates, {1668341}), {1668341: "台北"})

    def test_traditional_only_names_become_simplified(self):
        try:
            import opencc  # noqa: F401
        except ImportError:
            self.skipTest("OpenCC is not installed")
        alternates = os.path.join(tempfile.mkdtemp(), "alternateNamesV2.txt")
        with open(alternates, "w", encoding="utf-8") as file:
            file.write("1\t5128581\tzh\t紐約市\t\t\t\t\t\t\n2\t5809844\tzh\t西雅圖\t\t\t\t\t\t\n")
        self.assertEqual(signals.load_chinese_names(alternates), {5128581: "纽约市", 5809844: "西雅图"})


class VectorSignalsTest(unittest.TestCase):
    def test_scores_are_best_matches(self):
        matrices = {"document": np.stack([unit(1, 0, 0)]), "aesthetic_positive": np.stack([unit(0, 1, 0)]),
                    "aesthetic_negative": np.stack([unit(0, 0, 1)]), "nudity": np.stack([unit(0, 0, 1)]),
                    "injury": np.stack([unit(1, 1, 0)])}
        values = signals.vector_signals(unit(0, 1, 0), matrices)
        self.assertAlmostEqual(values["document"], 0.0)
        self.assertAlmostEqual(values["aesthetic"], 1.0)
        self.assertAlmostEqual(values["injury"], 1 / np.sqrt(2))
        self.assertIsNone(signals.vector_signals(None, matrices)["document"])

    def test_query_matrix_needs_every_phrase(self):
        with self.assertRaises(KeyError):
            signals.query_matrix("nudity", {})
        vectors = {text: unit(1, 0) for text in signals.QUERIES["nudity"]}
        self.assertEqual(signals.query_matrix("nudity", vectors).shape, (len(signals.NUDITY), 2))


class SignalTableTest(unittest.TestCase):
    def test_a_picture_that_cannot_be_read_keeps_its_row_and_the_run_goes_on(self):
        start = datetime(2024, 5, 1, 9, 0)
        photos = [Photo(key=k, library="L", taken_at=start + timedelta(hours=i)) for i, k in enumerate("abcd")]
        good = encoded(np.random.default_rng(0).uniform(0, 255, (60, 80)))
        files = {"a": b"not a picture", "b": good[: len(good) // 2], "d": good}

        def image(photo):
            if photo.key == "c":
                raise PermissionError("locked")
            return files[photo.key]

        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rows, _found = signals.signal_table(photos, image, lambda _photo: (None, None))
        self.assertEqual(sorted(rows), ["a", "b", "c", "d"])
        self.assertEqual([k for k, row in rows.items() if "sharpness" in row], ["d"])
        self.assertIn("3 pictures could not be read", out.getvalue())


class CamrollTableTest(unittest.TestCase):
    def test_table_from_files_vectors_and_locations(self):
        import zipfile

        from eval import memories_data
        base = tempfile.mkdtemp()
        user = os.path.join(base, memories_data.CAMROLL, "1_N01")
        os.makedirs(user)
        with open(os.path.join(user, "metadata.csv"), "w", encoding="utf-8") as file:
            file.write("image,datetaken\n10.jpg,2010-01-01 10:00:00.0\n11.png,2010-01-01 10:00:03.0\n")
        rng = np.random.default_rng(3)
        with zipfile.ZipFile(os.path.join(user, "images.zip"), "w") as archive:
            for name in ("10", "11"):
                archive.writestr(f"images/{name}.jpg", encoded(rng.uniform(0, 255, (60, 80))))
        with open(os.path.join(base, memories_data.CAMROLL, "geo.csv"), "w", encoding="utf-8") as file:
            file.write("photoid,uid,latitude,longitude,accuracy\n10,1@N01,20.23,140.47,16\n11,1@N01,,,\n")
        model = os.path.join(base, "cache", "m-e512")
        os.makedirs(model)
        memories_data.save_npz(os.path.join(model, "camroll.npz"), {"camroll:1_N01/10": unit(1, 0, 0).astype(np.float32),
                                                                   "camroll:1_N01/11": unit(1, 0.01, 0).astype(np.float32)})
        memories_data.save_npz(os.path.join(model, "queries.npz"),
                               {text: unit(0, 1, 0).astype(np.float32) for group in signals.QUERIES.values() for text in group})
        geonames = os.path.join(base, "geonames")
        os.makedirs(geonames)
        city = "\t".join(["9990001", "Qingshi", "Qingshi", "", "20.22222", "140.45806", "P", "PPLA", "CN", "", "23", "",
                          "", "", "1", "", "10", "Asia/Shanghai", "2023-01-01"]) + "\n"
        alternate = "\t".join(["2", "9990001", "zh", "青石", "1", "", "", "", "", ""]) + "\n"
        for name, line in (("cities1000", city), ("alternateNamesV2", alternate)):
            with zipfile.ZipFile(os.path.join(geonames, name + ".zip"), "w") as archive:
                archive.writestr(name + ".txt", line)
        rows, found = signals.camroll_table(base, model, geonames)
        first, second = rows["camroll:1_N01/10"], rows["camroll:1_N01/11"]
        self.assertEqual((first["place"], first["place_name"], first["country"]), (9990001, "青石", "CN"))
        self.assertIsNone(second["place"])
        self.assertGreater(first["sharpness"], 0)
        self.assertAlmostEqual(first["document"], 0.0, places=5)
        self.assertEqual(found, [["camroll:1_N01/10", "camroll:1_N01/11"]])
        path = os.path.join(base, "out", "camroll-signals.csv")
        signals.write_table(path, rows)
        table = signals.read_table(path)
        self.assertEqual(table["camroll:1_N01/10"]["stack"], 0.0)
        self.assertIsNone(table["camroll:1_N01/11"]["lat"])
        self.assertEqual(table["camroll:1_N01/10"]["place_name"], "青石")
        self.assertEqual([table[f"camroll:1_N01/{n}"]["media_type"] for n in (10, 11)], ["image/jpeg", "image/png"])

    def test_read_table_keeps_place_display_as_text(self):
        # B's tables (eval-b bc04e902) carry place_display, the name a reader knows.
        with tempfile.TemporaryDirectory() as base:
            path = os.path.join(base, "photobench-signals.csv")
            with open(path, "w", encoding="utf-8", newline="") as file:
                file.write("key,sharpness,place_name,place_display\n"
                           "photobench:album1/a.jpg,0.5,Dongxing,防城港\n"
                           "photobench:album1/b.jpg,,,\n")
            table = signals.read_table(path)
        self.assertEqual(table["photobench:album1/a.jpg"]["place_display"], "防城港")
        self.assertEqual(table["photobench:album1/a.jpg"]["sharpness"], 0.5)
        self.assertEqual(table["photobench:album1/b.jpg"]["place_display"], "")

    def test_photobench_table_from_metadata_and_extracted_originals(self):
        import json
        import zipfile

        from eval import memories_data
        base = tempfile.mkdtemp()
        meta = os.path.join(base, "photobench", "meta", "protected", "album1", "images", "metadata")
        os.makedirs(meta)
        with open(os.path.join(meta, "metadata.json"), "w", encoding="utf-8") as file:
            json.dump({"a.jpg": {"latitude": 20.23, "longitude": 140.47, "time": "2020-04-09T10:00:00"},
                       "b.jpg": {"latitude": None, "longitude": None, "time": "2020-04-09T10:00:05"},
                       "c.jpg": {"latitude": None, "longitude": None, "time": ""}}, file)
        raw = os.path.join(base, "photobench", "raw", "album1")
        os.makedirs(raw)
        rng = np.random.default_rng(4)
        for name in ("a.jpg", "b.jpg"):  # c.jpg is not extracted yet
            with open(os.path.join(raw, name), "wb") as file:
                file.write(encoded(rng.uniform(0, 255, (300, 400))))
        model = os.path.join(base, "cache", "m-e512")
        os.makedirs(model)
        memories_data.save_npz(os.path.join(model, "photobench.npz"),
                               {"photobench:album1/a.jpg": unit(1, 0, 0).astype(np.float32),
                                "photobench:album1/b.jpg": unit(1, 0.01, 0).astype(np.float32)})
        memories_data.save_npz(os.path.join(model, "queries.npz"),
                               {text: unit(0, 1, 0).astype(np.float32) for group in signals.QUERIES.values() for text in group})
        geonames = os.path.join(base, "geonames")
        os.makedirs(geonames)
        city = "\t".join(["9990001", "Qingshi", "Qingshi", "", "20.22222", "140.45806", "P", "PPLA", "CN", "", "23", "",
                          "", "", "1", "", "10", "Asia/Shanghai", "2023-01-01"]) + "\n"
        alternate = "\t".join(["2", "9990001", "zh", "青石", "1", "", "", "", "", ""]) + "\n"
        for name, line in (("cities1000", city), ("alternateNamesV2", alternate)):
            with zipfile.ZipFile(os.path.join(geonames, name + ".zip"), "w") as archive:
                archive.writestr(name + ".txt", line)
        with open(os.path.join(geonames, "admin1CodesASCII.txt"), "w", encoding="utf-8") as file:
            file.write("CN.23\tQingshi\tQingshi\t9990003\n")
        open(os.path.join(geonames, "admin2Codes.txt"), "w", encoding="utf-8").close()
        rows, found = signals.photobench_table(base, model, geonames)
        a, b, c = (rows[f"photobench:album1/{n}"] for n in ("a.jpg", "b.jpg", "c.jpg"))
        self.assertEqual((a["library"], a["taken_at"], a["place_name"]), ("album1", "2020-04-09 10:00:00", "青石"))
        self.assertEqual(a["place_display"], "青石")  # memories_trips' naming; place_name stays S5's
        self.assertNotIn("place_display", b)
        self.assertGreater(a["sharpness"], 0)
        self.assertIsNone(c.get("sharpness"))  # not extracted: no S1 yet
        self.assertIsNone(c["taken_at"])
        self.assertAlmostEqual(b["nudity"], 0.01, places=3)  # its vector leans 0.01 towards the queries
        self.assertEqual(found, [["photobench:album1/a.jpg", "photobench:album1/b.jpg"]])


if __name__ == "__main__":
    unittest.main()


class TeamlibTest(unittest.TestCase):
    def test_capture_time_is_local_exif_else_the_nas_utc_moved_by_the_offset(self):
        from datetime import datetime
        t = signals.teamlib_capture_time
        self.assertEqual(t({"exif_taken_at": "2026-08-05 10:00:00", "api_taken_at": "2026-08-05T02:00:00Z"}),
                         datetime(2026, 8, 5, 10))
        self.assertEqual(t({"exif_taken_at": "", "api_taken_at": "2026-08-05T02:00:00Z", "offset": "+08:00"}),
                         datetime(2026, 8, 5, 10))
        self.assertEqual(t({"exif_taken_at": "", "api_taken_at": "2026-08-05T02:00:00Z", "offset": "无偏移"}),
                         datetime(2026, 8, 5, 2))
        self.assertIsNone(t({"exif_taken_at": "", "api_taken_at": "0001-01-01T00:00:00Z"}))
        self.assertIsNone(t({"exif_taken_at": "", "api_taken_at": "0001-01-01T00:00:00Z", "offset": "-05:00"}))
        self.assertIsNone(t({"exif_taken_at": "", "api_taken_at": ""}))

    def test_photos_are_the_still_images_of_every_manifest_keyed_by_person(self):
        import csv
        import tempfile
        base = tempfile.mkdtemp()
        os.makedirs(os.path.join(base, "teamlib", "P2", "旅行"))
        with open(os.path.join(base, "teamlib", "P2", "旅行", "a.jpg"), "wb") as file:
            file.write(b"x")
        fields = ["relpath", "kind", "exif_taken_at", "api_taken_at", "offset", "lat", "lon"]
        with open(os.path.join(base, "teamlib", "P2", "manifest.csv"), "w", encoding="utf-8", newline="") as file:
            writer = csv.DictWriter(file, fields)
            writer.writeheader()
            writer.writerow({"relpath": "旅行/a.jpg", "kind": "photo", "exif_taken_at": "2026-08-05 10:00:00",
                             "api_taken_at": "", "offset": "", "lat": "30.5", "lon": "120.1"})
            writer.writerow({"relpath": "v.mov", "kind": "live_video", "exif_taken_at": "", "api_taken_at": "",
                             "offset": "", "lat": "", "lon": ""})
            writer.writerow({"relpath": "b.jpg", "kind": "motion_photo", "exif_taken_at": "", "api_taken_at": "",
                             "offset": "", "lat": "0", "lon": "0"})  # GPS tags without a fix
        found = signals.teamlib_photos(base, {"teamlib:P2/旅行/a.jpg": [1.0]})
        self.assertEqual([(p.key, p.library, lat, path is not None, p.vector) for p, lat, _lon, path in found],
                         [("teamlib:P2/b.jpg", "P2", None, False, None),
                          ("teamlib:P2/旅行/a.jpg", "P2", 30.5, True, [1.0])])

    def test_only_a_photo_with_its_own_exif_time_keeps_its_offset(self):
        import csv
        import tempfile
        base = tempfile.mkdtemp()
        os.makedirs(os.path.join(base, "teamlib", "P2"))
        with open(os.path.join(base, "teamlib", "P2", "manifest.csv"), "w", encoding="utf-8", newline="") as file:
            writer = csv.DictWriter(file, ["relpath", "kind", "exif_taken_at", "api_taken_at", "offset", "lat", "lon"])
            writer.writeheader()
            writer.writerow({"relpath": "a.jpg", "kind": "photo", "exif_taken_at": "2026-08-05 21:00:00",
                             "api_taken_at": "", "offset": "+08:00", "lat": "", "lon": ""})
            writer.writerow({"relpath": "b.jpg", "kind": "photo", "exif_taken_at": "", "offset": "+08:00",
                             "api_taken_at": "2026-08-05T02:00:00Z", "lat": "", "lon": ""})  # a NAS time
            writer.writerow({"relpath": "c.jpg", "kind": "photo", "exif_taken_at": "2026-08-05 09:00:00",
                             "api_taken_at": "", "offset": "-05:30", "lat": "", "lon": ""})
        self.assertEqual(signals.teamlib_offsets(base), {"teamlib:P2/a.jpg": 480, "teamlib:P2/c.jpg": -330})

    def test_people_in_excluded_json_are_left_out(self):
        import csv
        import json
        import tempfile
        base = tempfile.mkdtemp()
        for person in ("P1", "P10"):
            os.makedirs(os.path.join(base, "teamlib", person))
            with open(os.path.join(base, "teamlib", person, "manifest.csv"), "w", encoding="utf-8", newline="") as file:
                writer = csv.DictWriter(file, ["relpath", "kind", "exif_taken_at", "api_taken_at", "offset", "lat", "lon"])
                writer.writeheader()
                writer.writerow({"relpath": "a.jpg", "kind": "photo", "exif_taken_at": "", "api_taken_at": "",
                                 "offset": "", "lat": "", "lon": ""})
        with open(os.path.join(base, "teamlib", "excluded.json"), "w", encoding="utf-8") as file:
            json.dump({"P10": "screenshots"}, file)
        self.assertEqual([p.library for p, *_ in signals.teamlib_photos(base)], ["P1"])

    def test_duplicates_named_by_the_dedup_are_left_out(self):
        import csv
        import tempfile
        base = tempfile.mkdtemp()
        os.makedirs(os.path.join(base, "teamlib", "P1"))
        os.makedirs(os.path.join(base, "runs", "memories"))
        with open(os.path.join(base, "teamlib", "P1", "manifest.csv"), "w", encoding="utf-8", newline="") as file:
            writer = csv.DictWriter(file, ["relpath", "kind", "exif_taken_at", "api_taken_at", "offset", "lat", "lon"])
            writer.writeheader()
            for name in ("a.jpg", "a copy.jpg"):
                writer.writerow({"relpath": name, "kind": "photo", "exif_taken_at": "", "api_taken_at": "",
                                 "offset": "", "lat": "", "lon": ""})
        with open(os.path.join(base, "runs", "memories", "teamlib-duplicates.csv"), "w", encoding="utf-8", newline="") as file:
            file.write("dropped,kept,cosine\nteamlib:P1/a copy.jpg,teamlib:P1/a.jpg,0.995\n")
        self.assertEqual([p.key for p, *_ in signals.teamlib_photos(base)], ["teamlib:P1/a.jpg"])

    def test_filled_times_and_places_replace_the_manifests(self):
        import csv
        import tempfile
        base = tempfile.mkdtemp()
        os.makedirs(os.path.join(base, "teamlib", "P1"))
        os.makedirs(os.path.join(base, "runs", "memories"))
        with open(os.path.join(base, "teamlib", "P1", "manifest.csv"), "w", encoding="utf-8", newline="") as file:
            writer = csv.DictWriter(file, ["relpath", "kind", "exif_taken_at", "api_taken_at", "offset", "lat", "lon"])
            writer.writeheader()
            writer.writerow({"relpath": "a.jpg", "kind": "photo", "exif_taken_at": "", "api_taken_at": "",
                             "offset": "", "lat": "", "lon": ""})
        with open(os.path.join(base, "runs", "memories", "teamlib-filled.csv"), "w", encoding="utf-8", newline="") as file:
            file.write("key,taken_at,time_source,lat,lon,place_source\n"
                       "teamlib:P1/a.jpg,2026-05-01 09:30:00,burst,30.25,120.5,nearby\n")
        ((photo, lat, lon, _path),) = signals.teamlib_photos(base)
        self.assertEqual((photo.taken_at, lat, lon), (datetime(2026, 5, 1, 9, 30), 30.25, 120.5))
