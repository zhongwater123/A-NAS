import gzip
import json
import unittest

try:
    import numpy as np  # noqa: F401
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_daily_export as export


class DailyCaseTest(unittest.TestCase):
    """The case internal/photos/memories reads is what the pipeline makes now:
    after a change to the daily pass, run python -m eval.memories_daily_export
    and make the Go side match."""

    def test_the_case_is_current(self):
        with gzip.open(export.OUT, "rt", encoding="utf-8") as file:
            stored = json.load(file)
        case = json.loads(json.dumps(export.build(), ensure_ascii=False))
        for field in ("stacks", "trips", "standing", "shown", "summary", "vectors", "places"):
            self.assertEqual(case[field], stored[field], field)

    def test_the_case_covers_every_kind(self):
        with gzip.open(export.OUT, "rt", encoding="utf-8") as file:
            stored = json.load(file)
        self.assertEqual(set(stored["summary"]["shown_by_kind"]), {"on_this_day", "event", "trip", "person", "theme"})


if __name__ == "__main__":
    unittest.main()
