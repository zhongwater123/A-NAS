"""Stage 1's spot check: sampling the tails and reading the judgments back."""

import tempfile
import unittest
from unittest import mock

try:
    import numpy  # noqa: F401
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_spotcheck as spot


def table(n=100):
    return {f"camroll:u/{i}": {"sharpness_tiles": float(i), "clipped_high": i / 200, "clipped_low": 0.0,
                               "document": i / 100, "nudity": None, "injury": 0.5} for i in range(n)}


class SpotcheckTest(unittest.TestCase):
    def test_bands_come_from_the_right_end(self):
        found = spot.sample(table(), "blur", tail=40, bands=4, per_band=3)
        self.assertEqual(len(found), 12)
        self.assertEqual(sorted({band for _k, _s, band in found}), [0, 1, 2, 3])
        self.assertTrue(all(score < 40 for _k, score, _b in found))  # the blurriest 40
        self.assertTrue(all(score < 10 for _k, score, band in found if band == 0))
        high = spot.sample(table(), "document", tail=40, bands=4, per_band=3)
        self.assertTrue(all(score >= 0.6 for _k, score, _b in high))
        self.assertEqual(spot.sample(table(), "nudity"), [])  # no scores: nothing to judge
        self.assertEqual(found, spot.sample(table(), "blur", tail=40, bands=4, per_band=3))

    def test_the_page_shows_no_photo_of_the_sensitive_tails(self):
        rows = table(400)
        for i, row in enumerate(rows.values()):
            row["nudity"] = (i % 7) / 7  # spread over the blur and document tails too
            row["injury"] = None
        shown = []

        def thumbnails(_base, keys, edge):
            shown.extend(keys)
            return {}

        with tempfile.TemporaryDirectory() as out, mock.patch.object(spot.memories_pairs, "thumbnails", thumbnails):
            spot.write_page(rows, out, blocked=set())
        sensitive = {key for key, _score in spot.tail_of(rows, "nudity", spot.TAIL)}
        self.assertTrue(shown)
        self.assertFalse(sensitive & set(shown))
        self.assertEqual(spot.PAGE_SIGNALS, ("blur", "exposure", "document"))

    def test_the_page_shows_no_photo_on_s7s_list(self):
        # A dark photo far down the vector's nudity tail that Marqo flags: drawn by the
        # exposure tail before, and shown without the child screen.
        rows = table(400)
        for row in rows.values():
            row["nudity"] = 0.0
        dark = "camroll:u/399"  # the highest clipped_high: the top of the exposure tail
        shown = []

        def thumbnails(_base, keys, edge):
            shown.extend(keys)
            return {}

        with tempfile.TemporaryDirectory() as out, mock.patch.object(spot.memories_pairs, "thumbnails", thumbnails):
            spot.write_page(rows, out, blocked=set())
            self.assertIn(dark, shown)
            shown.clear()
            spot.write_page(rows, out, blocked={dark})
        self.assertTrue(shown)
        self.assertNotIn(dark, shown)

    def test_score_counts_bands_and_sets_a_line(self):
        judged = []
        for i in range(80):
            key = f"camroll:u/{i}"
            judged.append({"signal": "document", "key": key, "score": 1 - i / 100, "band": i // 20,
                           "answer": "yes" if i < 40 else ("unsure" if i == 50 else "no")})
        result = spot.score(judged)["document"]
        self.assertEqual(result["judged"], 79)
        self.assertEqual(result["bands"]["0"], {"yes": 20, "judged": 20, "share": 1.0})
        self.assertEqual(result["bands"]["3"]["yes"], 0)
        self.assertIsNotNone(result["line"]["line"])
        self.assertGreaterEqual(result["line"]["line"], 0.6)  # nothing below the clean bands


if __name__ == "__main__":
    unittest.main()
