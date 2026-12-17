"""S2's judged pairs: the page and the scan of W and tau, on synthetic data."""

import json
import os
import re
import tempfile
import unittest

try:
    import numpy as np
    from PIL import Image
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_data as data, memories_pairs as pairs


def unit(*values):
    vector = np.array(values, dtype=np.float32)
    return vector / np.linalg.norm(vector)


class PageTest(unittest.TestCase):
    def setUp(self):
        self.base = tempfile.mkdtemp()
        user = os.path.join(self.base, data.CAMROLL, "123_N01")
        os.makedirs(os.path.join(user, "images", "images"))
        with open(os.path.join(user, "metadata.csv"), "w", encoding="utf-8") as file:
            file.write("image,datetaken\n1.jpg,2007-07-14 09:00:00\n2.jpg,2007-07-14 09:00:03\n"
                       "3.jpg,2007-07-14 09:01:00\n4.jpg,2007-07-14 09:30:00\n5.jpg,2007-07-14 09:30:20\n")
        for name in ("1.jpg", "2.jpg", "3.png", "4.jpg"):  # 5 has no image; camroll has 25 PNGs
            Image.new("RGB", (900, 600), "gray").save(os.path.join(user, "images", "images", name))
        self.cache = os.path.join(self.base, "cache")
        os.makedirs(self.cache)
        data.save_npz(os.path.join(self.cache, "camroll.npz"), {
            "camroll:123_N01/1": unit(1, 0), "camroll:123_N01/2": unit(1, 0.1),
            "camroll:123_N01/3": unit(0, 1), "camroll:123_N01/4": unit(1, 1)})

    def test_candidates_are_neighbours_with_images(self):
        found = pairs.candidate_pairs(self.cache, self.base)
        self.assertEqual(sorted((a[-1], b[-1], seconds) for a, b, _c, seconds in found), [("1", "2", 3.0)])  # 2 and 3 are 57 s apart: past the widest W
        self.assertGreater(max(cosine for _a, _b, cosine, _s in found), 0.99)

    def test_page_holds_its_own_thumbnails(self):
        found = pairs.candidate_pairs(self.cache, self.base)
        found.append(("camroll:123_N01/2", "camroll:123_N01/3", 0.1, 57.0))  # 3 is a PNG
        found.append(("camroll:123_N01/4", "camroll:123_N01/5", 0.9, 20.0))  # 5 has no image: dropped
        out = os.path.join(self.base, "labels", "s2")
        path, shown = pairs.write_page(found, out, self.base)
        self.assertEqual(shown, 2)
        with open(path, encoding="utf-8") as file:
            page = file.read()
        sources = re.findall(r'src="([^"]+)"', page)
        self.assertEqual(len(sources), 4)
        for source in sources:
            self.assertTrue(source.startswith("data:image/jpeg;base64,"), source[:40])
        listed = json.loads(re.search(r"const PAIRS = (.*);", page).group(1))
        self.assertEqual(len(listed), 2)
        self.assertNotIn("{{", page)


class ScanTest(unittest.TestCase):
    def test_chooses_the_widest_setting_that_passes_the_gate(self):
        judged = [{"seconds": 1, "cosine": 0.97, "answer": "same"} for _ in range(40)]
        judged += [{"seconds": 8, "cosine": 0.93, "answer": "same"} for _ in range(20)]
        judged += [{"seconds": 25, "cosine": 0.88, "answer": "different"} for _ in range(30)]
        judged += [{"seconds": 1, "cosine": 0.99, "answer": "unsure"}, {"seconds": 1, "cosine": 0.99}]
        result = pairs.scan(judged)
        self.assertEqual((result["decided"], result["same"]), (90, 60))
        chosen = result["chosen"]
        self.assertEqual((chosen["same"], chosen["merged"]), (60, 60))
        # Ties on same-moment pairs go to the strictest setting: the shorter window, the higher cosine.
        self.assertEqual((chosen["window"], chosen["cosine"]), (10, 0.92))
        self.assertEqual(chosen["recall"], 1.0)

    def test_nothing_passes_when_merged_pairs_are_mixed(self):
        judged = [{"seconds": 1, "cosine": 0.99, "answer": a} for a in ["same", "different"] * 20]
        self.assertIsNone(pairs.scan(judged)["chosen"])

    def test_weights_follow_the_bins_population(self):
        judged = [{"cosine": 0.5}, {"cosine": 0.5}, {"cosine": 0.98}]
        population = [0.1] * 100 + [0.99] * 10
        self.assertEqual(pairs.bin_weights(judged, population), [50.0, 50.0, 10.0])
        # A common low-cosine "different" pair now outweighs the rare high-cosine "same" ones.
        rows = [{"seconds": 1, "cosine": 0.99, "answer": "same"} for _ in range(12)]
        rows += [{"seconds": 1, "cosine": 0.93, "answer": "different"} for _ in range(4)]
        plain = pairs.measure([(r, 1.0) for r in rows], 30, 0.9, 12)
        weighted = pairs.measure([(r, 1.0 if r["cosine"] > 0.95 else 10.0) for r in rows], 30, 0.9, 12)
        self.assertAlmostEqual(plain["precision"], 0.75)
        self.assertAlmostEqual(weighted["precision"], 12 / 52)
        self.assertLess(weighted["effective"], 16)

    def test_calibrate_chooses_on_one_half_and_reports_the_other(self):
        judged = [{"key_a": f"a{i}", "key_b": f"b{i}", "seconds": 1, "cosine": 0.99, "answer": "same"} for i in range(80)]
        result = pairs.calibrate(judged)
        self.assertEqual(result["calibration"]["decided"] + result["test"]["merged"], 80)
        self.assertTrue(result["test"]["passes"])
        self.assertEqual(result["all"]["decided"], 80)


if __name__ == "__main__":
    unittest.main()
