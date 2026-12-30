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
                               "document": i / 100, "nudity": None, "injury": None} for i in range(n)}


class SpotcheckTest(unittest.TestCase):
    def test_bands_come_from_the_right_end(self):
        for signal, rank in (("blur", lambda score: score), ("document", lambda score: 99 - 100 * score)):
            found = spot.sample(table(), signal, tail=40, bands=4, per_band=3)
            # Three from each ten of the 40 most extreme: the blurriest, the most like a document.
            self.assertEqual([band for _k, _s, band in found], [0] * 3 + [1] * 3 + [2] * 3 + [3] * 3)
            self.assertEqual([round(rank(score)) // 10 for _k, score, _b in found], [band for _k, _s, band in found])
        self.assertEqual(spot.sample(table(), "nudity"), [])  # no scores: nothing to judge

    def test_the_page_shows_no_photo_of_the_sensitive_tails_nor_on_s7s_list(self):
        rows = table(400)
        for i, row in enumerate(rows.values()):
            row["nudity"] = (i % 7) / 7  # spread over the blur, exposure and document tails too
        dark = "camroll:u/399"  # nudity 0, but the highest clipped_high: the top of the exposure tail

        def shown(blocked):
            with tempfile.TemporaryDirectory() as out, \
                    mock.patch.object(spot.memories_data, "thumbnails", return_value={}) as thumbnails:
                spot.write_page(rows, out, blocked)
            return set(thumbnails.call_args.args[0])

        self.assertIn(dark, shown(blocked=set()))
        self.assertFalse(shown(blocked=set()) & {key for key, _score in spot.tail_of(rows, "nudity", spot.TAIL)})
        self.assertTrue(shown(blocked={dark}))
        self.assertNotIn(dark, shown(blocked={dark}))  # flagged by Marqo, say
        self.assertEqual(spot.PAGE_SIGNALS, ("blur", "exposure", "document"))  # the sensitive ones are never drawn

    def test_score_counts_bands_and_sets_a_line(self):
        result = spot.score([{"signal": "document", "key": f"camroll:u/{i}", "score": 1 - i / 100, "band": i // 20,
                              "answer": "yes" if i < 40 else ("unsure" if i == 50 else "no")}
                             for i in range(80)])["document"]
        self.assertEqual((result["judged"], result["yes"]), (79, 40))
        self.assertEqual({band: (b["yes"], b["judged"], b["share"]) for band, b in result["bands"].items()},
                         {"0": (20, 20, 1.0), "1": (20, 20, 1.0), "2": (0, 19, 0.0), "3": (0, 20, 0.0)})
        self.assertGreaterEqual(result["line"]["line"], 0.6)  # nothing below the clean bands


if __name__ == "__main__":
    unittest.main()
