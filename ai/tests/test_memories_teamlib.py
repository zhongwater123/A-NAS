"""Team library: capture times guessed for photos that have none (no photos needed)."""

import unittest
from datetime import datetime, timedelta

try:
    import numpy  # noqa: F401
    import PIL  # noqa: F401
except ImportError:  # make ai-test runs on the standard library; the evaluation needs these
    raise unittest.SkipTest("the evaluation needs NumPy and Pillow") from None

from eval import memories_teamlib as teamlib


class IphoneTimeTest(unittest.TestCase):
    def test_between_two_dated_neighbours(self):
        noon = datetime(2026, 5, 3, 12)
        self.assertEqual(teamlib.iphone_time(15, {10: noon, 20: noon + timedelta(hours=2)}), noon + timedelta(hours=1))

    def test_no_time_when_the_numbers_run_backwards_or_far_apart(self):
        noon = datetime(2026, 5, 3, 12)
        # Numbers reset or two phones: the higher number was taken months earlier.
        self.assertIsNone(teamlib.iphone_time(15, {10: noon, 20: noon - timedelta(days=90)}))
        self.assertIsNone(teamlib.iphone_time(15, {10: noon, 20: noon + timedelta(hours=30)}))
        self.assertIsNone(teamlib.iphone_time(25, {10: noon, 20: noon}))  # no later neighbour


if __name__ == "__main__":
    unittest.main()
